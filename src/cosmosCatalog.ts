import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runAuggie } from './cliRunner';
import { extractVisibleUserText, sanitizeCosmosDisplayName } from './gitIdentity';
import type {
  CosmosAgent,
  CosmosEnvironment,
  CosmosExpert,
  CosmosIntegration,
  CosmosProject,
  CosmosVfsEntry,
} from './types';

export type { CosmosVfsEntry };

function parseJson(text: string): unknown {
  const source = text.trim();
  if (!source) {
    return null;
  }
  try {
    return JSON.parse(source);
  } catch {
    const start = source.indexOf('[');
    const objectStart = source.indexOf('{');
    const useArray = start >= 0 && (objectStart < 0 || start < objectStart);
    const from = useArray ? start : objectStart;
    const end = useArray ? source.lastIndexOf(']') : source.lastIndexOf('}');
    if (from < 0 || end <= from) {
      return null;
    }
    try {
      return JSON.parse(source.slice(from, end + 1));
    } catch {
      return null;
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

export function isPersonalVisibility(visibility: string): boolean {
  return /user|personal|private/i.test(visibility);
}

export async function listCosmosExperts(auggiePath: string): Promise<CosmosExpert[]> {
  const result = await runAuggie(['cloud', 'expert', 'list', '--compact'], {
    auggiePath,
    timeoutMs: 30000,
  });
  const parsed = parseJson(result.stdout);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed
    .map((item) => {
      const row = asRecord(item);
      if (!row) {
        return null;
      }
      const id = String(row.id ?? '').trim();
      if (!id) {
        return null;
      }
      return {
        id,
        name: String(row.name ?? id),
        visibility: String(row.visibility ?? ''),
        description: String(row.description ?? ''),
      };
    })
    .filter((item): item is CosmosExpert => item !== null);
}

export async function getDefaultCosmosEnvironment(auggiePath: string): Promise<CosmosEnvironment | null> {
  const result = await runAuggie(['cloud', 'environment', 'get-default'], {
    auggiePath,
    timeoutMs: 20000,
  });
  const text = `${result.stdout}\n${result.stderr}`;
  if (/no default/i.test(text)) {
    return null;
  }
  const id = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0] ?? '';
  if (!id) {
    return null;
  }
  const kind = /kind=(\S+)/i.exec(text)?.[1] ?? 'base';
  const named = /(?:^|\s)name[=:]\s*([^\n]+)/i.exec(text)?.[1]?.trim();
  return { id, name: named || 'Default environment', kind, visibility: '' };
}

function parseEnvironmentRows(text: string): CosmosEnvironment[] {
  const parsed = parseJson(text);
  const rows = Array.isArray(parsed)
    ? parsed
    : (asRecord(parsed)?.environments as unknown[] | undefined) ??
      (asRecord(parsed)?.items as unknown[] | undefined) ??
      [];
  if (Array.isArray(rows) && rows.length) {
    return rows
      .map((item) => {
        const row = asRecord(item);
        if (!row) {
          return null;
        }
        const id = String(row.id ?? row.environmentId ?? row.name ?? '').trim();
        if (!id) {
          return null;
        }
        return {
          id,
          name: String(row.displayName ?? row.name ?? id),
          kind: String(row.kind ?? row.baseImage ?? 'environment'),
          visibility: String(row.visibility ?? row.scope ?? ''),
        };
      })
      .filter((item): item is CosmosEnvironment => item !== null);
  }

  const environments: CosmosEnvironment[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^no environments/i.test(trimmed)) {
      continue;
    }
    const match =
      /^(\S+):\s+(.+?)\s+kind=(\S+)\b(.*)$/.exec(trimmed) ||
      /^([0-9a-f-]{36})\s+(.+?)(?:\s+kind=(\S+))?(.*)$/i.exec(trimmed) ||
      /^(\S+)\s{2,}(.+)$/.exec(trimmed);
    if (!match) {
      continue;
    }
    const visibility = /visibility=(\S+)/.exec(match[4] ?? '')?.[1] ?? '';
    environments.push({
      id: match[1],
      name: match[2].trim(),
      kind: match[3] || 'environment',
      visibility,
    });
  }
  return environments;
}

export async function listCosmosEnvironments(options: {
  auggiePath: string;
  personalOnly: boolean;
}): Promise<CosmosEnvironment[]> {
  const attempts: string[][] = [];
  if (options.personalOnly) {
    attempts.push(['cloud', 'environment', 'list', '--scope', 'personal']);
    attempts.push(['cloud', 'environment', 'list', '--owned-only']);
  }
  attempts.push(['cloud', 'environment', 'list']);
  attempts.push(['cloud', 'environment', 'list', '--include-deleted']);

  const seen = new Set<string>();
  const environments: CosmosEnvironment[] = [];
  for (const args of attempts) {
    const result = await runAuggie(args, {
      auggiePath: options.auggiePath,
      timeoutMs: 30000,
    });
    for (const env of parseEnvironmentRows(`${result.stdout}\n${result.stderr}`)) {
      if (seen.has(env.id)) {
        continue;
      }
      seen.add(env.id);
      environments.push(env);
    }
    if (environments.length) {
      break;
    }
  }

  if (!environments.length) {
    const fallback = await getDefaultCosmosEnvironment(options.auggiePath);
    if (fallback) {
      environments.push(fallback);
    }
  }
  return environments;
}

export async function listCosmosProjects(auggiePath: string): Promise<CosmosProject[]> {
  const result = await runAuggie(['cloud', 'project', 'list', '--json'], {
    auggiePath,
    timeoutMs: 30000,
  });
  const parsed = parseJson(result.stdout);
  const rows = Array.isArray(parsed)
    ? parsed
    : (asRecord(parsed)?.projects as unknown[] | undefined) ?? [];
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows
    .map((item) => {
      const row = asRecord(item);
      if (!row) {
        return null;
      }
      const id = String(row.projectId ?? row.id ?? '').trim();
      if (!id) {
        return null;
      }
      return { id, name: String(row.name ?? id) };
    })
    .filter((item): item is CosmosProject => item !== null);
}

function cosmosDisplayName(name: string): string | null {
  const trimmed = name.trim().replace(/\s+/g, ' ');
  if (!trimmed || trimmed.length > 60 || /[\r\n"]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function cosmosSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'environment';
}

export async function createCosmosProject(options: {
  auggiePath: string;
  name: string;
}): Promise<{ id: string; name: string; detail: string; success: boolean }> {
  const name = cosmosDisplayName(options.name);
  if (!name) {
    return { id: '', name: '', detail: 'Use a short name without quotes or line breaks.', success: false };
  }
  const result = await runAuggie(['cloud', 'project', 'create', name, '--json'], {
    auggiePath: options.auggiePath,
    timeoutMs: 30000,
  });
  const parsed = asRecord(parseJson(result.stdout));
  const nested = asRecord(parsed?.project);
  const id = String(parsed?.projectId ?? nested?.projectId ?? parsed?.id ?? '').trim();
  const detail = `${result.stdout}\n${result.stderr}`.replace(/\s+/g, ' ').trim().slice(0, 400);
  if (result.code !== 0) {
    return { id: '', name, detail: detail || `Could not create ${name}.`, success: false };
  }
  return { id, name, detail: detail || `Created file location ${name}.`, success: true };
}

export async function createCosmosEnvironment(options: {
  auggiePath: string;
  name: string;
}): Promise<{ name: string; detail: string; success: boolean }> {
  const displayName = cosmosDisplayName(options.name);
  if (!displayName) {
    return { name: '', detail: 'Use a short name without quotes or line breaks.', success: false };
  }
  const slug = cosmosSlug(displayName);
  const yaml = [
    'apiVersion: poseidon.augmentcode.com/v1alpha1',
    'kind: EnvironmentBundle',
    'metadata:',
    `  name: ${slug}`,
    '  tags: {}',
    'spec:',
    '  environment:',
    `    displayName: ${JSON.stringify(displayName)}`,
    '    visibility: user',
    '    baseImage: dist.augmentcode.com/cosmos/cosmos-default:latest',
    '    refreshEnabled: false',
    '    repos: []',
    '    environmentVariables: []',
    '',
  ].join('\n');
  const file = path.join(os.tmpdir(), `auggie-env-${slug}-${Date.now()}.yaml`);
  fs.writeFileSync(file, yaml, 'utf8');
  try {
    const result = await runAuggie(['cloud', 'environment', 'apply', '-f', file], {
      auggiePath: options.auggiePath,
      timeoutMs: 180000,
    });
    const detail = `${result.stdout}\n${result.stderr}`.replace(/\s+/g, ' ').trim().slice(0, 500);
    if (result.code !== 0) {
      return { name: displayName, detail: detail || `Could not create ${displayName}.`, success: false };
    }
    return { name: displayName, detail: detail || `Created environment ${displayName}.`, success: true };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

export async function listCosmosIntegrations(auggiePath: string): Promise<CosmosIntegration[]> {
  const result = await runAuggie(['cloud', 'integration', 'list'], {
    auggiePath,
    timeoutMs: 30000,
  });
  const integrations: CosmosIntegration[] = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^(\S+):\s+(.+)$/.exec(line.trim());
    if (!match) {
      continue;
    }
    integrations.push({ id: match[1], status: match[2] });
  }
  return integrations;
}

export async function connectCosmosIntegration(options: {
  auggiePath: string;
  integrationId: string;
}): Promise<{ url: string; detail: string }> {
  const result = await runAuggie(['cloud', 'integration', 'connect', options.integrationId], {
    auggiePath: options.auggiePath,
    timeoutMs: 25000,
  });
  const detail = `${result.stdout}\n${result.stderr}`.replace(/\s+/g, ' ').trim().slice(0, 500);
  const url = detail.match(/https?:\/\/[^\s)]+/)?.[0] ?? '';
  return { url, detail: detail || `Started connect for ${options.integrationId}.` };
}

export async function uploadCosmosFile(options: {
  auggiePath: string;
  localPath: string;
  remotePath: string;
}): Promise<void> {
  // CLI rejects absolute VFS paths ("VFS path must be relative").
  const vfsPath = options.remotePath.replace(/^\/+/, '').replace(/\\/g, '/').trim();
  if (!vfsPath || vfsPath.includes('..')) {
    throw new Error('VFS path must be a relative path without parent segments.');
  }
  const result = await runAuggie(
    [
      'cloud',
      'vfs',
      'put',
      options.localPath,
      vfsPath,
      '--filesystem-id',
      'user',
      '--overwrite',
    ],
    { auggiePath: options.auggiePath, timeoutMs: 60000 },
  );
  if (result.code !== 0) {
    const detail = `${result.stdout}\n${result.stderr}`.replace(/\s+/g, ' ').trim();
    throw new Error(detail || `Could not upload ${options.localPath}.`);
  }
}

export async function attachAgentToProject(options: {
  auggiePath: string;
  projectId: string;
  agentId: string;
}): Promise<boolean> {
  const result = await runAuggie(
    ['cloud', 'project', 'add-agent', options.projectId, options.agentId],
    { auggiePath: options.auggiePath, timeoutMs: 30000 },
  );
  return result.code === 0;
}

function isTruthyFlag(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return value !== 0;
  }
  if (typeof value === 'string') {
    return /^(1|true|yes|archived|pinned)$/i.test(value.trim());
  }
  return false;
}

function extractSessionIds(text: string): string[] {
  const matches = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [];
  return [...new Set(matches.map((id) => id.toLowerCase()))];
}

function isCosmosAgentId(agentId: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(agentId.trim());
}

async function runCosmosSessionCommand(options: {
  auggiePath: string;
  args: string[];
  okDetail: string;
  failDetail: string;
}): Promise<{ ok: boolean; detail: string }> {
  const result = await runAuggie(options.args, {
    auggiePath: options.auggiePath,
    timeoutMs: 60000,
  });
  const detail = `${result.stdout}\n${result.stderr}`.replace(/\s+/g, ' ').trim().slice(0, 500);
  if (result.code === 0) {
    return { ok: true, detail: detail || options.okDetail };
  }
  return { ok: false, detail: detail || options.failDetail };
}

export async function listPinnedCosmosSessionIds(auggiePath: string): Promise<string[]> {
  const result = await runAuggie(['cloud', 'session', 'list-pinned'], {
    auggiePath,
    timeoutMs: 30000,
  });
  if (/no pinned/i.test(`${result.stdout}\n${result.stderr}`)) {
    return [];
  }
  return extractSessionIds(`${result.stdout}\n${result.stderr}`);
}

export async function listCosmosAgents(auggiePath: string): Promise<CosmosAgent[]> {
  // The CLI supports up to 500 sessions. A 20-item cap made Cosmos history
  // look like a local-only list for accounts with longer histories.
  const [result, pinnedIds] = await Promise.all([
    runAuggie(
      ['cloud', 'session', 'list', '--json', '--limit', '500', '--include-archived'],
      { auggiePath, timeoutMs: 60000 },
    ),
    listPinnedCosmosSessionIds(auggiePath).catch(() => [] as string[]),
  ]);
  const pinned = new Set(pinnedIds.map((id) => id.toLowerCase()));
  const parsed = parseJson(result.stdout);
  const rows = Array.isArray(parsed)
    ? parsed
    : (asRecord(parsed)?.agents as unknown[] | undefined)
      ?? (asRecord(parsed)?.sessions as unknown[] | undefined)
      ?? (asRecord(parsed)?.items as unknown[] | undefined)
      ?? [];
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows
    .map((item) => {
      const row = asRecord(item);
      if (!row) {
        return null;
      }
      const id = String(row.agentId ?? row.id ?? '').trim();
      if (!id) {
        return null;
      }
      const project = asRecord(row.project);
      const workspace = asRecord(row.workspace);
      const metadata = asRecord(row.metadata);
      const fileLocation = asRecord(row.fileLocation ?? row.file_location);
      const location = [
        row.fileLocation,
        row.file_location,
        row.fileLocationPath,
        row.file_location_path,
        row.workspacePath,
        row.workspace_path,
        row.workspaceRoot,
        row.workspace_root,
        row.workingDirectory,
        row.working_directory,
        row.cwd,
        row.workdir,
        row.repositoryPath,
        row.repository_path,
        row.repoPath,
        row.repo_path,
        row.folderPath,
        row.folder_path,
        row.location,
        row.projectName,
        row.project_name,
        row.project,
        project?.name,
        workspace?.path,
        workspace?.name,
        fileLocation?.path,
        fileLocation?.name,
        metadata?.workspacePath,
        metadata?.cwd,
      ].find((value) => typeof value === 'string' && value.trim());
      const status = String(row.status ?? row.state ?? '').toLowerCase();
      if (
        status === 'deleted' ||
        status === 'tombstone' ||
        status === 'tombstoned' ||
        isTruthyFlag(row.deleted) ||
        Boolean(row.deletedAt || row.deleted_at)
      ) {
        return null;
      }
      const archived =
        isTruthyFlag(row.archived) ||
        isTruthyFlag(row.isArchived) ||
        isTruthyFlag(row.is_archived) ||
        Boolean(row.archivedAt || row.archived_at) ||
        status === 'archived';
      const listedPinned =
        isTruthyFlag(row.pinned) ||
        isTruthyFlag(row.isPinned) ||
        isTruthyFlag(row.is_pinned) ||
        pinned.has(id.toLowerCase());
      const rawName = String(row.agentName ?? row.name ?? id);
      return {
        id,
        name: sanitizeCosmosDisplayName(rawName, id),
        updatedAt: String(row.updatedAt ?? row.lastUpdatedAt ?? row.createdAt ?? ''),
        projectId: String(row.projectId ?? row.project_id ?? project?.id ?? '').trim(),
        location: typeof location === 'string' ? location.trim() : '',
        archived: archived || undefined,
        pinned: listedPinned || undefined,
      };
    })
    .filter((item): item is CosmosAgent => item !== null)
    .sort((left, right) => {
      if (Boolean(left.pinned) !== Boolean(right.pinned)) {
        return left.pinned ? -1 : 1;
      }
      if (Boolean(left.archived) !== Boolean(right.archived)) {
        return left.archived ? 1 : -1;
      }
      return String(right.updatedAt).localeCompare(String(left.updatedAt));
    });
}

export async function deleteCosmosSession(options: {
  auggiePath: string;
  agentId: string;
}): Promise<{ ok: boolean; detail: string }> {
  const agentId = options.agentId.trim();
  if (!isCosmosAgentId(agentId)) {
    return { ok: false, detail: 'Invalid Cosmos chat id.' };
  }
  return runCosmosSessionCommand({
    auggiePath: options.auggiePath,
    args: ['cloud', 'session', 'delete', '--force', agentId],
    okDetail: `Deleted Cosmos chat ${agentId}.`,
    failDetail: `Could not delete Cosmos chat ${agentId}.`,
  });
}

export async function renameCosmosSession(options: {
  auggiePath: string;
  agentId: string;
  name: string;
}): Promise<{ ok: boolean; detail: string }> {
  const agentId = options.agentId.trim();
  const name = options.name.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!isCosmosAgentId(agentId)) {
    return { ok: false, detail: 'Invalid Cosmos chat id.' };
  }
  if (!name) {
    return { ok: false, detail: 'Enter a non-empty Cosmos chat name.' };
  }
  return runCosmosSessionCommand({
    auggiePath: options.auggiePath,
    args: ['cloud', 'session', 'rename', agentId, name],
    okDetail: `Renamed Cosmos chat to “${name}”.`,
    failDetail: `Could not rename Cosmos chat ${agentId}.`,
  });
}

export async function archiveCosmosSession(options: {
  auggiePath: string;
  agentId: string;
}): Promise<{ ok: boolean; detail: string }> {
  const agentId = options.agentId.trim();
  if (!isCosmosAgentId(agentId)) {
    return { ok: false, detail: 'Invalid Cosmos chat id.' };
  }
  return runCosmosSessionCommand({
    auggiePath: options.auggiePath,
    args: ['cloud', 'session', 'archive', agentId],
    okDetail: `Archived Cosmos chat ${agentId}.`,
    failDetail: `Could not archive Cosmos chat ${agentId}.`,
  });
}

export async function unarchiveCosmosSession(options: {
  auggiePath: string;
  agentId: string;
}): Promise<{ ok: boolean; detail: string }> {
  const agentId = options.agentId.trim();
  if (!isCosmosAgentId(agentId)) {
    return { ok: false, detail: 'Invalid Cosmos chat id.' };
  }
  return runCosmosSessionCommand({
    auggiePath: options.auggiePath,
    args: ['cloud', 'session', 'unarchive', agentId],
    okDetail: `Unarchived Cosmos chat ${agentId}.`,
    failDetail: `Could not unarchive Cosmos chat ${agentId}.`,
  });
}

export async function pinCosmosSession(options: {
  auggiePath: string;
  agentId: string;
}): Promise<{ ok: boolean; detail: string }> {
  const agentId = options.agentId.trim();
  if (!isCosmosAgentId(agentId)) {
    return { ok: false, detail: 'Invalid Cosmos chat id.' };
  }
  return runCosmosSessionCommand({
    auggiePath: options.auggiePath,
    args: ['cloud', 'session', 'pin', agentId],
    okDetail: `Pinned Cosmos chat ${agentId}.`,
    failDetail: `Could not pin Cosmos chat ${agentId}.`,
  });
}

export async function unpinCosmosSession(options: {
  auggiePath: string;
  agentId: string;
}): Promise<{ ok: boolean; detail: string }> {
  const agentId = options.agentId.trim();
  if (!isCosmosAgentId(agentId)) {
    return { ok: false, detail: 'Invalid Cosmos chat id.' };
  }
  return runCosmosSessionCommand({
    auggiePath: options.auggiePath,
    args: ['cloud', 'session', 'unpin', agentId],
    okDetail: `Unpinned Cosmos chat ${agentId}.`,
    failDetail: `Could not unpin Cosmos chat ${agentId}.`,
  });
}

export async function createCosmosSession(options: {
  auggiePath: string;
  cwd?: string;
  expertId: string;
  name: string;
  message: string;
  environmentKind?: string;
  environmentId?: string;
  /** Cosmos Space / file-location id (`--space-id`). */
  spaceId?: string;
}): Promise<{ agentId: string; detail: string }> {
  const args = [
    'cloud',
    'session',
    'create',
    '--expert',
    options.expertId,
    '--name',
    options.name,
  ];
  if (options.message?.trim()) {
    args.push('--message', options.message.trim());
  }
  if (options.spaceId?.trim()) {
    args.push('--space-id', options.spaceId.trim());
  }
  const kind = options.environmentKind ?? '';
  const environmentType = kind === 'daemon' ? 'daemon' : kind === 'daemon_pool' ? 'pool' : '';
  if (environmentType && options.environmentId) {
    args.push('--environment-type', environmentType, '--environment-id', options.environmentId);
  }
  const result = await runAuggie(args, {
    auggiePath: options.auggiePath,
    cwd: options.cwd,
    timeoutMs: 120000,
  });
  const blob = `${result.stdout}\n${result.stderr}`;
  if (/\[timeout\]/i.test(blob)) {
    return {
      agentId: '',
      detail: 'Creating a Cosmos session timed out. Check your network and try again.',
    };
  }
  const parsed = asRecord(parseJson(result.stdout));
  const agentId =
    String(parsed?.agentId ?? parsed?.id ?? parsed?.sessionId ?? '').trim() ||
    (blob.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i) ?? [])[0] ||
    '';
  if (result.code === 0 && agentId) {
    return { agentId, detail: `Created Cosmos session ${agentId}.` };
  }
  const detail = blob.replace(/\s+/g, ' ').trim().slice(0, 500);
  return {
    agentId: '',
    detail: detail || 'Cosmos did not return a new session id.',
  };
}

