import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { McpServerStatus } from './types';

export type McpSource =
  | 'augment-user'
  | 'augment-project'
  | 'augment-local'
  | 'cursor-user'
  | 'cursor-project'
  | 'vscode-project'
  | 'ide-settings'
  | 'unknown';

export interface RawMcpServer {
  type?: string;
  command?: string;
  args?: string[] | string;
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  cwd?: string;
  transport?: string;
}

export interface SettingsFile {
  mcpServers?: Record<string, RawMcpServer>;
  servers?: Record<string, RawMcpServer>;
  mcp?: { servers?: Record<string, RawMcpServer> };
}

function readJsonIfExists(filePath: string): SettingsFile | null {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as SettingsFile;
  } catch {
    return null;
  }
}

function asArgs(args: string[] | string | undefined): string[] | undefined {
  if (args == null) {
    return undefined;
  }
  if (Array.isArray(args)) {
    return args.map(String);
  }
  return args.split(' ').filter(Boolean);
}

/** Normalize Cursor/VS Code/Augment server shapes into Augment mcpServers entries. */
export function normalizeServer(cfg: RawMcpServer): RawMcpServer {
  const transport = (cfg.type ?? cfg.transport ?? (cfg.command ? 'stdio' : cfg.url ? 'http' : '')).toLowerCase();
  const out: RawMcpServer = {};

  if (transport === 'sse') {
    out.type = 'sse';
    if (cfg.url) {
      out.url = cfg.url;
    }
    if (cfg.headers) {
      out.headers = cfg.headers;
    }
    return out;
  }

  if (transport === 'http' || (!cfg.command && cfg.url)) {
    out.type = 'http';
    if (cfg.url) {
      out.url = cfg.url;
    }
    if (cfg.headers) {
      out.headers = cfg.headers;
    }
    return out;
  }

  // stdio (postgres, neo4j bolt wrappers, memgraph, localhost tools, etc.)
  if (cfg.command) {
    out.command = cfg.command;
  }
  const args = asArgs(cfg.args);
  if (args) {
    out.args = args;
  }
  if (cfg.env) {
    out.env = cfg.env;
  }
  if (cfg.cwd) {
    out.cwd = cfg.cwd;
  }
  return out;
}

function extractServers(data: SettingsFile | null): Record<string, RawMcpServer> {
  if (!data) {
    return {};
  }
  if (data.mcpServers && typeof data.mcpServers === 'object') {
    return data.mcpServers;
  }
  if (data.servers && typeof data.servers === 'object') {
    return data.servers;
  }
  if (data.mcp?.servers && typeof data.mcp.servers === 'object') {
    return data.mcp.servers;
  }
  return {};
}

function describeServer(
  name: string,
  cfg: RawMcpServer,
  source: McpSource,
): McpServerStatus {
  const normalized = normalizeServer(cfg);
  const type = (normalized.type ?? (normalized.command ? 'stdio' : normalized.url ? 'http' : 'unknown')).toLowerCase();
  let transport: McpServerStatus['transport'] = 'unknown';
  if (type === 'stdio' || normalized.command) {
    transport = 'stdio';
  } else if (type === 'sse') {
    transport = 'sse';
  } else if (type === 'http' || normalized.url) {
    transport = 'http';
  }

  let detail = '';
  if (transport === 'stdio') {
    const args = Array.isArray(normalized.args) ? normalized.args.join(' ') : '';
    detail = [normalized.command, args].filter(Boolean).join(' ').trim() || 'stdio MCP server';
  } else {
    detail = normalized.url ?? 'remote MCP server';
  }

  const sourceLabel = source.replace(/-/g, ' ');
  return {
    name,
    source: source.startsWith('augment')
      ? source === 'augment-user'
        ? 'user'
        : source === 'augment-project'
          ? 'project'
          : 'local'
      : 'unknown',
    transport,
    detail: `${detail} · ${sourceLabel}`,
  };
}

function collectFromFile(
  filePath: string,
  source: McpSource,
  into: Map<string, { cfg: RawMcpServer; source: McpSource; status: McpServerStatus }>,
): void {
  const servers = extractServers(readJsonIfExists(filePath));
  for (const [name, cfg] of Object.entries(servers)) {
    const key = name.toLowerCase();
    // Later higher-priority sources overwrite — caller controls order.
    into.set(key, {
      cfg: normalizeServer(cfg ?? {}),
      source,
      status: describeServer(name, cfg ?? {}, source),
    });
  }
}

