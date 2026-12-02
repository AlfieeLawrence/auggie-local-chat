import * as fs from 'fs';
import * as path from 'path';

export interface SessionHandoff {
  fromWorkspace: string | null;
  toWorkspace: string;
  sessionDir: string;
  note: string;
  /** Optional Auto state.md rationale carried across folder / Cosmos moves. */
  autoState?: string;
  createdAt: string;
}

export function handoffPath(storageRoot: string): string {
  return path.join(storageRoot, 'session-handoff.json');
}

export function writeSessionHandoff(storageRoot: string, handoff: SessionHandoff): void {
  fs.mkdirSync(storageRoot, { recursive: true });
  const note = handoff.autoState?.trim()
    ? `${handoff.note}\n\n[Auto state.md]\n${handoff.autoState.trim()}`.trim()
    : handoff.note;
  fs.writeFileSync(
    handoffPath(storageRoot),
    JSON.stringify({ ...handoff, note }, null, 2),
    'utf8',
  );
}

export function takeSessionHandoff(storageRoot: string, currentWorkspace: string): SessionHandoff | null {
  const file = handoffPath(storageRoot);
  if (!fs.existsSync(file)) {
    return null;
  }
  try {
    const handoff = JSON.parse(fs.readFileSync(file, 'utf8')) as SessionHandoff;
    const same =
      path.resolve(handoff.toWorkspace).toLowerCase() === path.resolve(currentWorkspace).toLowerCase();
    if (!same) {
      return null;
    }
    fs.unlinkSync(file);
    return handoff;
  } catch {
    return null;
  }
}