function newestFile(dir: string, depth = 0): string | null {
  if (depth > 4 || !fs.existsSync(dir)) {
    return null;
  }
  let best: { filePath: string; mtime: number } | null = null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = newestFile(full, depth + 1);
      if (!nested) {
        continue;
      }
      const mtime = fs.statSync(nested).mtimeMs;
      if (!best || mtime > best.mtime) {
        best = { filePath: nested, mtime };
      }
      continue;
    }
    // Prefer resumable session files (jsonl) over markdown dumps.
    if (!/\.(jsonl|json|md|txt)$/i.test(entry.name)) {
      continue;
    }
    const mtime = fs.statSync(full).mtimeMs;
    if (!best || mtime > best.mtime) {
      best = { filePath: full, mtime };
    }
  }
  return best?.filePath ?? null;
}

function flattenContent(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => flattenContent(item)).filter(Boolean).join('\n');
  }
  const row = asRecord(value);
  if (!row) {
    return '';
  }
  if (typeof row.text === 'string') {
    return row.text;
  }
  if (row.content != null) {
    return flattenContent(row.content);
  }
  return '';
}

function extractConversation(filePath: string): string {
  const raw = fs.readFileSync(filePath, 'utf8');
  const slice = raw.length > 200_000 ? raw.slice(-200_000) : raw;
  const parts: string[] = [];
  for (const line of slice.split(/\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
      continue;
    }
    try {
      const row = JSON.parse(trimmed) as Record<string, unknown>;
      const message = asRecord(row.message) ?? row;
      const role = String(message.role ?? row.role ?? '').trim();
      let text = flattenContent(message.content ?? row.content ?? row.text);
      if (!text) {
        continue;
      }
      if (role && role !== 'user' && role !== 'assistant') {
        continue;
      }
      if (role === 'user' || !role) {
        text = extractVisibleUserText(text);
      }
      if (!text.trim()) {
        continue;
      }
      // Keep the tail of long turns so the real reply is not truncated away.
      const clipped = text.length > 4000 ? text.slice(-4000) : text;
      parts.push(`${role || 'note'}: ${clipped}`);
    } catch {
      // Session files mix event types. Skip lines that are not conversation JSON.
    }
  }
  const body = parts.slice(-40).join('\n\n');
  if (body) {
    return body.slice(-16000);
  }
  return `Cosmos session file: ${filePath}`;
}

