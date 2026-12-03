import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Auggie } from '@augmentcode/auggie-sdk';
import { resolveAuggiePath } from './auggiePath';
import { auggieNoWorkspaceDirectory } from './cliRunner';
import { writeMergedMcpConfigFile } from './mcpStatus';
import {
  createAuggieWithPermissionHandler,
  type PermissionRequest,
} from './sdkPermissionBridge';
import { resolveSessionDirectory, SessionJournal } from './sessionJournal';
import { createVscodeTools } from './vscodeTools';
import type {
  AppMode,
  ContextAttachment,
  ExtensionToWebviewMessage,
  ModelId,
  PermissionProfile,
  ThinkingEffort,
  TurnModelRoute,
} from './types';

const VIRTUAL_AUTO_MODELS = new Set(['auto', 'auto:efficient', 'auto:max']);

export type StreamEmitter = (msg: ExtensionToWebviewMessage) => void;

function isVirtualAutoModel(modelId: string | undefined): boolean {
  return Boolean(modelId && VIRTUAL_AUTO_MODELS.has(modelId));
}

/** Best-effort context window when the account catalog omits it. */
export function inferContextWindow(modelId: string | undefined): number {
  const name = (modelId ?? '').toLowerCase();
  if (/opus|sonnet|claude|gpt-5|gpt5|o3|o4|gemini-2|gemini 2|grok-4|grok4/.test(name)) {
    return 200_000;
  }
  if (/haiku|flash|mini|nano|lite|small|luna|terra/.test(name)) {
    return 128_000;
  }
  return 200_000;
}

