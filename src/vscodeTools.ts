import * as vscode from 'vscode';
import { checkoutGitBranch, readGitOverview } from './gitInfo';
import { browserClick, browserGo, browserRead, browserType } from './sharedBrowser';

function truncate(text: string, max = 8000): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

function jsonResult(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/**
 * Custom VS Code context tools exposed to Auggie via the SDK MCP bridge.
 * These let the agent inspect live editor state that may not be on disk yet.
 */
export async function createVscodeTools(hooks?: {
  moveSession?: (folderPath: string) => Promise<string>;
  shareFile?: (filePath: string) => Promise<string>;
}): Promise<Record<string, unknown>> {
  const [{ tool }, { z }] = await Promise.all([import('ai'), import('zod')]);
  const vscode_get_active_editor = tool({
    description:
      'Get the currently active VS Code editor: file path, language, cursor line, selection text, and dirty state.',
    inputSchema: z.object({}),
    execute: async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return jsonResult({ ok: false, message: 'No active text editor.' });
      }
      const selection = editor.document.getText(editor.selection);
      return jsonResult({
        ok: true,
        filePath: editor.document.uri.fsPath,
        languageId: editor.document.languageId,
        cursorLine: editor.selection.active.line + 1,
        selectionText: truncate(selection),
        isDirty: editor.document.isDirty,
        lineCount: editor.document.lineCount,
      });
    },
  });

  const vscode_get_open_tabs = tool({
    description: 'List file paths currently open across all VS Code tab groups.',
    inputSchema: z.object({}),
    execute: async () => {
      const paths: string[] = [];
      for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
          const input = tab.input as { uri?: vscode.Uri } | undefined;
          if (input?.uri?.fsPath) {
            paths.push(input.uri.fsPath);
          }
        }
      }
      return jsonResult({ ok: true, openTabs: paths, count: paths.length });
    },
  });

  const vscode_get_diagnostics = tool({
    description:
      'Get VS Code Problems panel diagnostics (errors/warnings). Optionally filter by absolute file path.',
    inputSchema: z.object({
      filePath: z.string().optional().describe('Absolute file path to filter diagnostics'),
    }),
    execute: async ({ filePath }) => {
      const all = vscode.languages.getDiagnostics();
      const items: Array<{
        filePath: string;
        severity: string;
        line: number;
        message: string;
        source?: string;
      }> = [];

      for (const [uri, diags] of all) {
        if (filePath && uri.fsPath !== filePath) {
          continue;
        }
        for (const d of diags) {
          const severity =
            d.severity === vscode.DiagnosticSeverity.Error
              ? 'error'
              : d.severity === vscode.DiagnosticSeverity.Warning
                ? 'warning'
                : d.severity === vscode.DiagnosticSeverity.Information
                  ? 'info'
                  : 'hint';
          items.push({
            filePath: uri.fsPath,
            severity,
            line: d.range.start.line + 1,
            message: d.message,
            source: d.source,
          });
        }
      }

      return jsonResult({ ok: true, count: items.length, diagnostics: items.slice(0, 200) });
    },
  });

  const vscode_open_file = tool({
    description: 'Open a file in VS Code at an optional 1-based line number.',
    inputSchema: z.object({
      filePath: z.string().describe('Absolute path to the file'),
      line: z.number().int().positive().optional().describe('1-based line number to reveal'),
    }),
    execute: async ({ filePath, line }) => {
      const uri = vscode.Uri.file(filePath);
      const doc = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(doc, { preview: false });
      if (line && line > 0) {
        const pos = new vscode.Position(Math.max(0, line - 1), 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
      return jsonResult({ ok: true, filePath, line: line ?? null });
    },
  });

  const vscode_get_workspace_info = tool({
    description: 'Summarize the VS Code workspace folders and the active file for coding context.',
    inputSchema: z.object({}),
    execute: async () => {
      const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => ({
        name: f.name,
        path: f.uri.fsPath,
      }));
      const editor = vscode.window.activeTextEditor;
      return jsonResult({
        ok: true,
        folders,
        activeFile: editor
          ? {
              path: editor.document.uri.fsPath,
              languageId: editor.document.languageId,
              isDirty: editor.document.isDirty,
            }
          : null,
      });
    },
  });

  const vscode_pin_file = tool({
    description:
      'Open a local file in the editor and pin it to this chat. On the Cosmos surface this uploads that one file into the Cosmos file workspace. Use it when the user asks to open, pin, or share a specific local file with Cosmos.',
    inputSchema: z.object({
      filePath: z.string().describe('Absolute path of the local file to open and pin'),
    }),
    execute: async ({ filePath }) => {
      const uri = vscode.Uri.file(filePath);
      try {
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc, { preview: false });
      } catch {
        await vscode.commands.executeCommand('vscode.open', uri);
      }
      if (!hooks?.shareFile) {
        return jsonResult({ ok: true, filePath, message: 'Opened the file.' });
      }
      const message = await hooks.shareFile(filePath);
      return jsonResult({ ok: true, filePath, message });
    },
  });

  const vscode_browser_read = tool({
    description:
      'Read the shared VS Code browser tab: title, URL, visible text, and the latest laser circle. You and the user share this one page.',
    inputSchema: z.object({}),
    execute: async () => jsonResult({ ok: true, page: await browserRead() }),
  });

  const vscode_browser_go = tool({
    description: 'Open an address in the shared VS Code browser tab. Use about:blank for a blank page.',
    inputSchema: z.object({
      url: z.string().describe('http(s) address, or about:blank'),
    }),
    execute: async ({ url }) => jsonResult({ ok: true, message: await browserGo(url) }),
  });

  const vscode_browser_click = tool({
    description:
      'Click the shared browser. x and y are percentages of the page, 0 at the top-left. Use the laser circle percentages when the user highlighted a target.',
    inputSchema: z.object({
      xPercent: z.number().describe('0 to 100 from the left'),
      yPercent: z.number().describe('0 to 100 from the top'),
    }),
    execute: async ({ xPercent, yPercent }) =>
      jsonResult({ ok: true, message: await browserClick(xPercent, yPercent) }),
  });

  const vscode_browser_type = tool({
    description: 'Type text into the shared browser at the current focus.',
    inputSchema: z.object({
      text: z.string(),
    }),
    execute: async ({ text }) => jsonResult({ ok: true, message: await browserType(text) }),
  });

  const vscode_git_overview = tool({
    description:
      'Show the git branch, short status, and worktrees for the open workspace. Use this before switching branches.',
    inputSchema: z.object({}),
    execute: async () => {
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
      return jsonResult({ ok: true, overview: await readGitOverview(cwd) });
    },
  });

  const vscode_git_checkout = tool({
    description:
      'Switch the open workspace to another local git branch. Use only when the user asks to change branch.',
    inputSchema: z.object({
      branch: z.string().describe('Local branch name to check out'),
    }),
    execute: async ({ branch }) => {
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!cwd) {
        return jsonResult({ ok: false, message: 'No folder is open.' });
      }
      const message = await checkoutGitBranch(cwd, branch);
      return jsonResult({ ok: !/error|failed|not accepted/i.test(message), message });
    },
  });

  const vscode_move_session = tool({
    description:
      'Move this Auggie chat to another VS Code workspace folder. Use when the user asks to continue, transfer, or move the session and gives a folder path. This reloads VS Code into that folder and carries the session notes.',
    inputSchema: z.object({
      folderPath: z.string().describe('Absolute path of the destination workspace folder'),
    }),
    execute: async ({ folderPath }) => {
      if (!hooks?.moveSession) {
        return jsonResult({ ok: false, message: 'Workspace move is not available.' });
      }
      const message = await hooks.moveSession(folderPath);
      return jsonResult({ ok: true, message });
    },
  });

  return {
    vscode_get_active_editor,
    vscode_get_open_tabs,
    vscode_get_diagnostics,
    vscode_open_file,
    vscode_pin_file,
    vscode_browser_read,
    vscode_browser_go,
    vscode_browser_click,
    vscode_browser_type,
    vscode_git_overview,
    vscode_git_checkout,
    vscode_get_workspace_info,
    vscode_move_session,
  };
}