/** Convert synced Cosmos transcript text into chat history messages. */
export function parseCosmosTranscript(
  text: string,
): Array<{ role: 'user' | 'assistant'; text: string }> {
  const source = text.trim();
  if (!source) {
    return [];
  }
  const messages: Array<{ role: 'user' | 'assistant'; text: string }> = [];
  const pushMessage = (role: 'user' | 'assistant', body: string) => {
    const cleaned =
      role === 'user' ? extractVisibleUserText(body) : body.trim();
    if (!cleaned) {
      return;
    }
    // Skip leaked rule-only user turns that never had a real request.
    if (role === 'user' && /^#\s*Git identity\b/i.test(cleaned) && cleaned.length < 800) {
      return;
    }
    messages.push({
      role,
      text: cleaned.slice(0, 8000),
    });
  };

  // JSONL / event dumps from cloud sync.
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
      continue;
    }
    try {
      const row = JSON.parse(trimmed) as Record<string, unknown>;
      const message = asRecord(row.message) ?? row;
      const role = String(message.role ?? row.role ?? '').toLowerCase();
      const body = flattenContent(message.content ?? row.content ?? row.text ?? message.text);
      if (!body || (role && role !== 'user' && role !== 'assistant')) {
        continue;
      }
      pushMessage(role === 'user' ? 'user' : 'assistant', body);
    } catch {
      // Skip non-conversation lines.
    }
  }
  if (messages.length) {
    return messages.slice(-40);
  }

  const blocks = source.split(/\n\n+/);
  for (const block of blocks) {
    const match =
      /^(user|assistant|note)\s*:\s*([\s\S]*)$/i.exec(block.trim()) ||
      /^##\s*(User|Auggie|Assistant)\b[\s\S]*?\n+([\s\S]*)$/i.exec(block.trim());
    if (!match) {
      continue;
    }
    const roleRaw = match[1].toLowerCase();
    const body = match[2].trim();
    if (!body || roleRaw === 'note') {
      continue;
    }
    pushMessage(roleRaw === 'user' ? 'user' : 'assistant', body);
  }
  if (messages.length) {
    return messages;
  }
  const fallback = extractVisibleUserText(source);
  if (!fallback || /^#\s*Git identity\b/i.test(fallback)) {
    return [];
  }
  return [{ role: 'assistant', text: fallback.slice(0, 12000) }];
}