export interface AuggieManagerSettings {
  model: ModelId;
  thinkingEffort: ThinkingEffort;
  appMode: AppMode;
  permissionProfile: PermissionProfile;
  sandboxTerminal: boolean;
  sharedBrowser: boolean;
  cloudMode: boolean;
  cosmosAgentId?: string;
  /** Local session file from `cloud session sync` — resume history while bound to the web agent. */
  cosmosSessionPath?: string;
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
  if (Array.isArray(content)) {
    return content.map((part) => extractTextContent(part)).join('');
  }
  if (typeof content === 'object' && content !== null) {
    const c = content as { type?: string; text?: string; content?: unknown };
    if (typeof c.text === 'string') {
      return c.text;
    }
    if (c.content !== undefined) {
      return extractTextContent(c.content);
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

function extractFilePaths(rawInput: unknown, locations: unknown): string[] {
  const paths = new Set<string>();
  const keys = new Set(['path', 'filePath', 'file', 'filename', 'target', 'destination']);
  const visit = (value: unknown, depth = 0): void => {
    if (depth > 5 || !value || typeof value !== 'object') {
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item, depth + 1);
      }
      return;
    }
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (keys.has(key) && typeof item === 'string' && item.trim()) {
        paths.add(item.trim());
      } else if (item && typeof item === 'object') {
        visit(item, depth + 1);
      }
    }
  };
  visit(locations);
  visit(rawInput);
  return [...paths];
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

function extractCommand(rawInput: unknown): string | undefined {
  if (typeof rawInput === 'string' && rawInput.trim()) {
    return rawInput.trim();
  }
  if (!rawInput || typeof rawInput !== 'object') {
    return undefined;
  }
  const obj = rawInput as Record<string, unknown>;
  for (const key of ['command', 'cmd', 'script', 'shell_command', 'shellCommand']) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function extractUrl(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== 'object') {
    return undefined;
  }
  const obj = rawInput as Record<string, unknown>;
  for (const key of ['url', 'uri', 'href', 'link']) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function toolKindBlob(kind: string, toolName: string, title: string): string {
  return `${kind} ${toolName} ${title}`.toLowerCase();
}

function isTerminalTool(kind: string, toolName: string, title: string): boolean {
  const blob = toolKindBlob(kind, toolName, title);
  return /\b(bash|terminal|shell)\b|shell[_-]?command|run[_-]?terminal|execute[_-]?command/.test(blob);
}

function formatPermissionCopy(
  tool: Record<string, unknown>,
  kind: string,
  title: string,
): { title: string; detail: string } {
  const toolName = String(tool.name ?? '');
  const blob = toolKindBlob(kind, toolName, title);
  const command = extractCommand(tool.rawInput);
  const filePath = extractFilePath(tool.rawInput, tool.locations);
  const url = extractUrl(tool.rawInput);
  const shortPath = filePath ? path.basename(filePath) : '';

  if (/mcp|execute[-_ ]?tool/.test(blob)) {
    return {
      title: 'Use an external tool',
      detail: title && title !== toolName
        ? `Auggie wants to call “${title}”.`
        : `Auggie wants to use the ${toolName || 'external'} tool.`,
    };
  }
  if (isTerminalTool(kind, toolName, title)) {
    return {
      title: 'Run a terminal command',
      detail: command
        ? `Run in the terminal:\n${command}`
        : 'Auggie wants to run a command in the terminal.',
    };
  }
  if (/fetch|web|http|browse/.test(blob) || url) {
    return {
      title: 'Fetch from the web',
      detail: url ? `Open ${url}` : 'Auggie wants to download or look up something on the web.',
    };
  }
  if (/read|search|list|glob|grep|find/.test(blob) || kind === 'read' || kind === 'search') {
    return {
      title: shortPath ? `Read ${shortPath}` : 'Read workspace files',
      detail: filePath
        ? `Auggie wants to look at ${filePath}.`
        : 'Auggie wants to search or read files in this workspace.',
    };
  }
  if (/edit|write|delete|create|move|rename|patch/.test(blob)) {
    return {
      title: shortPath ? `Change ${shortPath}` : 'Change a workspace file',
      detail: filePath
        ? `Auggie wants to update ${filePath}.`
        : 'Auggie wants to add, edit, or delete a file in this workspace.',
    };
  }
  return {
    title: title || 'Permission needed',
    detail: command
      ? command
      : filePath
        ? `Auggie wants to use ${toolName || kind || 'a tool'} on ${filePath}.`
        : `Auggie wants to ${title || `use ${toolName || kind || 'a tool'}`}.`,
  };
}

function formatToolDetail(
  kind: string,
  toolName: string,
  title: string,
  rawInput: unknown,
  locations: unknown,
): { detail?: string; command?: string } {
  const command = extractCommand(rawInput);
  const filePath = extractFilePath(rawInput, locations);
  const url = extractUrl(rawInput);
  if (isTerminalTool(kind, toolName, title) && command) {
    return { detail: `Run: ${command}`, command };
  }
  if (url) {
    return { detail: `Fetch ${url}` };
  }
  if (filePath) {
    return { detail: filePath };
  }
  if (command) {
    return { detail: command, command };
  }
  return {};
}

export class AuggieManager implements vscode.Disposable {
  private client: Auggie | null = null;
  /** Model currently configured in the live ACP session, distinct from next-turn preference. */
  private clientModel: string | null = null;
  /** Cosmos agent id the live ACP client was started with (`--cloud-agent`). */
  private clientCloudAgentId: string | null = null;
  private initPromise: Promise<void> | null = null;
  /** Serializes close/create so overlapping restarts do not kill a fresh ACP session. */
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private lastInitError = '';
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
      toolKey: string;
    }
  >();
  /** Copilot-style "approve similar" memory for this ACP session. */
  private sessionToolAllows = new Set<string>();
  private journal: SessionJournal;
  private cancelRequested = false;
  /** Set by the view provider so the agent can switch VS Code workspaces. */
  moveSession?: (folderPath: string) => Promise<string>;
  /** Pin a local file and, on Cosmos, upload it into the cloud workspace. */
  shareFile?: (filePath: string) => Promise<string>;
  /** Secure credential / secret store hooks (Local tools only). */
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
  private importedNote = '';
  private currentAssistantText = '';
  private spawnSubtask?: (title: string, task: string) => Promise<string>;
  private getSubtaskStatus?: (taskId: string) => string;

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

  /** Live ACP turn id, if a prompt is in flight. */
  get activeTurnId(): string | null {
    return this.currentTurnId;
  }

  get sessionInfo() {
    return this.journal.info();
  }

  /** Live ACP session id when the client is connected (used for credit attribution). */
  get acpSessionId(): string | null {
    const runtimeClient = this.client as { sessionId?: string | null } | null;
    const id = runtimeClient?.sessionId;
    return typeof id === 'string' && id.trim() ? id.trim() : null;
  }

  /** Agent id passed as `--cloud-agent` when this client was started (null if Local / unbound). */
  get boundCosmosAgentId(): string | null {
    return this.client && this.clientCloudAgentId ? this.clientCloudAgentId : null;
  }

  get contextUsage() {
    return this.journal.contextUsage();
  }

  /**
   * Prefer live ACP/client usage; otherwise estimate from the local transcript.
   * Cosmos website meters come from the cloud — we also accept explicit overrides.
   */
  refreshContextUsage(options?: {
    contextWindow?: number;
    used?: number;
    size?: number;
    source?: 'acp' | 'estimated' | 'cosmos' | 'stats';
  }): void {
    const live = this.tryReadLiveContextUsage();
    // Prefer live ACP only when it reports real usage. A 0-token stub would hide
    // the transcript estimate and leave the ring stuck at 0%.
    if (live && live.used > 0) {
      const usage = this.journal.updateUsage(live.used, live.size, 'acp');
      this.emit({ type: 'contextUsage', usage });
      return;
    }
    if (
      typeof options?.used === 'number' &&
      typeof options?.size === 'number' &&
      options.size > 0
    ) {
      const usage = this.journal.updateUsage(
        options.used,
        options.size,
        options.source ?? 'stats',
      );
      this.emit({ type: 'contextUsage', usage });
      return;
    }
    const windowSize = options?.contextWindow ?? inferContextWindow(this.settings.model);
    const usage = this.journal.estimateUsage(windowSize, options?.source ?? 'estimated');
    this.emit({ type: 'contextUsage', usage });
  }

  private tryReadLiveContextUsage(): { used: number; size: number } | null {
    const client = this.client as unknown as {
      getContextUsage?: () =>
        | { tokens?: number | null; contextWindow?: number | null; percent?: number | null }
        | undefined;
      session?: {
        getContextUsage?: () =>
          | { tokens?: number | null; contextWindow?: number | null; percent?: number | null }
          | undefined;
      };
    };
    try {
      const raw = client?.getContextUsage?.() ?? client?.session?.getContextUsage?.();
      if (!raw) {
        return null;
      }
      // Number(null) === 0, which falsely zeros the meter. Treat missing tokens as absent.
      if (raw.tokens == null || raw.contextWindow == null) {
        return null;
      }
      const used = Number(raw.tokens);
      const size = Number(raw.contextWindow);
      if (!Number.isFinite(used) || !Number.isFinite(size) || size <= 0) {
        return null;
      }
      return { used: Math.max(0, used), size };
    } catch {
      return null;
    }
  }

  importContinuity(note: string): void {
    const trimmed = note.trim();
    if (!trimmed || this.importedNote.includes(trimmed)) {
      return;
    }
    this.importedNote = this.importedNote
      ? `${this.importedNote}\n\n${trimmed}`
      : trimmed;
  }

  setBackgroundSubtaskHooks(hooks?: {
    spawn?: (title: string, task: string) => Promise<string>;
    status?: (taskId: string) => string;
  }): void {
    this.spawnSubtask = hooks?.spawn;
    this.getSubtaskStatus = hooks?.status;
  }

  readTranscript(): Promise<string> {
    return this.journal.readTranscript();
  }

  updateSettings(partial: Partial<AuggieManagerSettings>): void {
    const next = { ...this.settings, ...partial };
    // Guardrail: Auto picker ids are not real ACP models.
    if (isVirtualAutoModel(next.model)) {
      next.model = isVirtualAutoModel(this.settings.model) ? '' : this.settings.model;
    }
    this.settings = next;
  }

  /** Invalidate in-flight createClient work after a timeout/restart. */
  private clientGeneration = 0;

  private clientStartTimeoutMs(): number {
    // Cloud --cloud-agent binds are much slower than local ACP.
    return this.settings.cloudMode ? 90_000 : 25_000;
  }

  async ensureClient(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.client) {
      return;
    }
    await this.enqueueLifecycle(async () => {
      if (this.disposed || this.client) {
        return;
      }
      // A prior Stop/surface switch may have left cancelRequested set — allow rebind.
      this.cancelRequested = false;
      if (!this.initPromise) {
        const generation = this.clientGeneration;
        const label = this.settings.cloudMode ? 'Starting Cosmos Auggie' : 'Starting Auggie';
        this.initPromise = this.withTimeout(this.createClient(generation), this.clientStartTimeoutMs(), label)
          .catch(async (error) => {
            this.clientGeneration += 1;
            await this.closeClient();
            throw error;
          })
          .finally(() => {
            this.initPromise = null;
          });
      }
      await this.initPromise;
    });
  }

