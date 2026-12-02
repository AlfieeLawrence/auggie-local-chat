import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Auggie } from '@augmentcode/auggie-sdk';
import { resolveAuggiePath } from './auggiePath';
import { writeMergedMcpConfigFile } from './mcpStatus';
import {
  createAuggieWithPermissionHandler,
  type PermissionRequest,
} from './sdkPermissionBridge';
import { GIT_IDENTITY_RULE } from './gitIdentity';
import { SessionJournal } from './sessionJournal';
import { createVscodeTools } from './vscodeTools';
import type {
  AppMode,
  ContextAttachment,
  ExtensionToWebviewMessage,
  ModelId,
  PermissionProfile,
  ThinkingEffort,
} from './types';

export type StreamEmitter = (msg: ExtensionToWebviewMessage) => void;

export interface AuggieManagerSettings {
  model: ModelId;
  thinkingEffort: ThinkingEffort;
  appMode: AppMode;
  permissionProfile: PermissionProfile;
  sandboxTerminal: boolean;
  sharedBrowser: boolean;
  cloudMode: boolean;
  cosmosAgentId?: string;
  cosmosFolder?: string;
  cosmosEnvironmentId?: string;
  cosmosEnvironmentLabel?: string;
  cosmosProjectName?: string;
  cosmosPrivate?: boolean;
  enableToolSearch: boolean;
  importIdeMcp: boolean;
  auggiePath: string;
  apiUrl?: string;
  /** Absolute path written by writeMergedMcpConfigFile for --mcp-config */
  mcpConfigPath?: string;
  gitRulePath?: string;
  sessionStorageRoot: string;
}

function extractTextContent(content: unknown): string {
  if (!content) {
    return '';
  }
  if (typeof content === 'string') {
    return content;
  }
  if (typeof content === 'object' && content !== null) {
    const c = content as { type?: string; text?: string };
    if (c.type === 'text' && typeof c.text === 'string') {
      return c.text;
    }
    if (typeof c.text === 'string') {
      return c.text;
    }
  }
  return '';
}

function extractFilePath(rawInput: unknown, locations: unknown): string | undefined {
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (loc && typeof loc === 'object') {
        const path = (loc as { path?: string }).path;
        if (typeof path === 'string' && path.length > 0) {
          return path;
        }
      }
    }
  }
  if (rawInput && typeof rawInput === 'object') {
    const obj = rawInput as Record<string, unknown>;
    for (const key of ['path', 'filePath', 'file', 'filename', 'target']) {
      const v = obj[key];
      if (typeof v === 'string' && v.length > 0) {
        return v;
      }
    }
  }
  return undefined;
}

function summarizeOutput(rawOutput: unknown): string | undefined {
  if (rawOutput == null) {
    return undefined;
  }
  if (typeof rawOutput === 'string') {
    return rawOutput.slice(0, 400);
  }
  try {
    return JSON.stringify(rawOutput).slice(0, 400);
  } catch {
    return String(rawOutput).slice(0, 400);
  }
}

export class AuggieManager implements vscode.Disposable {
  private client: Auggie | null = null;
  private initPromise: Promise<void> | null = null;
  private disposed = false;
  private extraFolders: string[] = [];
  private settings: AuggieManagerSettings;
  private emit: StreamEmitter;
  private turning = false;
  private seenToolCalls = new Set<string>();
  private pendingPermissions = new Map<
    string,
    {
      resolve: (optionId: string | null) => void;
      options: PermissionRequest['options'];
    }
  >();
  private journal: SessionJournal;
  /** Set by the view provider so the agent can switch VS Code workspaces. */
  moveSession?: (folderPath: string) => Promise<string>;
  /** Pin a local file and, on Cosmos, upload it into the cloud workspace. */
  shareFile?: (filePath: string) => Promise<string>;
  private importedNote = '';
  private currentAssistantText = '';