function conversationFromSessionGet(value: unknown): string {
  const row = asRecord(value);
  if (!row) {
    return '';
  }
  const candidates = [
    row.messages,
    row.conversation,
    row.transcript,
    row.history,
    asRecord(row.session)?.messages,
    asRecord(row.agent)?.messages,
  ];
  const parts: string[] = [];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) {
      continue;
    }
    for (const item of candidate) {
      const message = asRecord(item) ?? {};
      const role = String(message.role ?? message.author ?? '').toLowerCase();
      const body = flattenContent(
        message.content ?? message.text ?? message.message ?? message.body,
      );
      if (!body.trim()) {
        continue;
      }
      const label =
        role === 'user' || role === 'human' ? 'user' : role === 'assistant' || role === 'agent' ? 'assistant' : 'note';
      parts.push(`${label}: ${body.slice(0, 4000)}`);
    }
    if (parts.length) {
      break;
    }
  }
  return parts.slice(-40).join('\n\n');
}

export async function syncCosmosSession(options: {
  auggiePath: string;
  cwd?: string;
  agentId: string;
}): Promise<{ text: string; detail: string; savedPath?: string }> {
  const agentId = options.agentId.trim();
  const result = await runAuggie(
    ['cloud', 'session', 'sync', '--agent-id', agentId, '--force'],
    {
      auggiePath: options.auggiePath,
      cwd: options.cwd,
      timeoutMs: 90000,
    },
  );
  const output = `${result.stdout}\n${result.stderr}`.replace(/\u001b\[[0-9;]*m/g, '');
  const saved =
    /Sessions saved to:\s*(.+)/i.exec(output)?.[1]?.trim() ||
    /saved to:\s*(.+)/i.exec(output)?.[1]?.trim() ||
    /Wrote .* to:\s*(.+)/i.exec(output)?.[1]?.trim();
  let text = '';
  let savedPath = saved || undefined;
  if (saved) {
    const filePath = newestFile(saved);
    text = filePath ? extractConversation(filePath) : '';
    if (!text && fs.existsSync(saved)) {
      try {
        const entries = fs
          .readdirSync(saved)
          .map((name) => path.join(saved, name))
          .filter((candidate) => {
            try {
              return fs.statSync(candidate).isFile();
            } catch {
              return false;
            }
          })
          .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs);
        for (const candidate of entries.slice(0, 12)) {
          text = extractConversation(candidate);
          if (text) {
            savedPath = candidate;
            break;
          }
        }
      } catch {
        // Keep empty text if the sync folder cannot be scanned.
      }
    } else if (filePath) {
      savedPath = filePath;
    }
  }

  // Fallback: session get --json often carries the live conversation when sync files are sparse.
  if (!text) {
    try {
      const got = await runAuggie(['cloud', 'session', 'get', agentId, '--json'], {
        auggiePath: options.auggiePath,
        cwd: options.cwd,
        timeoutMs: 45000,
      });
      text = conversationFromSessionGet(parseJson(got.stdout));
      if (!text) {
        const parsedMessages = parseCosmosTranscript(got.stdout);
        if (parsedMessages.length) {
          text = parsedMessages
            .map((message) => `${message.role}: ${message.text}`)
            .join('\n\n');
        }
      }
    } catch {
      // Sync text (if any) remains the source of truth.
    }
  }

  if (!text && result.code !== 0 && !saved) {
    return {
      text: '',
      detail: output.replace(/\s+/g, ' ').trim().slice(0, 500) || 'Could not sync that Cosmos chat.',
    };
  }

  return {
    text,
    savedPath,
    detail: text
      ? `Imported Cosmos chat ${agentId.slice(0, 8)}…`
      : `Bound Cosmos chat ${agentId.slice(0, 8)}…${saved ? ` (synced to ${saved})` : ''}, but no transcript text was found yet.`,
  };
}

