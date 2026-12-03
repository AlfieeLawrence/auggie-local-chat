import * as fs from 'fs';
import * as path from 'path';
import type {
  AppMode,
  ChatSessionInfo,
  ContextAttachment,
  ContextUsage,
  SavedSession,
} from './types';

type JournalMessage = {
  timestamp: string;
  role: 'user' | 'assistant';
  text: string;
};

type JournalTool = {
  timestamp: string;
  title: string;
  status: string;
  filePath?: string;
  summary?: string;
};

function sessionId(): string {
  const date = new Date().toISOString().replace(/[:.]/g, '-');
  return `${date}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Resolve a session directory under storageRoot/sessions only.
 * Rejects path separators, `.` / `..`, and any id that escapes the sessions root.
 */
export function resolveSessionDirectory(storageRoot: string, id: string): string | null {
  const trimmed = id.trim();
  if (!trimmed || /[\0\\/]/.test(trimmed) || trimmed === '.' || trimmed === '..') {
    return null;
  }
  if (path.basename(trimmed) !== trimmed) {
    return null;
  }
  const sessionsRoot = path.resolve(storageRoot, 'sessions');
  const resolved = path.resolve(sessionsRoot, trimmed);
  const prefix = sessionsRoot.endsWith(path.sep) ? sessionsRoot : `${sessionsRoot}${path.sep}`;
  if (!resolved.startsWith(prefix)) {
    return null;
  }
  return resolved;
}

function readMeta(directory: string): SavedSession | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(directory, 'meta.json'), 'utf8')) as SavedSession;
    if (!parsed?.id || !parsed.title) {
      return null;
    }
    return {
      id: parsed.id,
      title: parsed.title,
      startedAt: parsed.startedAt ?? '',
      updatedAt: parsed.updatedAt ?? '',
      workspace: parsed.workspace ?? '',
      storagePath: directory,
      titleLocked: Boolean(parsed.titleLocked),
      lastModelLabel: parsed.lastModelLabel,
      lastEffort: parsed.lastEffort,
      contextUsed: parsed.contextUsed,
      contextSize: parsed.contextSize,
      contextPercent: parsed.contextPercent,
      contextSource: parsed.contextSource,
    };
  } catch {
    return null;
  }
}

function csvCell(value: unknown): string {
  const text = value == null ? '' : String(value);
  return `"${text.replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
}

/**
 * Durable per-chat audit trail and continuity checkpoint.
 *
 * Files:
 * - transcript.md: readable conversation and tool activity
 * - events.csv: spreadsheet-friendly event timeline
 * - key-log.jsonl: machine-readable events
 * - continuity.md: compact recovery context refreshed near the context limit
 */
export class SessionJournal {
  readonly id: string;
  readonly startedAt: string;
  readonly directory: string;

  private messages: JournalMessage[] = [];
  private tools: JournalTool[] = [];
  private pinned = new Map<string, ContextAttachment>();
  private usage: ContextUsage = {
    used: 0,
    size: 0,
    percent: 0,
    checkpointed: false,
  };
  private writeQueue: Promise<void> = Promise.resolve();
  private titleLocked = false;
  private customTitle = 'New chat';
  private lastModelLabel?: string;
  private lastEffort?: string;
  /** True once the session folder exists on disk. Blank chats stay ephemeral until first content. */
  private materialized = false;

  constructor(
    storageRoot: string,
    private readonly workspaceRoot: string | null,
    existingId?: string,
  ) {
    const id = existingId ?? sessionId();
    const directory = resolveSessionDirectory(storageRoot, id);
    if (!directory) {
      throw new Error(`Invalid session id: ${id}`);
    }
    this.directory = directory;
    if (existingId && fs.existsSync(this.directory)) {
      this.materialized = true;
      this.id = path.basename(this.directory);
      const meta = readMeta(this.directory);
      this.startedAt = meta?.startedAt ?? new Date().toISOString();
      this.customTitle = meta?.title ?? 'New chat';
      this.titleLocked = Boolean(meta?.titleLocked);
      this.lastModelLabel = meta?.lastModelLabel;
      this.lastEffort = meta?.lastEffort;
      if (
        typeof meta?.contextUsed === 'number' &&
        typeof meta?.contextSize === 'number' &&
        meta.contextSize > 0
      ) {
        this.usage = {
          used: meta.contextUsed,
          size: meta.contextSize,
          percent:
            typeof meta.contextPercent === 'number'
              ? meta.contextPercent
              : Math.min(100, Math.round((meta.contextUsed / meta.contextSize) * 1000) / 10),
          checkpointed: (meta.contextPercent ?? 0) >= 80,
          source: meta.contextSource,
        };
      }
      this.loadTranscript();
      return;
    }
    this.id = path.basename(this.directory);
    this.startedAt = new Date().toISOString();
    // Defer mkdir / meta until the first real message so blank "New chat" tabs leave no history junk.
  }