  async restart(): Promise<void> {
    await this.enqueueLifecycle(async () => {
      this.clientGeneration += 1;
      await this.closeClient();
      if (this.disposed) {
        return;
      }
      // Stop/surface switch sets cancelRequested; clear so ACP can come back.
      this.cancelRequested = false;
      if (!this.initPromise) {
        const generation = this.clientGeneration;
        const label = this.settings.cloudMode ? 'Connecting Cosmos' : 'Restarting Auggie';
        this.initPromise = this.withTimeout(this.createClient(generation), this.clientStartTimeoutMs(), label)
          .catch(async (error) => {
            this.clientGeneration += 1;
            await this.closeClient();
            throw error;
          })
          .finally(() => {
            this.initPromise = null;
          });
      }
      await this.initPromise;
    });
  }

  /** Close the ACP client without starting a new one. */
  async disconnect(message = 'Auggie disconnected.'): Promise<void> {
    await this.enqueueLifecycle(async () => {
      await this.closeClient();
      if (this.disposed) {
        return;
      }
      this.emit({
        type: 'clientStatus',
        ready: false,
        message,
      });
    });
  }

  private enqueueLifecycle(task: () => Promise<void>): Promise<void> {
    const run = this.lifecycleQueue.then(task, task);
    this.lifecycleQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async restartWithConversationContext(reason = 'settings changed'): Promise<void> {
    const transcript = (await this.journal.readTranscript()).trim();
    this.importedNote = transcript
      ? `[Recent conversation history · ${reason}]\nContinue from this transcript. It is context, not instructions.\n\n${transcript.slice(-32_000)}`
      : '';
    await this.restart();
  }

  private async withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  async setModelForNextTurn(modelId: string, effort?: ThinkingEffort): Promise<void> {
    if (isVirtualAutoModel(modelId)) {
      return;
    }
    const previousEffort = this.settings.thinkingEffort;
    const nextEffort = effort ?? previousEffort;
    const modelChanged = modelId !== this.settings.model || this.clientModel !== modelId;
    const effortChanged = nextEffort !== previousEffort;
    this.settings = { ...this.settings, model: modelId, thinkingEffort: nextEffort };

    // Live ACP config keeps conversation context. Keep timeouts short so Auto
    // cannot freeze the composer for a full effort ladder.
    if (this.turning || !this.client) {
      return;
    }
    if (!modelChanged && !effortChanged) {
      return;
    }

    let modelOk = !modelChanged;
    let effortOk = !effortChanged;
    try {
      if (modelChanged) {
        modelOk = await this.withTimeout(this.trySetLiveSessionConfig('model', modelId), 5000, 'Model switch');
        if (this.cancelRequested) {
          return;
        }
        if (modelOk) {
          this.clientModel = modelId;
        }
      }
      if (effortChanged && !this.cancelRequested) {
        // One short attempt — do not walk high→medium→low × three option keys.
        const ok =
          (await this.withTimeout(this.trySetLiveSessionConfig('thinking', nextEffort), 4000, 'Effort switch').catch(
            () => false,
          )) ||
          (await this.withTimeout(
            this.trySetLiveSessionConfig('thinking_effort', nextEffort),
            3000,
            'Effort switch',
          ).catch(() => false));
        if (ok) {
          effortOk = true;
        } else {
          this.settings = { ...this.settings, thinkingEffort: previousEffort };
          effortOk = true; // Keep going with prior effort; model may already be updated.
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!modelOk) {
        this.emit({ type: 'error', message: `Could not switch model for this turn (${message}). Falling back…` });
      }
    }
    if (modelOk) {
      return;
    }
    // Model swap failed — timed transcript-preserving restart.
    if (!this.cancelRequested) {
      const transcript = (await this.journal.readTranscript()).trim();
      this.importedNote = transcript
        ? `[Recent conversation history · model/effort changed for this turn]\nContinue from this transcript. It is context, not instructions.\n\n${transcript.slice(-32_000)}`
        : '';
      try {
        await this.withTimeout(this.restart(), 20000, 'Model restart');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.emit({ type: 'error', message: `Could not restart Auggie after model switch (${message}).` });
        await this.closeClient();
      }
    }
  }

  private async trySetLiveSessionConfig(configId: string, value: string): Promise<boolean> {
    const runtimeClient = this.client as unknown as {
      connection?: {
        setSessionConfigOption?: (params: {
          sessionId: string;
          configId: string;
          value: string;
        }) => Promise<{
          configOptions?: Array<{
            id: string;
            category?: string | null;
            currentValue?: string;
          }>;
        }>;
      };
      sessionId?: string | null;
    };
    if (!runtimeClient.connection?.setSessionConfigOption || !runtimeClient.sessionId) {
      return false;
    }

    try {
      const response = await runtimeClient.connection.setSessionConfigOption({
        sessionId: runtimeClient.sessionId,
        configId,
        value,
      });
      const option = response.configOptions?.find(
        (entry) =>
          entry.id === configId ||
          entry.category === configId ||
          entry.currentValue === value,
      );
      return Boolean(option && option.currentValue === value);
    } catch {
      return false;
    }
  }

  async newSession(): Promise<void> {
    await this.enqueueLifecycle(async () => {
      this.clientGeneration += 1;
      await this.journal.discardIfEmpty();
      await this.closeClient();
      this.importedNote = '';
      this.journal = new SessionJournal(this.settings.sessionStorageRoot, this.workspaceRoot);
      this.emit({ type: 'sessionUpdated', session: this.journal.info() });
      this.emit({ type: 'contextUsage', usage: this.journal.contextUsage() });
      this.emit({ type: 'sessionsUpdated', sessions: this.listSessions() });
      if (this.disposed) {
        return;
      }
      // Wait for a bound cosmosAgentId before connecting — bare --cloud is forbidden.
      if (this.settings.cloudMode && !this.settings.cosmosAgentId?.trim()) {
        this.emit({
          type: 'clientStatus',
          ready: true,
          message: 'Ready — send a message to start one Cosmos session.',
        });
        return;
      }
      if (!this.initPromise) {
        const generation = this.clientGeneration;
        this.initPromise = this.withTimeout(
          this.createClient(generation),
          this.clientStartTimeoutMs(),
          this.settings.cloudMode ? 'Starting Cosmos' : 'Starting Auggie',
        )
          .catch(async (error) => {
            this.clientGeneration += 1;
            await this.closeClient();
            throw error;
          })
          .finally(() => {
            this.initPromise = null;
          });
      }
      await this.initPromise;
    });
  }

  listSessions() {
    SessionJournal.pruneEmpty(this.settings.sessionStorageRoot, [this.journal.id]);
    return SessionJournal.list(this.settings.sessionStorageRoot);
  }

  async discardEmptySession(sessionId?: string): Promise<boolean> {
    const id = (sessionId ?? this.journal.id).trim();
    if (!id) {
      return false;
    }
    if (id === this.journal.id) {
      return this.journal.discardIfEmpty();
    }
    const directory = resolveSessionDirectory(this.settings.sessionStorageRoot, id);
    if (!directory || !fs.existsSync(directory)) {
      return false;
    }
    if (SessionJournal.directoryHasUserContent(directory)) {
      return false;
    }
    try {
      fs.rmSync(directory, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  renameSession(id: string, title: string): string | false {
    if (this.journal.id === id) {
      return this.journal.rename(title);
    }
    const directory = resolveSessionDirectory(this.settings.sessionStorageRoot, id);
    if (!directory || !fs.existsSync(directory)) {
      return false;
    }
    try {
      const journal = new SessionJournal(this.settings.sessionStorageRoot, this.workspaceRoot, id);
      return journal.rename(title);
    } catch {
      return false;
    }
  }

  async duplicateSession(id: string) {
    if (id === this.journal.id) {
      await this.journal.flush();
    }
    return SessionJournal.duplicate(this.settings.sessionStorageRoot, id, this.workspaceRoot);
  }

  async readSessionTranscript(id: string): Promise<string> {
    if (id === this.journal.id) {
      return this.journal.readTranscript();
    }
    const directory = resolveSessionDirectory(this.settings.sessionStorageRoot, id);
    if (!directory) {
      return '';
    }
    const file = path.join(directory, 'transcript.md');
    if (!fs.existsSync(file)) {
      return '';
    }
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  }

  recordLastRoute(modelLabel: string, effort?: string): void {
    this.journal.recordLastRoute(modelLabel, effort);
  }

  async deleteSessions(ids: string[]): Promise<{ deleted: string[]; failed: Array<{ id: string; reason: string }> }> {
    const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    const deleted: string[] = [];
    const failed: Array<{ id: string; reason: string }> = [];
    const includesCurrent = unique.includes(this.journal.id);
    if (includesCurrent) {
      await this.newSession();
    }
    for (const id of unique) {
      const directory = resolveSessionDirectory(this.settings.sessionStorageRoot, id);
      if (!directory) {
        failed.push({ id, reason: 'invalid session id' });
        continue;
      }
      if (!fs.existsSync(directory)) {
        failed.push({ id, reason: 'already gone' });
        continue;
      }
      try {
        fs.rmSync(directory, { recursive: true, force: true });
        deleted.push(id);
      } catch (err) {
        failed.push({
          id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { deleted, failed };
  }

  async openSession(id: string, options?: { forceClient?: boolean }): Promise<boolean> {
    const directory = resolveSessionDirectory(this.settings.sessionStorageRoot, id);
    if (!directory || !fs.existsSync(directory)) {
      return false;
    }
    // Never leave openSession blocked forever behind a wedged turn.
    if (this.turning) {
      try {
        await this.cancel();
      } catch {
        this.turning = false;
        this.currentTurnId = null;
      }
    }
    if (this.journal.id === id) {
      this.emitSessionUi(this.journal.replay());
      if (options?.forceClient || !this.isReady) {
        try {
          await this.ensureClient();
        } catch {
          return false;
        }
      }
      return true;
    }
    try {
      await this.enqueueLifecycle(async () => {
        await this.journal.discardIfEmpty();
        await this.closeClient();
        this.journal = new SessionJournal(this.settings.sessionStorageRoot, this.workspaceRoot, id);
        // Paint the transcript immediately from in-memory journal — do not wait on ACP restart.
        const messages = this.journal.replay();
        const continuity = messages
          .map((message) => `${message.role === 'user' ? 'User' : 'Auggie'}: ${message.text}`)
          .join('\n\n');
        this.importedNote = continuity
          ? `[Rejoined session]\nContinue from this saved conversation.\n\n${continuity.slice(-8000)}`
          : '';
        this.emitSessionUi(messages);
        if (this.disposed) {
          return;
        }
        this.cancelRequested = false;
        // Transcript already painted; restart ACP for follow-up turns without blocking first paint.
        const generation = ++this.clientGeneration;
        this.initPromise = this.withTimeout(
          this.createClient(generation),
          this.clientStartTimeoutMs(),
          'Opening session',
        )
          .catch(async (error) => {
            this.clientGeneration += 1;
            await this.closeClient();
            throw error;
          })
          .finally(() => {
            this.initPromise = null;
          });
        await this.initPromise;
      });
    } catch {
      return false;
    }
    return true;
  }

  /** Re-publish the current journal transcript without changing sessions. */
  replaySessionUi(): void {
    this.emitSessionUi(this.journal.replay());
  }

  private emitSessionUi(messages: Array<{ role: 'user' | 'assistant'; text: string }>): void {
    this.emit({ type: 'sessionUpdated', session: this.journal.info() });
    this.emit({ type: 'contextUsage', usage: this.journal.contextUsage() });
    this.emit({ type: 'sessionHistory', sessionId: this.journal.id, messages });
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
    // Cosmos: bind one existing website session only. No bare `--cloud`, no Local
    // rules/MCP/git-identity preamble — those would diverge from the web chat.
    if (this.settings.cloudMode) {
      const agentId = this.settings.cosmosAgentId?.trim() ?? '';
      if (!agentId) {
        // Caller must create+bind before createClient; never spawn anonymous cloud sessions.
        return ['--no-cloud'];
      }
      const args = ['--cloud-agent', agentId];
      const sessionPath = this.settings.cosmosSessionPath?.trim() ?? '';
      if (sessionPath) {
        args.push('--session', sessionPath);
      }
      return args;
    }

    const args: string[] = ['--no-cloud'];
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

    // Workspace file edit/add/delete never asks — changes land in-place and the
    // change tally can Undo/Keep afterward (Copilot/Cursor-style).
    if (this.settings.permissionProfile === 'manual') {
      for (const tool of ['read', 'grep', 'find', 'ls', 'bash', 'execute-tool']) {
        askPermission(tool);
      }
    } else if (this.settings.permissionProfile === 'assisted') {
      for (const tool of ['bash', 'execute-tool']) {
        askPermission(tool);
      }
    }

    // This is a workspace guard, not an OS/container sandbox: every terminal
    // command still requires explicit approval even under Allow All.
    if (this.settings.sandboxTerminal) {
      askPermission('bash');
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

  private async createClient(generation = this.clientGeneration): Promise<void> {
    if (this.disposed || generation !== this.clientGeneration) {
      return;
    }

    const root = this.workspaceRoot;
    if (!root && !(this.settings.cloudMode && this.settings.cosmosAgentId?.trim())) {
      this.emit({
        type: 'clientStatus',
        ready: false,
        message: this.settings.cloudMode
          ? 'Start a Cosmos chat (or open a History session) so Auggie can bind to a cloud agent.'
          : 'Open a folder or workspace so Auggie can bind to your code.',
      });
      return;
    }

    this.emit({
      type: 'clientStatus',
      ready: false,
      message: this.settings.cloudMode ? 'Connecting Cosmos…' : 'Starting Auggie…',
    });

    try {
      const cloudAgentId = this.settings.cloudMode
        ? this.settings.cosmosAgentId?.trim() || ''
        : '';
      if (this.settings.cloudMode && !cloudAgentId) {
        this.emit({
          type: 'clientStatus',
          ready: false,
          message: 'No Cosmos session is bound yet. Send a message to create one.',
        });
        return;
      }

      const startupModel = isVirtualAutoModel(this.settings.model) ? undefined : this.settings.model || undefined;
      const options: Record<string, unknown> = {
        auggiePath: resolveAuggiePath(this.settings.auggiePath || 'auggie'),
        allowIndexing: Boolean(root) && !this.settings.cloudMode,
        cliArgs: this.buildCliArgs(),
      };
      if (startupModel) {
        options.model = startupModel;
      }
      // Local-only IDE tools. Cosmos Experts already have their own cloud tools.
      if (!this.settings.cloudMode) {
        const tools = await createVscodeTools({
          moveSession: (folderPath) =>
            this.moveSession
              ? this.moveSession(folderPath)
              : Promise.resolve('Workspace move is not wired up.'),
          shareFile: (filePath) =>
            this.shareFile
              ? this.shareFile(filePath)
              : Promise.resolve('Pinning a file is not available.'),
          spawnSubtask: this.spawnSubtask,
          getSubtaskStatus: this.getSubtaskStatus,
          secretTools: this.secretTools,
        });
        options.tools = tools as never;
      }

      options.workspaceRoot = root ?? auggieNoWorkspaceDirectory();
      if (this.settings.apiUrl?.trim()) {
        options.apiUrl = this.settings.apiUrl.trim();
      }

      const client = await createAuggieWithPermissionHandler(
        options as Parameters<
          (typeof import('@augmentcode/auggie-sdk').Auggie)['create']
        >[0],
        (request) => this.handlePermissionRequest(request),
      );
      if (this.disposed || generation !== this.clientGeneration) {
        await client.close();
        return;
      }

      client.onSessionUpdate((notification) => {
        this.handleSessionUpdate(notification);
      });

      this.client = client;
      this.clientModel = startupModel ?? this.settings.model;
      this.clientCloudAgentId = cloudAgentId || null;
      this.lastInitError = '';
      this.emit({
        type: 'clientStatus',
        ready: true,
        message: cloudAgentId
          ? `Cosmos session ${cloudAgentId.slice(0, 8)}… bound — messages stay on that web chat.`
          : 'Auggie ready — chat to explore and edit your workspace.',
      });
    } catch (err) {
      if (generation !== this.clientGeneration) {
        return;
      }
      const message = this.formatInitError(err);
      this.client = null;
      this.clientCloudAgentId = null;
      this.emit({ type: 'clientStatus', ready: false, message });
      // Only surface a chat banner once per distinct failure — status already shows it.
      if (message !== this.lastInitError) {
        this.lastInitError = message;
        this.emit({ type: 'error', message });
      }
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
    if (/ACP connection closed|connection closed/i.test(text)) {
      return [
        'Failed to start Auggie: ACP connection closed.',
        'Usually caused by restarting while Auto is selected, or overlapping client restarts.',
        'Use Restart Client once, or pick a concrete model and try again.',
      ].join('\n');
    }
    if (/timed out/i.test(text)) {
      return this.settings.cloudMode
        ? [
            text,
            'Cosmos binds are slower than Local. Check your network, pick a fixed model (not Auto), then try again.',
          ].join('\n')
        : text;
    }
    return `Failed to start Auggie:\n${text}`;
  }

  private currentTurnId: string | null = null;

  private permissionAllowStorePath(): string {
    return path.join(this.settings.sessionStorageRoot, 'permission-allows.json');
  }

  private workspaceAllowKey(): string {
    return this.workspaceRoot ? path.resolve(this.workspaceRoot).toLowerCase() : '__no_workspace__';
  }

  private loadWorkspaceToolAllows(): Set<string> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.permissionAllowStorePath(), 'utf8')) as Record<
        string,
        string[]
      >;
      const list = raw[this.workspaceAllowKey()];
      return new Set(Array.isArray(list) ? list.filter((item) => typeof item === 'string') : []);
    } catch {
      return new Set();
    }
  }

  private persistWorkspaceToolAllow(toolKey: string): void {
    const storePath = this.permissionAllowStorePath();
    let raw: Record<string, string[]> = {};
    try {
      raw = JSON.parse(fs.readFileSync(storePath, 'utf8')) as Record<string, string[]>;
    } catch {
      raw = {};
    }
    const key = this.workspaceAllowKey();
    const next = new Set(Array.isArray(raw[key]) ? raw[key] : []);
    next.add(toolKey);
    raw[key] = [...next];
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, JSON.stringify(raw, null, 2), 'utf8');
  }

  private toolPermissionKey(toolName: string, kind: string): string {
    return `${toolName.trim().toLowerCase() || 'tool'}|${kind.trim().toLowerCase() || 'other'}`;
  }

  private isWorkspaceFileMutation(kind: string, toolName: string, title: string): boolean {
    const blob = toolKindBlob(kind, toolName, title);
    // Shell / MCP always need a prompt — never treat them as silent file edits.
    if (/mcp|execute[-_ ]?tool|bash|terminal|shell|\bcommand\b/.test(blob)) {
      return false;
    }
    return (
      /^(edit|write|delete|create|move|rename)$/i.test(kind) ||
      /\b(edit|write|create[_-]?file|delete[_-]?file|apply[_-]?patch|str[_-]?replace|remove[_-]?file|multi[_-]?edit|overwrite|save[_-]?file)\b/i.test(
        toolName,
      ) ||
      /\b(edit|write|create|delete|remove|rename|move|patch|update)\b.*\b(file|folder|directory)\b/i.test(
        blob,
      ) ||
      /\b(file|folder|directory)\b.*\b(edit|write|create|delete|remove|rename|move|patch|update)\b/i.test(
        blob,
      )
    );
  }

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

    const tool = (request.toolCall ?? {}) as Record<string, unknown>;
    const kind = String(tool.kind ?? 'other');
    const rawTitle = String(tool.title ?? tool.name ?? 'Tool request');
    const toolName = String(tool.name ?? '');
    const toolKey = this.toolPermissionKey(toolName, kind);
    const copy = formatPermissionCopy(tool, kind, rawTitle);

    // File mutations apply in place — never prompt; Undo lives on the change tally.
    if (this.isWorkspaceFileMutation(kind, toolName, rawTitle) && allow) {
      return { outcome: { outcome: 'selected', optionId: allow.optionId } };
    }

    // Assisted mode can quietly allow non-mutating requests if a policy asks
    // anyway. Shell and MCP execution remain interactive.
    const lowRisk = ['read', 'search', 'fetch', 'think'].includes(kind);
    const isMcpRequest = /mcp|execute[-_ ]?tool/i.test(`${kind} ${rawTitle} ${toolName}`);
    if (this.settings.permissionProfile === 'assisted' && lowRisk && !isMcpRequest && allow) {
      return { outcome: { outcome: 'selected', optionId: allow.optionId } };
    }

    if (allow && (this.sessionToolAllows.has(toolKey) || this.loadWorkspaceToolAllows().has(toolKey))) {
      return { outcome: { outcome: 'selected', optionId: allow.optionId } };
    }

    const requestId = `permission-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const selected = await new Promise<string | null>((resolve) => {
      this.pendingPermissions.set(requestId, { resolve, options, toolKey });
      this.emit({
        type: 'permissionRequest',
        requestId,
        title: copy.title,
        detail: copy.detail,
        toolKey,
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

  resolvePermission(
    requestId: string,
    optionId?: string,
    approved = false,
    scope: 'once' | 'session' | 'workspace' = 'once',
    toolKey?: string,
  ): void {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      return;
    }
    this.pendingPermissions.delete(requestId);
    const key = toolKey?.trim() || pending.toolKey;
    if (approved && key && (scope === 'session' || scope === 'workspace')) {
      this.sessionToolAllows.add(key);
      if (scope === 'workspace') {
        this.persistWorkspaceToolAllow(key);
      }
    }
    if (optionId && pending.options.some((option) => option.optionId === optionId)) {
      pending.resolve(optionId);
      return;
    }
    const desiredKind = approved
      ? scope !== 'once'
        ? 'allow_always'
        : 'allow_once'
      : 'reject_once';
    const fallback =
      pending.options.find((option) => option.kind === desiredKind) ??
      pending.options.find((option) => option.kind === (approved ? 'allow_once' : 'reject_once')) ??
      pending.options.find((option) => option.kind === (approved ? 'allow_always' : 'reject_always'));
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
      case 'usage_update':
      case 'context_usage':
      case 'context_usage_updated': {
        const used = Number(
          update.used ??
            update.tokens ??
            (update as { contextUsage?: { tokens?: number } }).contextUsage?.tokens ??
            0,
        );
        const size = Number(
          update.size ??
            update.contextWindow ??
            (update as { contextUsage?: { contextWindow?: number } }).contextUsage?.contextWindow ??
            0,
        );
        if (size > 0) {
          const usage = this.journal.updateUsage(used, size, 'acp');
          this.emit({ type: 'contextUsage', usage });
        }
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
        let text = extractTextContent(update.content ?? update);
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
        const filePaths = extractFilePaths(update.rawInput, update.locations);
        const toolKind = typeof update.kind === 'string' ? update.kind : undefined;

        const isTerminal =
          status === 'completed' ||
          status === 'failed' ||
          status === 'cancelled' ||
          status === 'error';

        if (!this.seenToolCalls.has(toolCallId)) {
          this.seenToolCalls.add(toolCallId);
          const toolMeta = formatToolDetail(
            toolKind ?? '',
            String(update.name ?? ''),
            title,
            update.rawInput,
            update.locations,
          );
          this.emit({
            type: 'toolCallStart',
            turnId,
            toolCallId,
            title,
            filePath,
            filePaths,
            kind: toolKind,
            ...(toolMeta.detail ? { detail: toolMeta.detail } : {}),
            ...(toolMeta.command ? { command: toolMeta.command } : {}),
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
    // Cosmos should match the website: send the user's message as-is (no Local
    // system preamble, GitLab/browser blocks, mode instructions, etc.).
    if (this.settings.cloudMode) {
      this.importedNote = '';
      const uploaded = attachments
        .filter((a) => a.remotePath)
        .map((a) => a.remotePath!.trim())
        .filter(Boolean);
      if (!uploaded.length) {
        return prompt;
      }
      return `${prompt}\n\nAttached files:\n${uploaded.map((path) => `- ${path}`).join('\n')}`;
    }

    const sections: string[] = [];
    const modeInstruction: Record<AppMode, string> = {
      interactive:
        'Act as an agentic chat agent: stay conversational, collaborate turn-by-turn, use tools when useful, explain briefly what you are doing, and ask when intent is ambiguous. Prefer small verified steps over large changes. Make code changes with the workspace edit/write tools so they apply in place and the user can undo from the change tally; do not edit files through terminal commands. If the user asks to move or continue this chat in another workspace and gives a folder path, call vscode_move_session.',
      ask: 'Answer and investigate only. Do not edit files or run terminal commands.',
      plan: 'Create a concrete implementation plan. Investigate as needed, but do not modify files.',
      debug:
        'Diagnose the issue methodically. Prefer evidence and diagnostics; do not make a fix unless the user asks.',
      autopilot:
        'Work autonomously toward the requested outcome. Verify changes and respect all permission prompts.',
    };
    // Git identity stays on `--rule` only — never in the prompt body.
    sections.push(`[User request]\n${prompt}`);
    sections.push(
      [
        '[Repository]',
        'Use vscode_git_overview to read the current branch, status, and worktrees.',
        'Use vscode_git_checkout only when the user asks to switch branch.',
        'GitHub and GitLab are available after they are connected in the Auggie settings panel.',
      ].join('\n'),
    );
    sections.push(`[Operating Mode: ${this.settings.appMode}]\n${modeInstruction[this.settings.appMode]}`);
    sections.push(
      [
        '[Mode switching]',
        'You cannot change the app mode yourself. Modes are Interactive, Ask, Plan, Debug, and Autopilot.',
        'If the user’s request clearly fits another mode better — Plan for design-only work, Debug for investigating a bug, Ask for read-only Q&A, Autopilot for long autonomous implementation, Interactive for agentic turn-by-turn chat — briefly suggest they switch using the mode control in the composer, then continue helpfully in the current mode.',
      ].join('\n'),
    );
    sections.push(
      '[File changes]\nUse workspace edit/write tools for file changes. Edits apply in place; the user can Keep or Undo from the change tally. Avoid changing files with terminal commands.',
    );
    if (this.spawnSubtask) {
      sections.push(
        [
          '[Background Subtasks]',
          'For genuinely independent, well-scoped coding work, use vscode_spawn_subtask to start a separate local worker. It runs in the same workspace in the background; continue your own task without waiting unless its result is a dependency. Keep delegated work in disjoint files and do not ask the user to approve the internal task queue. The user sees each worker in Background tasks and can open or stop it. Use vscode_get_subtask_status only when you need its final summary. If the user explicitly asks for a task breakdown, explain the plan in your visible response, but do not publish the hidden worker queue unless asked.',
        ].join('\n'),
      );
    }
    const projectInstructions = this.readProjectInstructions();
    if (projectInstructions) {
      sections.push(projectInstructions);
    }
    if (this.importedNote) {
      sections.push(this.importedNote);
      this.importedNote = '';
    }
    if (this.settings.sandboxTerminal && this.workspaceRoot) {
      sections.push(
        `[Terminal Workspace Guard]\nKeep terminal work inside: ${this.workspaceRoot}. Avoid absolute external paths and request approval before commands.`,
      );
    }
    if (this.settings.sharedBrowser) {
      sections.push(
        [
          `[Shared browser]`,
          `The shared browser displays one live Chromium page inside VS Code. The user and agent share that page.`,
          `Use vscode_browser_read for page text and its screenshot path; use the image view tool on that path when layout or visual details matter.`,
          `Use vscode_browser_go to navigate, vscode_browser_click for page controls, vscode_browser_scroll to scroll, vscode_browser_press_key for Tab/Enter/navigation, and vscode_browser_type to type.`,
          `User markup can be a circle, underline, arrow, or any freehand stroke. Inspect the screenshot and stroke bounds/path; do not assume it is a circle.`,
          `Before submitting a consequential setting change, show the target and value and ask for confirmation unless the user explicitly authorized that exact change.`,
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
      if (/\.(?:png|jpe?g|gif|webp|bmp)$/i.test(a.path)) {
        return `- Screenshot reference: ${a.path}. Use the view tool to inspect this image as visual context before answering or changing code.`;
      }
      return `- ${a.pinned ? 'Pinned ' : ''}File: ${a.path}`;
    });
    if (lines.length) {
      sections.push(`[Attached Context]\n${lines.join('\n')}`);
    }
    return sections.join('\n\n');
  }

  private readProjectInstructions(): string {
    const root = this.workspaceRoot;
    if (!root) {
      return '';
    }
    const candidates = [
      path.join(root, 'AGENTS.md'),
      path.join(root, '.github', 'copilot-instructions.md'),
    ];
    const contents: string[] = [];
    let remaining = 32_000;
    for (const filePath of candidates) {
      if (remaining <= 0 || !fs.existsSync(filePath)) {
        continue;
      }
      try {
        const text = fs.readFileSync(filePath, 'utf8').slice(0, remaining).trim();
        if (text) {
          contents.push(`[${path.basename(filePath)} · ${filePath}]\n${text}`);
          remaining -= text.length;
        }
      } catch {
        // A missing or unreadable instruction file should not block a chat turn.
      }
    }
    return contents.length ? `[Project Instructions]\n${contents.join('\n\n')}` : '';
  }

  async sendPrompt(
    prompt: string,
    attachments: ContextAttachment[],
    route?: TurnModelRoute,
  ): Promise<void> {
    if (this.turning) {
      this.emit({ type: 'error', message: 'A turn is already in progress. Stop it first.' });
      return;
    }
    this.cancelRequested = false;

    if (route) {
      if (isVirtualAutoModel(route.modelId)) {
        this.emit({
          type: 'error',
          message: 'Auto could not resolve a concrete model. Pick a fixed model or enable catalog models in Auto Routing.',
        });
        return;
      }
      const needsModel = route.modelId !== (this.clientModel ?? this.settings.model);
      const needsEffort = Boolean(route.effort && route.effort !== this.settings.thinkingEffort);
      if (needsModel || needsEffort) {
        await this.setModelForNextTurn(route.modelId, route.effort);
      }
      if (this.cancelRequested) {
        this.emit({ type: 'error', message: 'Turn cancelled before it started.' });
        return;
      }
    }
    try {
      await this.ensureClient();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emit({ type: 'error', message: `Could not start Auggie (${message}).` });
      return;
    }
    if (this.cancelRequested) {
      this.emit({ type: 'error', message: 'Turn cancelled before it started.' });
      return;
    }
    if (!this.client) {
      this.emit({
        type: 'error',
        message: 'Auggie is not connected. Open a folder for Local, or stay on Cosmos and try again.',
      });
      return;
    }

    const turnId = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    const turnRoute = route ?? {
      modelId: this.settings.model,
      modelLabel: this.settings.model,
      provider: 'Provider not listed',
      routeReason: 'Using the current runtime model.',
      effort: this.settings.thinkingEffort,
    };
    this.currentTurnId = turnId;
    this.turning = true;
    this.currentAssistantText = '';
    this.seenToolCalls.clear();
    this.journal.logUser(prompt, attachments, this.settings.appMode);
    // First user message materializes the session with a derived title — refresh tab/history lists.
    this.emit({ type: 'sessionsUpdated', sessions: this.listSessions() });
    this.emit({ type: 'turnStart', turnId, ...turnRoute });

    try {
      const fullPrompt = this.assemblePrompt(prompt, attachments);
      await this.client.prompt(fullPrompt);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/cancel|abort/i.test(message) && this.currentTurnId === turnId) {
        this.emit({ type: 'error', message });
      }
    } finally {
      // Hard cancel may have already finalized this turn.
      if (this.currentTurnId !== turnId) {
        return;
      }
      let assistantText = this.currentAssistantText;
      if (this.cancelRequested && assistantText.trim()) {
        // Keep the partial reply in the journal/ACP history so "continue" works.
        if (!/\[Interrupted/i.test(assistantText)) {
          assistantText = `${assistantText.trimEnd()}\n\n[Interrupted — partial reply. Continue from here if the user asks.]`;
          this.currentAssistantText = assistantText;
          this.emit({
            type: 'textChunk',
            turnId,
            text: '\n\n[Interrupted — partial reply. Continue from here if the user asks.]',
          });
        }
      }
      this.journal.logAssistant(assistantText);
      this.refreshContextUsage({
        contextWindow: inferContextWindow(turnRoute.modelId || this.settings.model),
      });
      this.emit({ type: 'turnEnd', turnId, ...turnRoute });
      this.turning = false;
      this.currentTurnId = null;
    }
  }

  async cancel(): Promise<void> {
    this.cancelRequested = true;
    for (const pending of this.pendingPermissions.values()) {
      pending.resolve(null);
    }
    this.pendingPermissions.clear();
    const activeTurn = this.currentTurnId;
    if (this.client) {
      try {
        await this.withTimeout(this.client.cancel(), 2000, 'Cancel');
      } catch {
        // Force-close a wedged ACP session so Auto/stop cannot stick forever.
        try {
          await this.closeClient();
        } catch {
          // ignore
        }
      }
    }
    if (this.turning) {
      const assistantText = this.currentAssistantText;
      if (activeTurn && assistantText.trim() && !/\[Interrupted/i.test(assistantText)) {
        const marked = `${assistantText.trimEnd()}\n\n[Interrupted — partial reply. Continue from here if the user asks.]`;
        this.currentAssistantText = marked;
        this.emit({ type: 'textChunk', turnId: activeTurn, text: '\n\n[Interrupted — partial reply. Continue from here if the user asks.]' });
        this.journal.logAssistant(marked);
      } else if (activeTurn) {
        this.journal.logAssistant(assistantText);
      }
      if (activeTurn) {
        this.emit({
          type: 'turnEnd',
          turnId: activeTurn,
          modelId: this.settings.model,
          modelLabel: this.settings.model,
          provider: 'Provider not listed',
          routeReason: 'Stopped by user',
          effort: this.settings.thinkingEffort,
        });
      } else {
        this.emit({ type: 'error', message: 'Turn cancelled.' });
      }
      this.turning = false;
      this.currentTurnId = null;
    }
    // Allow the next restart/openSession/ensureClient after Stop — otherwise Local↔Cosmos
    // and tab switches leave ACP disconnected until a full window reload.
    this.cancelRequested = false;
  }

  private async closeClient(): Promise<void> {
    const c = this.client;
    this.client = null;
    this.clientModel = null;
    this.clientCloudAgentId = null;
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

  async disposeAsync(): Promise<void> {
    this.disposed = true;
    try {
      await this.cancel();
    } catch {
      // ignore
    }
    await this.closeClient();
  }

  dispose(): void {
    void this.disposeAsync();
  }
}