export async function listCosmosVfsFiles(options: {
  auggiePath: string;
  filesystemId?: 'user' | 'org' | 'space';
  spaceId?: string;
  includeDeleted?: boolean;
}): Promise<CosmosVfsEntry[]> {
  const args = ['cloud', 'vfs', 'files', '--filesystem-id', options.filesystemId ?? 'user'];
  if (options.spaceId) {
    args.push('--space-id', options.spaceId);
  }
  if (options.includeDeleted) {
    args.push('--all');
  }
  const result = await runAuggie(args, {
    auggiePath: options.auggiePath,
    timeoutMs: 45000,
  });
  const text = `${result.stdout}\n${result.stderr}`;
  const parsed = parseJson(result.stdout);
  const rows = Array.isArray(parsed)
    ? parsed
    : (asRecord(parsed)?.files as unknown[] | undefined) ??
      (asRecord(parsed)?.items as unknown[] | undefined) ??
      [];
  const entries: CosmosVfsEntry[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rows) && rows.length) {
    for (const item of rows) {
      const row = asRecord(item);
      if (!row) {
        continue;
      }
      const vfsPath = String(row.path ?? row.vfsPath ?? row.name ?? '')
        .trim()
        .replace(/^\/+/, '')
        .replace(/\\/g, '/');
      if (!vfsPath || seen.has(vfsPath)) {
        continue;
      }
      seen.add(vfsPath);
      entries.push({
        path: vfsPath,
        fileId: String(row.fileId ?? row.id ?? row.file_id ?? '').trim() || undefined,
        updatedAt: String(row.updatedAt ?? row.modified ?? row.timestamp ?? '').trim() || undefined,
        deleted: isTruthyFlag(row.deleted) || undefined,
      });
    }
  } else {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || /fetching files|no files|versions are created/i.test(trimmed)) {
        continue;
      }
      const match =
        /^(\S+)\s+([0-9a-f-]{8,})\b(.*)$/i.exec(trimmed) ||
        /^([^\s].+?)\s{2,}(.+)$/.exec(trimmed) ||
        /^(\S+)$/.exec(trimmed);
      if (!match) {
        continue;
      }
      const vfsPath = match[1].replace(/^\/+/, '').replace(/\\/g, '/');
      if (!vfsPath || seen.has(vfsPath) || vfsPath.includes(' ')) {
        // Prefer clean relative paths; skip noisy banner fragments.
        if (!vfsPath.includes('/') && !/\.[a-z0-9]+$/i.test(vfsPath)) {
          continue;
        }
      }
      if (!vfsPath || seen.has(vfsPath)) {
        continue;
      }
      seen.add(vfsPath);
      entries.push({
        path: vfsPath,
        fileId: /[0-9a-f-]{8,}/i.test(match[2] ?? '') ? match[2] : undefined,
        updatedAt: undefined,
      });
    }
  }
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}