function collectFromIdeSettings(
  into: Map<string, { cfg: RawMcpServer; source: McpSource; status: McpServerStatus }>,
): void {
  try {
    // VS Code / Cursor MCP contribution shapes vary by version.
    const mcp = vscode.workspace.getConfiguration('mcp');
    const servers = mcp.get<Record<string, RawMcpServer>>('servers');
    if (servers && typeof servers === 'object') {
      for (const [name, cfg] of Object.entries(servers)) {
        into.set(name.toLowerCase(), {
          cfg: normalizeServer(cfg ?? {}),
          source: 'ide-settings',
          status: describeServer(name, cfg ?? {}, 'ide-settings'),
        });
      }
    }
  } catch {
    // ignore
  }

  try {
    const cursor = vscode.workspace.getConfiguration('cursor');
    const mcpServers = cursor.get<Record<string, RawMcpServer>>('mcp.servers')
      ?? (cursor as unknown as { get(key: string): unknown }).get?.('mcpServers');
    // Also try top-level cursor mcp json-like config if present in settings
    void mcpServers;
  } catch {
    // ignore
  }
}

/**
 * Discover MCP servers from Augment settings, Cursor/VS Code mcp.json,
 * workspace IDE configs, and IDE settings (postgres, neo4j/bolt, memgraph, etc.).
 */
export function discoverMcpServers(): {
  statuses: McpServerStatus[];
  merged: Record<string, RawMcpServer>;
} {
  const map = new Map<string, { cfg: RawMcpServer; source: McpSource; status: McpServerStatus }>();

  // Lower priority first; later entries overwrite.
  const userAugment = path.join(os.homedir(), '.augment', 'settings.json');
  collectFromFile(userAugment, 'augment-user', map);

  const cursorUser = path.join(os.homedir(), '.cursor', 'mcp.json');
  collectFromFile(cursorUser, 'cursor-user', map);

  // AppData Cursor / VS Code user mcp.json (when present)
  if (process.env.APPDATA) {
    collectFromFile(
      path.join(process.env.APPDATA, 'Cursor', 'User', 'mcp.json'),
      'cursor-user',
      map,
    );
    collectFromFile(
      path.join(process.env.APPDATA, 'Code', 'User', 'mcp.json'),
      'ide-settings',
      map,
    );
    collectFromFile(
      path.join(process.env.APPDATA, 'Code - Insiders', 'User', 'mcp.json'),
      'ide-settings',
      map,
    );
  }

  collectFromIdeSettings(map);

  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const root = folder.uri.fsPath;
    collectFromFile(path.join(root, '.augment', 'settings.json'), 'augment-project', map);
    collectFromFile(path.join(root, '.augment', 'settings.local.json'), 'augment-local', map);
    collectFromFile(path.join(root, '.cursor', 'mcp.json'), 'cursor-project', map);
    collectFromFile(path.join(root, '.vscode', 'mcp.json'), 'vscode-project', map);
  }

  const merged: Record<string, RawMcpServer> = {};
  const statuses: McpServerStatus[] = [];
  for (const [, entry] of map) {
    // Preserve original casing from status.name
    merged[entry.status.name] = entry.cfg;
    statuses.push(entry.status);
  }
  statuses.sort((a, b) => a.name.localeCompare(b.name));
  return { merged, statuses };
}

export function listConfiguredMcpServers(): McpServerStatus[] {
  return discoverMcpServers().statuses;
}

/** Playwright MCP: headed browser the agent can see and drive through menus/pages. */
export function sharedBrowserMcpServer(): RawMcpServer {
  const isWin = process.platform === 'win32';
  return {
    command: isWin ? 'npx.cmd' : 'npx',
    args: [
      '-y',
      '@playwright/mcp@latest',
      '--browser',
      'chrome',
      '--viewport-size',
      '1280x800',
      '--session-name',
      'Auggie Shared Browser',
    ],
  };
}

/**
 * Write a merged mcpServers JSON for `auggie --mcp-config <file>`.
 * Includes Augment + IDE/extension MCP (postgres, bolt/neo4j, memgraph, localhost, …).
 */
export function writeMergedMcpConfigFile(
  targetPath: string,
  options?: { sharedBrowser?: boolean },
): {
  count: number;
  statuses: McpServerStatus[];
} {
  const { merged, statuses } = discoverMcpServers();
  if (options?.sharedBrowser) {
    // Prefer our headed shared-browser server unless the user already defined one.
    if (!merged.playwright && !merged['shared-browser'] && !merged.browser) {
      merged['auggie-shared-browser'] = sharedBrowserMcpServer();
      statuses.push({
        name: 'auggie-shared-browser',
        source: 'unknown',
        transport: 'stdio',
        detail: 'Playwright headed browser · shared session',
      });
      statuses.sort((a, b) => a.name.localeCompare(b.name));
    }
  }
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(targetPath, JSON.stringify({ mcpServers: merged }, null, 2), 'utf8');
  return { count: Object.keys(merged).length, statuses };
}

export function getCosmosConnectorsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return `${trimmed}/settings/connectors`;
}

export function getCosmosHomeUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}