  constructor(emit: StreamEmitter, settings: AuggieManagerSettings) {
    this.emit = emit;
    this.settings = settings;
    this.journal = new SessionJournal(settings.sessionStorageRoot, this.workspaceRoot);
  }

  get isTurning(): boolean {
    return this.turning;
  }

  get workspaceRoot(): string | null {
    const opened = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
    const picked = this.settings.cloudMode ? this.settings.cosmosFolder?.trim() : '';
    if (picked && fs.existsSync(picked)) {
      return picked;
    }
    return opened;
  }

  get extraWorkspaces(): string[] {
    const multiRoot = (vscode.workspace.workspaceFolders ?? [])
      .slice(1)
      .map((f) => f.uri.fsPath);
    const set = new Set([...multiRoot, ...this.extraFolders]);
    return Array.from(set);
  }

  get isReady(): boolean {
    return this.client !== null;
  }

  get sessionInfo() {
    return this.journal.info();
  }

  get contextUsage() {
    return this.journal.contextUsage();
  }

  importContinuity(note: string): void {
    this.importedNote = note;
  }

  readTranscript(): Promise<string> {
    return this.journal.readTranscript();
  }

  updateSettings(partial: Partial<AuggieManagerSettings>): void {
    this.settings = { ...this.settings, ...partial };
  }

  async ensureClient(): Promise<void> {
    if (this.client) {
      return;
    }
    if (!this.initPromise) {
      this.initPromise = this.createClient().finally(() => {
        this.initPromise = null;
      });
    }
    await this.initPromise;
  }

  async restart(): Promise<void> {
    await this.closeClient();
    await this.ensureClient();
  }

  async newSession(): Promise<void> {
    await this.closeClient();
    this.importedNote = '';
    this.journal = new SessionJournal(this.settings.sessionStorageRoot, this.workspaceRoot);
    this.emit({ type: 'sessionUpdated', session: this.journal.info() });
    this.emit({ type: 'contextUsage', usage: this.journal.contextUsage() });
    await this.ensureClient();
  }

  listSessions() {
    return SessionJournal.list(this.settings.sessionStorageRoot);
  }

  async openSession(id: string): Promise<boolean> {
    const directory = path.join(this.settings.sessionStorageRoot, 'sessions', id);
    if (!fs.existsSync(directory) || this.turning) {
      return false;
    }
    if (this.journal.id !== id) {
      await this.closeClient();
      this.journal = new SessionJournal(this.settings.sessionStorageRoot, this.workspaceRoot, id);
      const transcript = (await this.journal.readTranscript()).trim();
      this.importedNote = transcript
        ? `[Rejoined session]\nContinue from this saved conversation.\n\n${transcript.slice(-8000)}`
        : '';
      await this.ensureClient();
    }
    this.emit({ type: 'sessionUpdated', session: this.journal.info() });
    this.emit({ type: 'contextUsage', usage: this.journal.contextUsage() });
    this.emit({ type: 'sessionHistory', messages: this.journal.replay() });
    return true;
  }

  addExternalFolder(folderPath: string): void {
    if (!this.extraFolders.includes(folderPath)) {
      this.extraFolders.push(folderPath);
    }
  }

  removeExternalFolder(folderPath: string): void {
    this.extraFolders = this.extraFolders.filter((p) => p !== folderPath);
  }