export async function downloadCosmosVfsFile(options: {
  auggiePath: string;
  localPath: string;
  fileId?: string;
  vfsPath?: string;
  filesystemId?: 'user' | 'org' | 'space';
}): Promise<void> {
  if (options.fileId) {
    const result = await runAuggie(
      ['cloud', 'vfs', 'get', options.fileId, '--output', options.localPath],
      { auggiePath: options.auggiePath, timeoutMs: 60000 },
    );
    if (result.code === 0) {
      return;
    }
  }
  const vfsPath = (options.vfsPath ?? '').replace(/^\/+/, '');
  if (!vfsPath) {
    throw new Error('Missing Cosmos file id/path to download.');
  }
  const history = await runAuggie(
    ['cloud', 'vfs', 'history', vfsPath, '--filesystem-id', options.filesystemId ?? 'user'],
    { auggiePath: options.auggiePath, timeoutMs: 30000 },
  );
  const stamp =
    history.stdout.match(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/)?.[0] ||
    history.stdout.match(/\b\d{10,}\b/)?.[0] ||
    '';
  if (!stamp) {
    throw new Error(
      `${history.stdout}\n${history.stderr}`.replace(/\s+/g, ' ').trim().slice(0, 400) ||
        `No versions found for ${vfsPath}.`,
    );
  }
  const checkout = await runAuggie(
    [
      'cloud',
      'vfs',
      'checkout',
      vfsPath,
      stamp,
      '--output',
      options.localPath,
      '--filesystem-id',
      options.filesystemId ?? 'user',
    ],
    { auggiePath: options.auggiePath, timeoutMs: 60000 },
  );
  if (checkout.code !== 0) {
    throw new Error(
      `${checkout.stdout}\n${checkout.stderr}`.replace(/\s+/g, ' ').trim().slice(0, 400) ||
        `Could not download ${vfsPath}.`,
    );
  }
}

