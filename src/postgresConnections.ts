import * as vscode from 'vscode';

export interface IdeConnectionProfile {
  id: string;
  label: string;
  source: string;
  host: string;
  port: string;
  database: string;
  username: string;
  /** True when the IDE profile already lists a username (password still may be missing). */
  hasUsername: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

function fromPgsqlConnections(): IdeConnectionProfile[] {
  const cfg = vscode.workspace.getConfiguration('pgsql');
  const connections = cfg.get<unknown>('connections', []);
  if (!Array.isArray(connections)) {
    return [];
  }
  const out: IdeConnectionProfile[] = [];
  for (const item of connections) {
    const row = asRecord(item);
    if (!row) {
      continue;
    }
    const host = str(row.hostaddr) || str(row.host) || str(row.server);
    const port = str(row.port) || '5432';
    const database = str(row.database) || str(row.dbname);
    const username = str(row.user) || str(row.username);
    const label =
      str(row.profileName) ||
      str(row.name) ||
      [host, database].filter(Boolean).join('/') ||
      'PostgreSQL';
    if (!host && !database && !username) {
      continue;
    }
    out.push({
      id: str(row.id) || `pgsql:${label}:${host}:${port}:${database}`,
      label,
      source: 'pgsql',
      host,
      port,
      database,
      username,
      hasUsername: Boolean(username),
    });
  }
  return out;
}

/**
 * Best-effort scrape of IDE Postgres connection profiles that live in settings.
 * Passwords are never read — only host/port/database/username hints.
 */
export function listIdePostgresConnections(): IdeConnectionProfile[] {
  const seen = new Set<string>();
  const out: IdeConnectionProfile[] = [];
  for (const profile of fromPgsqlConnections()) {
    const key = `${profile.host}|${profile.port}|${profile.database}|${profile.username}|${profile.label}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(profile);
  }
  return out;
}

export function connectionSecretKey(profile: IdeConnectionProfile): string {
  const slug = (profile.label || profile.host || 'postgres')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return `postgres/${slug || 'connection'}`;
}