  rename(title: string): string | false {
    const next = title.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!next) {
      return false;
    }
    this.customTitle = next;
    this.titleLocked = true;
    this.ensureMaterialized();
    this.persistMeta();
    return next;
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  /** True when the chat has no user turns yet (safe to throw away). */
  isEmpty(): boolean {
    return !this.messages.some((message) => message.role === 'user' && message.text.trim());
  }

  /** Drop an unused blank session from disk (and skip creating one if never written). */
  async discardIfEmpty(): Promise<boolean> {
    if (!this.isEmpty()) {
      return false;
    }
    await this.flush();
    if (this.materialized && fs.existsSync(this.directory)) {
      try {
        fs.rmSync(this.directory, { recursive: true, force: true });
      } catch {
        return false;
      }
    }
    this.materialized = false;
    return true;
  }

  recordLastRoute(modelLabel: string, effort?: string): void {
    this.lastModelLabel = modelLabel.trim() || this.lastModelLabel;
    this.lastEffort = effort?.trim() || this.lastEffort;
    // Don't materialize blank chats just because Auto recorded a route.
    if (this.materialized || !this.isEmpty()) {
      this.ensureMaterialized();
      this.persistMeta();
    }
  }

  static directoryHasUserContent(directory: string): boolean {
    const transcriptPath = path.join(directory, 'transcript.md');
    if (!fs.existsSync(transcriptPath)) {
      return false;
    }
    try {
      const text = fs.readFileSync(transcriptPath, 'utf8');
      return /## User · /.test(text);
    } catch {
      return false;
    }
  }