  private buildCliArgs(): string[] {
    const args: string[] = [];
    for (const ws of this.extraWorkspaces) {
      args.push('--add-workspace', ws);
    }
    args.push(`--thinking=${this.settings.thinkingEffort}`);

    // Ask/Plan are intentionally read-only at the built-in tool level.
    if (this.settings.appMode === 'ask' || this.settings.appMode === 'plan') {
      for (const tool of ['bash', 'edit', 'write']) {
        args.push('--remove-tool', tool);
      }
      // Force MCP calls through execute-tool so an approval can be shown.
      if (!args.includes('--enable-tool-search')) {
        args.push('--enable-tool-search');
      }
    }

    const askPermission = (toolName: string) => {
      args.push('--permission', `${toolName}:ask-user`);
    };

    if (this.settings.permissionProfile === 'manual') {
      for (const tool of [
        'read',
        'grep',
        'find',
        'ls',
        'bash',
        'edit',
        'write',
        'execute-tool',
      ]) {
        askPermission(tool);
      }
    } else if (this.settings.permissionProfile === 'assisted') {
      for (const tool of ['bash', 'edit', 'write', 'execute-tool']) {
        askPermission(tool);
      }
    }

    // This is a workspace guard, not an OS/container sandbox: every terminal
    // command still requires explicit approval even under Allow All.
    if (this.settings.sandboxTerminal) {
      askPermission('bash');
    }

    if (this.settings.cloudMode && this.settings.cosmosAgentId?.trim()) {
      args.push('--cloud-agent', this.settings.cosmosAgentId.trim());
    } else if (this.settings.cloudMode) {
      args.push('--cloud');
    } else {
      args.push('--no-cloud');
    }

    if (
      this.settings.enableToolSearch ||
      this.settings.permissionProfile === 'manual' ||
      this.settings.permissionProfile === 'assisted'
    ) {
      if (!args.includes('--enable-tool-search')) {
        args.push('--enable-tool-search');
      }
    }

    // Always write a config when shared browser is on (even if IDE MCP import is off),
    // so Playwright headed browser is available to the agent.
    if ((this.settings.importIdeMcp || this.settings.sharedBrowser) && this.settings.mcpConfigPath) {
      try {
        writeMergedMcpConfigFile(this.settings.mcpConfigPath, {
          sharedBrowser: this.settings.sharedBrowser,
        });
        args.push('--mcp-config', this.settings.mcpConfigPath);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.emit({
          type: 'error',
          message: `Could not write merged MCP config: ${message}`,
        });
      }
    }

    if (this.workspaceRoot) {
      args.push('--allow-indexing');
    }
    if (this.settings.gitRulePath) {
      args.push('--rule', this.settings.gitRulePath);
    }

    return args;
  }

  private async createClient(): Promise<void> {
    if (this.disposed) {
      return;
    }

    const root = this.workspaceRoot;
    if (!root && !this.settings.cloudMode) {
      this.emit({
        type: 'clientStatus',
        ready: false,
        message: 'Open a folder or workspace so Auggie can bind to your code.',
      });
      return;
    }

    this.emit({
      type: 'clientStatus',
      ready: false,
      message: 'Starting Auggie…',
    });

    try {
      const tools = await createVscodeTools({
        moveSession: (folderPath) =>
          this.moveSession
            ? this.moveSession(folderPath)
            : Promise.resolve('Workspace move is not wired up.'),
        shareFile: (filePath) =>
          this.shareFile
            ? this.shareFile(filePath)
            : Promise.resolve('Pinning a file is not available.'),
      });
      const options: Record<string, unknown> = {
        auggiePath: resolveAuggiePath(this.settings.auggiePath || 'auggie'),
        model: this.settings.model,
        allowIndexing: Boolean(root),
        // AI SDK tool objects — typed loosely across ai package versions.
        tools: tools as never,
        cliArgs: this.buildCliArgs(),
      };

      if (root) {
        options.workspaceRoot = root;
      }
      if (this.settings.apiUrl?.trim()) {
        options.apiUrl = this.settings.apiUrl.trim();
      }

      const client = await createAuggieWithPermissionHandler(
        options as Parameters<
          (typeof import('@augmentcode/auggie-sdk').Auggie)['create']
        >[0],
        (request) => this.handlePermissionRequest(request),
      );
      if (this.disposed) {
        await client.close();
        return;
      }

      client.onSessionUpdate((notification) => {
        this.handleSessionUpdate(notification);
      });

      this.client = client;
      this.emit({
        type: 'clientStatus',
        ready: true,
        message: 'Auggie ready — chat to explore and edit your workspace.',
      });
    } catch (err) {
      const message = this.formatInitError(err);
      this.client = null;
      this.emit({ type: 'clientStatus', ready: false, message });
      this.emit({ type: 'error', message });
    }
  }