/** Best-effort context window usage for a Cosmos agent (website-parity when CLI exposes it). */
export async function fetchCosmosSessionContext(options: {
  auggiePath: string;
  agentId: string;
}): Promise<{ used: number; size: number } | null> {
  const agentId = options.agentId.trim();
  if (!agentId) {
    return null;
  }
  const attempts = [
    ['cloud', 'session', 'cost', agentId, '--json'],
    ['cloud', 'session', 'get', agentId, '--json'],
  ];
  for (const args of attempts) {
    try {
      const result = await runAuggie(args, {
        auggiePath: options.auggiePath,
        timeoutMs: 25000,
      });
      const parsed = parseJson(result.stdout);
      const found = extractContextUsage(parsed);
      if (found) {
        return found;
      }
    } catch {
      // Try the next command.
    }
  }
  return null;
}

function extractContextUsage(value: unknown): { used: number; size: number } | null {
  const visit = (node: unknown, depth = 0): { used: number; size: number } | null => {
    if (!node || typeof node !== 'object' || depth > 5) {
      return null;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = visit(item, depth + 1);
        if (found) {
          return found;
        }
      }
      return null;
    }
    const row = node as Record<string, unknown>;
    const nested =
      asRecord(row.contextUsage) ??
      asRecord(row.context_usage) ??
      asRecord(row.usage) ??
      asRecord(row.context);
    const used = Number(
      row.tokens ??
        row.used ??
        row.promptTokens ??
        nested?.tokens ??
        nested?.used ??
        nested?.promptTokens,
    );
    const size = Number(
      row.contextWindow ??
        row.size ??
        row.maxTokens ??
        nested?.contextWindow ??
        nested?.size ??
        nested?.maxTokens,
    );
    if (Number.isFinite(used) && Number.isFinite(size) && size > 0) {
      return { used: Math.max(0, used), size };
    }
    for (const value of Object.values(row)) {
      const found = visit(value, depth + 1);
      if (found) {
        return found;
      }
    }
    return null;
  };
  return visit(value);
}

export async function removeCosmosVfsFile(options: {
  auggiePath: string;
  vfsPath: string;
  filesystemId?: 'user' | 'org' | 'space';
}): Promise<void> {
  const vfsPath = options.vfsPath.replace(/^\/+/, '');
  const result = await runAuggie(
    ['cloud', 'vfs', 'rm', vfsPath, '--filesystem-id', options.filesystemId ?? 'user'],
    { auggiePath: options.auggiePath, timeoutMs: 30000 },
  );
  if (result.code !== 0) {
    throw new Error(
      `${result.stdout}\n${result.stderr}`.replace(/\s+/g, ' ').trim().slice(0, 400) ||
        `Could not delete ${vfsPath}.`,
    );
  }
}
