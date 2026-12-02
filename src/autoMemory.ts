import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { AppMode, AutoMode, ThinkingEffort } from './types';

export type AutoMemoryEventType =
  | 'route'
  | 'effort_up'
  | 'model_up'
  | 'subtask_route'
  | 'manual_retry';

export type AutoMemoryStatus = 'pass' | 'fail' | 'cancelled' | 'denied';

export interface AutoMemoryEvent {
  timestamp?: string;
  sessionId: string;
  turnId: string;
  eventType: AutoMemoryEventType;
  appMode: AppMode | string;
  autoMode: AutoMode | string;
  fromModel: string;
  toModel: string;
  effort: ThinkingEffort | string;
  reason: string;
  creditDelta: number | null;
  status: AutoMemoryStatus;
}

const CSV_HEADER =
  'timestamp,session_id,turn_id,event_type,app_mode,auto_mode,from_model,to_model,effort,reason,credit_delta,status';

/** Rolling window for state.md continuity blocks. */
export const STATE_MD_MAX_ENTRIES = 18;
export const STATE_MD_MAX_CHARS = 4_000;

function trimStateMarkdown(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return '';
  }
  const blocks = normalized
    .split(/\n(?=## )/)
    .map((block) => block.trim())
    .filter(Boolean);
  let kept = blocks.slice(-STATE_MD_MAX_ENTRIES);
  let joined = kept.join('\n\n');
  while (joined.length > STATE_MD_MAX_CHARS && kept.length > 1) {
    kept = kept.slice(1);
    joined = kept.join('\n\n');
  }
  if (joined.length > STATE_MD_MAX_CHARS) {
    joined = joined.slice(-STATE_MD_MAX_CHARS);
  }
  return `${joined.trim()}\n`;
}

function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function workspaceHash(key: string): string {
  return crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
}

export class AutoMemory {
  private queue: Promise<void> = Promise.resolve();
  private readonly root: string;
  private readonly enabled: boolean;

  constructor(
    globalStorageRoot: string,
    workspaceKey: string | null | undefined,
    options?: { enabled?: boolean },
  ) {
    this.enabled = options?.enabled !== false;
    const hash = workspaceHash(workspaceKey?.trim() || 'no-workspace');
    this.root = path.join(globalStorageRoot, 'auto-memory', hash);
    if (this.enabled) {
      fs.mkdirSync(this.root, { recursive: true });
    }
  }

  get directory(): string {
    return this.root;
  }

  get eventsPath(): string {
    return path.join(this.root, 'events.csv');
  }

  get statePath(): string {
    return path.join(this.root, 'state.md');
  }

  private enqueue(task: () => void): Promise<void> {
    this.queue = this.queue.then(task).catch(() => {
      // Memory writes must not break chat.
    });
    return this.queue;
  }

  appendEvent(event: AutoMemoryEvent): Promise<void> {
    if (!this.enabled) {
      return Promise.resolve();
    }
    return this.enqueue(() => {
      const row = [
        event.timestamp ?? new Date().toISOString(),
        event.sessionId,
        event.turnId,
        event.eventType,
        event.appMode,
        event.autoMode,
        event.fromModel,
        event.toModel,
        event.effort,
        event.reason,
        event.creditDelta == null ? '' : String(event.creditDelta),
        event.status,
      ]
        .map((cell) => csvEscape(String(cell)))
        .join(',');
      if (!fs.existsSync(this.eventsPath)) {
        fs.writeFileSync(this.eventsPath, `${CSV_HEADER}\n${row}\n`, 'utf8');
        return;
      }
      fs.appendFileSync(this.eventsPath, `${row}\n`, 'utf8');
      try {
        const stat = fs.statSync(this.eventsPath);
        // Cap audit growth for long-lived workspaces (~512KB / ~2000 rows).
        if (stat.size > 512 * 1024) {
          const text = fs.readFileSync(this.eventsPath, 'utf8');
          const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
          if (lines.length > 2001) {
            const kept = [CSV_HEADER, ...lines.slice(-2000).filter((line) => line !== CSV_HEADER)];
            fs.writeFileSync(this.eventsPath, `${kept.join('\n')}\n`, 'utf8');
          }
        }
      } catch {
        // Rotation is best effort.
      }
    });
  }

  readState(): string {
    try {
      if (!fs.existsSync(this.statePath)) {
        return '';
      }
      return fs.readFileSync(this.statePath, 'utf8');
    } catch {
      return '';
    }
  }

  /**
   * Append a compact rationale block (max 5 bullets) for a completed editing turn.
   */
  updateState(input: {
    turnId: string;
    filesTouched: string[];
    whatChanged: string;
    why: string;
    openEdgeCases?: string;
  }): Promise<void> {
    if (!this.enabled) {
      return Promise.resolve();
    }
    return this.enqueue(() => {
      const bullets = [
        `Files touched: ${input.filesTouched.slice(0, 8).join(', ') || '(none)'}`,
        `What changed: ${input.whatChanged.slice(0, 240) || '(n/a)'}`,
        `Why: ${input.why.slice(0, 240) || '(n/a)'}`,
        input.openEdgeCases ? `Open edge cases: ${input.openEdgeCases.slice(0, 240)}` : '',
        `Turn: ${input.turnId}`,
      ]
        .filter(Boolean)
        .slice(0, 5)
        .map((line) => `- ${line}`);

      const block = [`## ${new Date().toISOString()}`, ...bullets, ''].join('\n');
      const previous = this.readState();
      const combined = `${previous}${previous && !previous.endsWith('\n') ? '\n' : ''}${block}`;
      fs.writeFileSync(this.statePath, trimStateMarkdown(combined), 'utf8');
    });
  }

  /** Compact snippet for prompt injection / session handoff. */
  stateSnippet(maxChars = 2_500): string {
    const text = this.readState().trim();
    if (!text) {
      return '';
    }
    return text.length > maxChars ? text.slice(-maxChars) : text;
  }
}