  /** Remove blank "New chat" folders that were never used. Keeps `keepIds` (e.g. the open tab). */
  static pruneEmpty(storageRoot: string, keepIds: Iterable<string> = []): number {
    const keep = new Set([...keepIds].map((id) => id.trim()).filter(Boolean));
    const root = path.join(storageRoot, 'sessions');
    if (!fs.existsSync(root)) {
      return 0;
    }
    let removed = 0;
    for (const name of fs.readdirSync(root)) {
      if (keep.has(name)) {
        continue;
      }
      const directory = path.join(root, name);
      try {
        if (!fs.statSync(directory).isDirectory()) {
          continue;
        }
        if (SessionJournal.directoryHasUserContent(directory)) {
          continue;
        }
        const meta = readMeta(directory);
        // Keep renamed empties only if the user locked a custom title — still no content, drop them.
        if (meta?.titleLocked && meta.title && meta.title !== 'New chat') {
          // User named it on purpose before chatting; keep the stub.
          continue;
        }
        fs.rmSync(directory, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Best effort cleanup.
      }
    }
    return removed;
  }

  static list(storageRoot: string, options?: { includeEmpty?: boolean }): SavedSession[] {
    const root = path.join(storageRoot, 'sessions');
    if (!fs.existsSync(root)) {
      return [];
    }
    const sessions: SavedSession[] = [];
    for (const name of fs.readdirSync(root)) {
      const directory = path.join(root, name);
      if (!fs.statSync(directory).isDirectory()) {
        continue;
      }
      const hasUser = SessionJournal.directoryHasUserContent(directory);
      if (!options?.includeEmpty && !hasUser) {
        continue;
      }
      const meta = readMeta(directory);
      if (meta) {
        sessions.push(meta);
        continue;
      }
      if (!hasUser) {
        continue;
      }
      const transcriptPath = path.join(directory, 'transcript.md');
      const text = fs.readFileSync(transcriptPath, 'utf8');
      const titleMatch = /## User · [^\n]+\n\n(?:_Mode:[^\n]*_\n\n)?([^\n]+)/.exec(text);
      const stat = fs.statSync(transcriptPath);
      sessions.push({
        id: name,
        title: (titleMatch?.[1] ?? 'Saved chat').replace(/\s+/g, ' ').trim().slice(0, 80),
        startedAt: stat.birthtime.toISOString(),
        updatedAt: stat.mtime.toISOString(),
        workspace: '',
        storagePath: directory,
      });
    }
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  static duplicate(
    storageRoot: string,
    sourceId: string,
    workspaceRoot: string | null,
  ): SavedSession | null {
    const sourceDir = resolveSessionDirectory(storageRoot, sourceId);
    if (!sourceDir || !fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
      return null;
    }
    const newId = sessionId();
    const destDir = resolveSessionDirectory(storageRoot, newId);
    if (!destDir) {
      return null;
    }
    try {
      fs.cpSync(sourceDir, destDir, { recursive: true });
    } catch {
      return null;
    }
    const meta = readMeta(destDir);
    const now = new Date().toISOString();
    const baseTitle = (meta?.title || 'chat').replace(/\s+/g, ' ').trim() || 'chat';
    const title = `Copy of ${baseTitle}`.slice(0, 80);
    const next: SavedSession = {
      id: newId,
      title,
      startedAt: now,
      updatedAt: now,
      workspace: meta?.workspace || workspaceRoot || '',
      storagePath: destDir,
      titleLocked: true,
      lastModelLabel: meta?.lastModelLabel,
      lastEffort: meta?.lastEffort,
    };
    try {
      fs.writeFileSync(path.join(destDir, 'meta.json'), JSON.stringify(next, null, 2), 'utf8');
    } catch {
      try {
        fs.rmSync(destDir, { recursive: true, force: true });
      } catch {
        // Best effort rollback if meta cannot be written.
      }
      return null;
    }
    return next;
  }

  info(): ChatSessionInfo {
    return {
      id: this.id,
      startedAt: this.startedAt,
      storagePath: this.directory,
    };
  }

  contextUsage(): ContextUsage {
    return { ...this.usage };
  }

  setPinned(attachments: ContextAttachment[]): void {
    this.pinned.clear();
    for (const attachment of attachments) {
      if (attachment.pinned) {
        this.pinned.set(attachment.path, attachment);
      }
    }
  }

  logUser(text: string, attachments: ContextAttachment[], mode: AppMode): void {
    const timestamp = new Date().toISOString();
    this.messages.push({ timestamp, role: 'user', text });
    this.setPinned(attachments);
    this.ensureMaterialized();
    this.queueEvent('user_message', `User (${mode})`, text);
    this.persistMeta();
    this.queueWrite(async () => {
      await fs.promises.appendFile(
        path.join(this.directory, 'transcript.md'),
        `\n## User · ${timestamp}\n\n_Mode: ${mode}_\n\n${text}\n${this.attachmentMarkdown(attachments)}\n`,
        'utf8',
      );
    });
  }

  logAssistant(text: string): void {
    if (!text.trim()) {
      return;
    }
    const timestamp = new Date().toISOString();
    this.messages.push({ timestamp, role: 'assistant', text });
    this.ensureMaterialized();
    this.queueEvent('assistant_message', 'Assistant', text);
    this.persistMeta();
    this.queueWrite(async () => {
      await fs.promises.appendFile(
        path.join(this.directory, 'transcript.md'),
        `\n## Auggie · ${timestamp}\n\n${text}\n`,
        'utf8',
      );
    });
  }

  logTool(tool: Omit<JournalTool, 'timestamp'>): void {
    if (this.isEmpty() && !this.materialized) {
      // Ignore tool noise on a blank chat that never received a user turn.
      return;
    }
    const item: JournalTool = { timestamp: new Date().toISOString(), ...tool };
    this.tools.push(item);
    this.ensureMaterialized();
    this.queueEvent(
      'tool',
      `${item.title} [${item.status}]`,
      item.summary ?? '',
      item.filePath,
    );
    this.queueWrite(async () => {
      await fs.promises.appendFile(
        path.join(this.directory, 'transcript.md'),
        `\n> **Tool · ${item.status}:** ${item.title}${item.filePath ? ` — \`${item.filePath}\`` : ''}\n`,
        'utf8',
      );
    });
  }

  updateUsage(
    used: number,
    size: number,
    source: ContextUsage['source'] = 'acp',
  ): ContextUsage {
    const safeUsed = Math.max(0, Math.round(used));
    const safeSize = Math.max(0, Math.round(size));
    const percent = safeSize > 0 ? Math.min(100, Math.round((safeUsed / safeSize) * 1000) / 10) : 0;
    this.usage = {
      used: safeUsed,
      size: safeSize,
      percent,
      checkpointed: this.usage.checkpointed || percent >= 80,
      source,
    };
    if (this.materialized || !this.isEmpty()) {
      this.ensureMaterialized();
      this.persistMeta();
      this.queueEvent('context_usage', `${percent}% context used`, `${safeUsed}/${safeSize}`);
      if (percent >= 80) {
        this.queueWrite(() => this.writeContinuity());
      }
    }
    return this.contextUsage();
  }

  /** Rough token estimate from the local transcript when ACP/Cosmos omit usage. */
  estimateUsage(contextWindow: number, source: ContextUsage['source'] = 'estimated'): ContextUsage {
    const windowSize = Math.max(8_000, Math.round(contextWindow) || 200_000);
    const chars = this.messages.reduce((sum, message) => sum + message.text.length, 0);
    const toolChars = this.tools.reduce(
      (sum, tool) => sum + (tool.summary?.length ?? 0) + (tool.title?.length ?? 0),
      0,
    );
    // ~4 chars/token is a coarse but useful meter until ACP emits real usage_update.
    const used = Math.min(windowSize, Math.max(0, Math.round((chars + toolChars) / 4)));
    return this.updateUsage(used, windowSize, source);
  }

  hasCheckpoint(): boolean {
    return this.usage.checkpointed;
  }

  checkpointPath(): string {
    return path.join(this.directory, 'continuity.md');
  }

  async readTranscript(): Promise<string> {
    await this.writeQueue;
    try {
      return fs.readFileSync(path.join(this.directory, 'transcript.md'), 'utf8');
    } catch {
      return '';
    }
  }

  continuityNote(): string {
    if (!this.hasCheckpoint()) {
      return '';
    }
    return [
      '[Session Continuity]',
      `The context window is ${this.usage.percent}% full.`,
      `A durable continuity checkpoint is at: ${this.checkpointPath()}`,
      'Read that file before continuing if any earlier decisions, files, or requirements are unclear.',
    ].join('\n');
  }

  replay(): Array<{ role: 'user' | 'assistant'; text: string }> {
    return this.messages
      .filter((message) => message.text.trim())
      .map((message) => ({ role: message.role, text: message.text }));
  }

  private ensureMaterialized(): void {
    if (this.materialized) {
      return;
    }
    fs.mkdirSync(this.directory, { recursive: true });
    fs.writeFileSync(
      path.join(this.directory, 'events.csv'),
      'timestamp,type,title,detail,path\n',
      'utf8',
    );
    this.materialized = true;
    this.queueEvent('session_start', 'Session started', this.workspaceRoot ?? 'No workspace');
  }

  private persistMeta(): void {
    if (!this.materialized) {
      return;
    }
    const firstUser = this.messages.find((message) => message.role === 'user' && message.text.trim());
    const derived = firstUser
      ? firstUser.text.replace(/\s+/g, ' ').trim().slice(0, 80)
      : this.customTitle || 'New chat';
    const title = this.titleLocked ? this.customTitle : derived;
    if (!this.titleLocked) {
      this.customTitle = title;
    }
    const meta: SavedSession = {
      id: this.id,
      title,
      startedAt: this.startedAt,
      updatedAt: new Date().toISOString(),
      workspace: this.workspaceRoot ?? '',
      storagePath: this.directory,
      titleLocked: this.titleLocked || undefined,
      lastModelLabel: this.lastModelLabel,
      lastEffort: this.lastEffort,
      contextUsed: this.usage.used || undefined,
      contextSize: this.usage.size || undefined,
      contextPercent: this.usage.percent || undefined,
      contextSource: this.usage.source,
    };
    try {
      fs.writeFileSync(path.join(this.directory, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
    } catch {
      // The transcript write is the durable copy. A meta failure still leaves the session on disk.
    }
  }

  private loadTranscript(): void {
    let text = '';
    try {
      text = fs.readFileSync(path.join(this.directory, 'transcript.md'), 'utf8');
    } catch {
      return;
    }
    const chunks = text.split(/\n(?=## (?:User|Auggie) · )/);
    for (const chunk of chunks) {
      const match = /^## (User|Auggie) · ([^\n]+)\n\n([\s\S]*)$/.exec(chunk.trim());
      if (!match) {
        continue;
      }
      let body = match[3].trim();
      if (match[1] === 'User') {
        body = body.replace(/^_Mode:[^\n]*_\n\n/, '');
      }
      if (!body.trim()) {
        continue;
      }
      this.messages.push({
        timestamp: match[2],
        role: match[1] === 'User' ? 'user' : 'assistant',
        text: body.trim(),
      });
    }
  }

  private attachmentMarkdown(attachments: ContextAttachment[]): string {
    if (!attachments.length) {
      return '';
    }
    return `\n### Context\n${attachments
      .map((a) => `- ${a.pinned ? '📌 ' : ''}${a.type}: \`${a.path}\``)
      .join('\n')}\n`;
  }

  private async writeContinuity(): Promise<void> {
    const recentMessages = this.messages.slice(-20);
    const recentTools = this.tools.slice(-30);
    const content = [
      '# Auggie Session Continuity',
      '',
      `- Session: \`${this.id}\``,
      `- Started: ${this.startedAt}`,
      `- Workspace: \`${this.workspaceRoot ?? 'none'}\``,
      `- Context: ${this.usage.used.toLocaleString()} / ${this.usage.size.toLocaleString()} tokens (${this.usage.percent}%)`,
      `- Updated: ${new Date().toISOString()}`,
      '',
      '## Pinned context',
      ...(this.pinned.size
        ? Array.from(this.pinned.values()).map((a) => `- \`${a.path}\` (${a.type})`)
        : ['- None']),
      '',
      '## Recent decisions and conversation',
      ...recentMessages.map(
        (message) =>
          `### ${message.role === 'user' ? 'User' : 'Auggie'} · ${message.timestamp}\n\n${message.text.slice(0, 8000)}`,
      ),
      '',
      '## Recent tool activity',
      ...(recentTools.length
        ? recentTools.map(
            (tool) =>
              `- ${tool.timestamp} — **${tool.status}** ${tool.title}${tool.filePath ? ` — \`${tool.filePath}\`` : ''}${tool.summary ? ` — ${tool.summary.slice(0, 500)}` : ''}`,
          )
        : ['- None']),
      '',
      '## Recovery instruction',
      'Re-read the pinned files and verify current repository state before relying on old assumptions.',
      '',
    ].join('\n');
    await fs.promises.writeFile(this.checkpointPath(), content, 'utf8');
  }

  private queueEvent(type: string, title: string, detail = '', filePath = ''): void {
    const timestamp = new Date().toISOString();
    const json = { timestamp, type, title, detail, path: filePath };
    this.queueWrite(async () => {
      await Promise.all([
        fs.promises.appendFile(
          path.join(this.directory, 'events.csv'),
          [timestamp, type, title, detail, filePath].map(csvCell).join(',') + '\n',
          'utf8',
        ),
        fs.promises.appendFile(
          path.join(this.directory, 'key-log.jsonl'),
          `${JSON.stringify(json)}\n`,
          'utf8',
        ),
      ]);
    });
  }

  private queueWrite(operation: () => Promise<void>): void {
    this.writeQueue = this.writeQueue.then(operation).catch(() => undefined);
  }
}
