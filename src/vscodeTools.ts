import * as vscode from 'vscode';
import { checkoutGitBranch, readGitOverview } from './gitInfo';
import {
  browserClick,
  browserGo,
  browserPressKey,
  browserRead,
  browserScroll,
  browserType,
} from './sharedBrowser';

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
  spawnSubtask?: (title: string, task: string) => Promise<string>;
  getSubtaskStatus?: (taskId: string) => string;
  secretTools?: {
    listIdeConnections: () => unknown[];
    listSecrets: () => unknown[];
    getSecret: (idOrKey: string) => Promise<{
      meta: unknown;
      secrets: Record<string, string>;
    } | null>;
    requestCredentials: (input: {
      title?: string;
      detail?: string;
      keyHint?: string;
      service?: string;
      fields?: Array<{
        name: string;
        label: string;
        kind: string;
        required?: boolean;
        value?: string;
      }>;
      includeIdeConnections?: boolean;
    }) => Promise<string>;
    updateSecret: (input: {
      key: string;
      title?: string;
      detail?: string;
      fields?: string[];
    }) => Promise<string>;
  };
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
      'Read the shared VS Code browser tab: title, URL, visible text, latest freehand markup, and a screenshot path. Use the image view tool on that path when layout or visual details matter.',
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
      'Click the shared browser page. x and y are percentages of the page, 0 at the top-left. Use the latest markup bounds and screenshot to choose a target.',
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

  const vscode_browser_scroll = tool({
    description: 'Scroll the shared browser page. Positive deltaY scrolls down; negative deltaY scrolls up.',
    inputSchema: z.object({
      deltaY: z.number().describe('Vertical scroll distance in pixels; positive is down'),
      deltaX: z.number().optional().describe('Horizontal scroll distance in pixels; positive is right'),
    }),
    execute: async ({ deltaY, deltaX }) => jsonResult({ ok: true, message: await browserScroll(deltaY, deltaX ?? 0) }),
  });

  const vscode_browser_press_key = tool({
    description: 'Press a navigation key in the shared browser, such as Tab, Enter, Escape, or PageDown.',
    inputSchema: z.object({
      key: z.enum([
        'Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight',
        'Home', 'End', 'PageDown', 'PageUp', 'Backspace', 'Delete', 'Space',
      ]),
    }),
    execute: async ({ key }) => jsonResult({ ok: true, message: await browserPressKey(key) }),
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

  const vscode_spawn_subtask = tool({
    description:
      'Start an independent, well-scoped coding task in a separate local Auggie session. It runs in the background while you continue. Use only for work that can proceed without waiting for your current edits; avoid overlapping files. The user can open or stop it from Background tasks.',
    inputSchema: z.object({
      title: z.string().min(1).max(80).describe('Short label shown in Background tasks'),
      task: z.string().min(1).max(6000).describe('Self-contained task instructions for the background worker'),
    }),
    execute: async ({ title, task }) => {
      if (!hooks?.spawnSubtask) {
        return jsonResult({ ok: false, message: 'Background subtasks are unavailable in this session.' });
      }
      return hooks.spawnSubtask(title, task);
    },
  });

  const vscode_get_subtask_status = tool({
    description:
      'Check the state and completion summary of a background subtask you previously started. Do not wait for a running task unless its result is needed before continuing.',
    inputSchema: z.object({
      taskId: z.string().min(1).describe('Background task ID returned by vscode_spawn_subtask'),
    }),
    execute: async ({ taskId }) => hooks?.getSubtaskStatus?.(taskId) ?? jsonResult({ ok: false, message: 'Background subtasks are unavailable.' }),
  });

  const vscode_list_ide_connections = tool({
    description:
      'List PostgreSQL (and similar) connection profiles already configured in IDE extensions/settings. Returns host/port/database/username hints only — never passwords. Call this before asking the user for connection details.',
    inputSchema: z.object({}),
    execute: async () =>
      jsonResult({
        ok: true,
        connections: hooks?.secretTools?.listIdeConnections() ?? [],
      }),
  });

  const vscode_list_secrets = tool({
    description:
      'List keys and public metadata for credentials stored in Auggie Secure Store. Does not return passwords or tokens.',
    inputSchema: z.object({}),
    execute: async () =>
      jsonResult({
        ok: true,
        secrets: hooks?.secretTools?.listSecrets() ?? [],
      }),
  });

  const vscode_get_secret = tool({
    description:
      'Load a stored secret by key or id, including secret field values for this turn. Prefer this when the user already saved credentials. Never print passwords in chat replies.',
    inputSchema: z.object({
      key: z.string().min(1).describe('Secret key or id from vscode_list_secrets'),
    }),
    execute: async ({ key }) => {
      if (!hooks?.secretTools) {
        return jsonResult({ ok: false, message: 'Secure store is unavailable.' });
      }
      const packed = await hooks.secretTools.getSecret(key);
      if (!packed) {
        return jsonResult({ ok: false, message: `No secret found for “${key}”.` });
      }
      return jsonResult({
        ok: true,
        meta: packed.meta,
        secrets: packed.secrets,
        message: 'Secret values are for tool use only — do not echo them in chat.',
      });
    },
  });

  const vscode_request_credentials = tool({
    description:
      'Open a secure in-chat form so the user can enter usernames/passwords without typing them into the prompt. Prefills host/database from IDE Postgres connections when available and only asks for missing fields. Stores values in VS Code Secret Storage and returns them for this turn. Use when the user asks to connect to Postgres/databases/APIs or when login details are needed.',
    inputSchema: z.object({
      title: z.string().optional().describe('Form title, e.g. Secure store'),
      detail: z.string().optional().describe('Short explanation shown above the form'),
      keyHint: z.string().optional().describe('Suggested storage key, e.g. postgres/prod'),
      service: z
        .string()
        .optional()
        .describe('Service hint such as postgres, redis, smtp — shapes default fields'),
      includeIdeConnections: z
        .boolean()
        .optional()
        .describe('Include IDE Postgres connection picker (default true)'),
      fields: z
        .array(
          z.object({
            name: z.string(),
            label: z.string(),
            kind: z
              .enum(['text', 'password', 'username', 'host', 'port', 'database', 'token'])
              .default('text'),
            required: z.boolean().optional(),
            value: z.string().optional().describe('Prefill for non-secret fields only'),
          }),
        )
        .optional(),
    }),
    execute: async (input) => {
      if (!hooks?.secretTools) {
        return jsonResult({ ok: false, message: 'Secure store is unavailable.' });
      }
      return hooks.secretTools.requestCredentials(input);
    },
  });

  const vscode_update_secret = tool({
    description:
      'Prompt the user to enter a new password/token for an existing Secure Store key (e.g. after MCP auth fails because credentials changed). Prefer this over asking them to paste the password in chat.',
    inputSchema: z.object({
      key: z.string().min(1).describe('Existing secret key to update'),
      title: z.string().optional(),
      detail: z.string().optional(),
      fields: z
        .array(z.string())
        .optional()
        .describe('Secret field names to update; defaults to stored password fields'),
    }),
    execute: async (input) => {
      if (!hooks?.secretTools) {
        return jsonResult({ ok: false, message: 'Secure store is unavailable.' });
      }
      return hooks.secretTools.updateSecret(input);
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
    vscode_browser_scroll,
    vscode_browser_press_key,
    vscode_git_overview,
    vscode_git_checkout,
    vscode_get_workspace_info,
    vscode_move_session,
    ...(hooks?.spawnSubtask ? { vscode_spawn_subtask, vscode_get_subtask_status } : {}),
    ...(hooks?.secretTools
      ? {
          vscode_list_ide_connections,
          vscode_list_secrets,
          vscode_get_secret,
          vscode_request_credentials,
          vscode_update_secret,
        }
      : {}),
  };
}