  private formatInitError(err: unknown): string {
    const text = err instanceof Error ? err.message : String(err);
    if (/ENOENT|not recognized|not found|spawn/i.test(text)) {
      return [
        'Auggie CLI was not found on PATH.',
        'Install with: npm install -g @augmentcode/auggie',
        'Then run: auggie login',
        'Or set auggieChat.auggiePath in VS Code settings.',
      ].join('\n');
    }
    if (/auth|login|credential|unauthorized|401|403/i.test(text)) {
      return [
        'Auggie is not authenticated.',
        'Run `auggie login` (or `auggie auth login`) in a terminal, then Restart Client.',
      ].join('\n');
    }
    return `Failed to start Auggie:\n${text}`;
  }

  private currentTurnId: string | null = null;

  private async handlePermissionRequest(request: PermissionRequest): Promise<{
    outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };
  }> {
    const options = request.options ?? [];
    const allow =
      options.find((option) => option.kind === 'allow_once') ??
      options.find((option) => option.kind === 'allow_always');
    const reject =
      options.find((option) => option.kind === 'reject_once') ??
      options.find((option) => option.kind === 'reject_always');

    if (this.settings.permissionProfile === 'allow_all' && !this.settings.sandboxTerminal) {
      return allow
        ? { outcome: { outcome: 'selected', optionId: allow.optionId } }
        : { outcome: { outcome: 'cancelled' } };
    }

    const tool = request.toolCall ?? {};
    const kind = String(tool.kind ?? 'other');
    const title = String(tool.title ?? tool.name ?? 'Tool request');
    const input = summarizeOutput(tool.rawInput) ?? '';

    // Assisted mode can quietly allow non-mutating requests if a policy asks
    // anyway. Writes, commands, deletes, and MCP execution remain interactive.
    const lowRisk = ['read', 'search', 'fetch', 'think'].includes(kind);
    if (this.settings.permissionProfile === 'assisted' && lowRisk && allow) {
      return { outcome: { outcome: 'selected', optionId: allow.optionId } };
    }

    const requestId = `permission-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const selected = await new Promise<string | null>((resolve) => {
      this.pendingPermissions.set(requestId, { resolve, options });
      this.emit({
        type: 'permissionRequest',
        requestId,
        title,
        detail: input || `Auggie wants to use ${String(tool.name ?? kind)}.`,
        options: options.map((option) => ({
          optionId: option.optionId,
          name: option.name,
          kind: option.kind,
        })),
      });
    });

    if (selected) {
      return { outcome: { outcome: 'selected', optionId: selected } };
    }
    if (reject) {
      return { outcome: { outcome: 'selected', optionId: reject.optionId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  resolvePermission(requestId: string, optionId?: string, approved = false): void {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      return;
    }
    this.pendingPermissions.delete(requestId);
    if (optionId && pending.options.some((option) => option.optionId === optionId)) {
      pending.resolve(optionId);
      return;
    }
    const desiredKind = approved ? 'allow_once' : 'reject_once';
    const fallback = pending.options.find((option) => option.kind === desiredKind);
    pending.resolve(fallback?.optionId ?? null);
  }

  private handleSessionUpdate(notification: {
    sessionId?: string;
    update?: Record<string, unknown>;
  }): void {
    const update = notification.update;
    if (!update || typeof update !== 'object') {
      return;
    }

    const turnId = this.currentTurnId ?? 'unknown';
    const kind = String(update.sessionUpdate ?? '');

    switch (kind) {
      case 'usage_update': {
        const used = Number(update.used ?? 0);
        const size = Number(update.size ?? 0);
        const usage = this.journal.updateUsage(used, size);
        this.emit({ type: 'contextUsage', usage });
        break;
      }
      case 'agent_thought_chunk':
      case 'agent_thought': {
        const text = extractTextContent(update.content ?? update);
        if (text) {
          this.emit({ type: 'thoughtChunk', turnId, text });
        }
        break;
      }
      case 'agent_message_chunk':
      case 'agent_message': {
        const text = extractTextContent(update.content ?? update);
        if (text) {
          this.currentAssistantText += text;
          this.emit({ type: 'textChunk', turnId, text });
        }
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const toolCallId = String(update.toolCallId ?? update.toolCallID ?? '');
        if (!toolCallId) {
          break;
        }
        const title = String(update.title ?? update.name ?? 'Tool call');
        const status = String(update.status ?? '');
        const filePath = extractFilePath(update.rawInput, update.locations);
        const toolKind = typeof update.kind === 'string' ? update.kind : undefined;

        const isTerminal =
          status === 'completed' ||
          status === 'failed' ||
          status === 'cancelled' ||
          status === 'error';

        if (!this.seenToolCalls.has(toolCallId)) {
          this.seenToolCalls.add(toolCallId);
          this.emit({
            type: 'toolCallStart',
            turnId,
            toolCallId,
            title,
            filePath,
            kind: toolKind,
          });
        }

        if (isTerminal) {
          this.journal.logTool({
            title,
            status,
            filePath,
            summary: summarizeOutput(update.rawOutput),
          });
          this.emit({
            type: 'toolCallEnd',
            turnId,
            toolCallId,
            status: status === 'failed' || status === 'error' || status === 'cancelled' ? 'error' : 'success',
            summary: summarizeOutput(update.rawOutput) ?? title,
            filePath,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  private assemblePrompt(prompt: string, attachments: ContextAttachment[]): string {
    const sections: string[] = [];
    const modeInstruction: Record<AppMode, string> = {
      interactive:
        'Work like Cursor/Copilot Agent mode: stay conversational, collaborate turn-by-turn, use tools when useful, explain briefly what you are doing, and ask when intent is ambiguous. Prefer small verified steps over large unreviewed changes. If the user asks to move or continue this chat in another workspace and gives a folder path, call vscode_move_session.',
      ask: 'Answer and investigate only. Do not edit files or run terminal commands.',
      plan: 'Create a concrete implementation plan. Investigate as needed, but do not modify files.',
      debug:
        'Diagnose the issue methodically. Prefer evidence and diagnostics; do not make a fix unless the user asks.',
      autopilot:
        'Work autonomously toward the requested outcome. Verify changes and respect all permission prompts.',
    };
    sections.push(GIT_IDENTITY_RULE.trim());
    sections.push(
      [
        '[Repository]',
        'Use vscode_git_overview to read the current branch, status, and worktrees.',
        'Use vscode_git_checkout only when the user asks to switch branch.',
        'GitHub and GitLab are available after they are connected in the Auggie settings panel.',
      ].join('\n'),
    );
    sections.push(`[Operating Mode: ${this.settings.appMode}]\n${modeInstruction[this.settings.appMode]}`);
    if (this.importedNote) {
      sections.push(this.importedNote);
    }
    if (this.settings.sandboxTerminal && this.workspaceRoot) {
      sections.push(
        `[Terminal Workspace Guard]\nKeep terminal work inside: ${this.workspaceRoot}. Avoid absolute external paths and request approval before commands.`,
      );
    }
    if (this.settings.cloudMode) {
      const folder = this.workspaceRoot;
      const environment = this.settings.cosmosEnvironmentLabel || this.settings.cosmosEnvironmentId;
      sections.push(
        [
          '[Cosmos]',
          'This chat is running on the Cosmos surface and should stay available in Cosmos.',
          'A local folder is optional. Do not ask the user to open one before you can work.',
          folder
            ? `A local folder is also open and can be read when the user is working locally: ${folder}.`
            : 'No local folder is open. Do not require one.',
          'Files on this computer are not in the Cosmos file workspace unless a path below says they were uploaded.',
          'If the user asks to open, pin, drag in, or share one specific local file, call vscode_pin_file so that file is uploaded. Do not read other local paths as if Cosmos already has them.',
          this.settings.cosmosProjectName
            ? `Cosmos file location: ${this.settings.cosmosProjectName}.`
            : 'No Cosmos file location is selected.',
          environment
            ? `Preferred cloud environment: ${environment}.`
            : 'No cloud environment is selected, so use the account default.',
          this.settings.cosmosPrivate
            ? 'Privacy: private. Prefer the user\'s personal environment and do not treat this chat as team-shared.'
            : 'Privacy: shared. Shared team environments and context are allowed.',
        ].join('\n'),
      );
    }
    if (this.settings.sharedBrowser) {
      sections.push(
        [
          `[Shared browser]`,
          `A browser tab inside VS Code shares one page with the user.`,
          `Use vscode_browser_read for the page text and the latest laser circle.`,
          `Use vscode_browser_click with percentages, vscode_browser_type to type, and vscode_browser_go to open an address.`,
          `When the user circles a spot with the laser, click that area if it matches what they mean.`,
          `An empty Open in editor request is a blank page. A self-hosted GitLab address is just a URL in that same tab.`,
          `Do not ask the user to paste passwords.`,
        ].join('\n'),
      );
    }
    const continuity = this.journal.continuityNote();
    if (continuity) {
      sections.push(continuity);
    }
    const lines = attachments.map((a) => {
      if (a.type === 'selection' && a.content) {
        return `- Selection (${a.path}):\n\`\`\`\n${a.content}\n\`\`\``;
      }
      if (a.remotePath) {
        return `- ${a.pinned ? 'Pinned ' : ''}${a.type === 'folder' ? 'Folder' : 'File'} uploaded to the Cosmos workspace at ${a.remotePath}. Read that uploaded copy. Local source: ${a.path}.`;
      }
      if (a.type === 'folder') {
        return `- External Folder: ${a.path}`;
      }
      return `- ${a.pinned ? 'Pinned ' : ''}File: ${a.path}`;
    });
    if (lines.length) {
      sections.push(`[Attached Context]\n${lines.join('\n')}`);
    }
    sections.push(prompt);
    return sections.join('\n\n');
  }

  async sendPrompt(prompt: string, attachments: ContextAttachment[]): Promise<void> {
    await this.ensureClient();
    if (!this.client) {
      return;
    }
    if (this.turning) {
      this.emit({ type: 'error', message: 'A turn is already in progress. Stop it first.' });
      return;
    }

    const turnId = `turn-${Date.now()}`;
    this.currentTurnId = turnId;
    this.turning = true;
    this.currentAssistantText = '';
    this.seenToolCalls.clear();
    this.journal.logUser(prompt, attachments, this.settings.appMode);
    this.emit({ type: 'turnStart', turnId });

    try {
      const fullPrompt = this.assemblePrompt(prompt, attachments);
      await this.client.prompt(fullPrompt);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/cancel|abort/i.test(message)) {
        this.emit({ type: 'error', message });
      }
    } finally {
      this.journal.logAssistant(this.currentAssistantText);
      this.emit({ type: 'turnEnd', turnId });
      this.turning = false;
      this.currentTurnId = null;
    }
  }

  async cancel(): Promise<void> {
    if (!this.client) {
      return;
    }
    try {
      await this.client.cancel();
    } catch {
      // ignore
    }
  }

  private async closeClient(): Promise<void> {
    const c = this.client;
    this.client = null;
    for (const pending of this.pendingPermissions.values()) {
      pending.resolve(null);
    }
    this.pendingPermissions.clear();
    if (!c) {
      return;
    }
    try {
      await c.close();
    } catch {
      // ignore
    }
  }

  dispose(): void {
    this.disposed = true;
    void this.closeClient();
  }
}
