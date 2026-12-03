import * as vscode from 'vscode';

export type SecretFieldKind = 'text' | 'password' | 'username' | 'host' | 'port' | 'database' | 'token';

export interface SecretFieldSpec {
  name: string;
  label: string;
  kind: SecretFieldKind;
  required?: boolean;
  /** Prefill for non-secret fields only (never passwords). */
  value?: string;
}

export interface SecretEntryMeta {
  id: string;
  key: string;
  label: string;
  kind: 'credential' | 'connection';
  source?: string;
  /** Non-secret metadata shown in UI / returned to the agent without unlock. */
  publicFields: Record<string, string>;
  /** Names of fields stored in SecretStorage. */
  secretFields: string[];
  updatedAt: string;
}

const INDEX_KEY = 'auggieChat.secretIndex';
const valueKey = (id: string) => `auggieChat.secret.value.${id}`;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export class SecretsManager {
  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly globalState: vscode.Memento,
  ) {}

  list(): Array<SecretEntryMeta & { hasSecrets: boolean }> {
    return this.readIndex().map((entry) => ({
      ...entry,
      hasSecrets: entry.secretFields.length > 0,
    }));
  }

  getMeta(idOrKey: string): SecretEntryMeta | undefined {
    const needle = idOrKey.trim().toLowerCase();
    return this.readIndex().find(
      (entry) => entry.id === idOrKey || entry.key.toLowerCase() === needle,
    );
  }

  async getSecretFields(idOrKey: string): Promise<Record<string, string> | undefined> {
    const meta = this.getMeta(idOrKey);
    if (!meta) {
      return undefined;
    }
    const raw = await this.secrets.get(valueKey(meta.id));
    if (!raw) {
      return {};
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') {
          out[key] = value;
        }
      }
      return out;
    } catch {
      return { value: raw };
    }
  }

  async getPublicAndSecret(idOrKey: string): Promise<{
    meta: SecretEntryMeta;
    secrets: Record<string, string>;
  } | null> {
    const meta = this.getMeta(idOrKey);
    if (!meta) {
      return null;
    }
    return {
      meta,
      secrets: (await this.getSecretFields(meta.id)) ?? {},
    };
  }

  async upsert(input: {
    id?: string;
    key: string;
    label?: string;
    kind?: 'credential' | 'connection';
    source?: string;
    publicFields?: Record<string, string>;
    secretFields: Record<string, string>;
  }): Promise<SecretEntryMeta> {
    const key = input.key.trim();
    if (!key) {
      throw new Error('Secret key is required.');
    }
    const index = this.readIndex();
    const existing =
      (input.id ? index.find((entry) => entry.id === input.id) : undefined) ??
      index.find((entry) => entry.key.toLowerCase() === key.toLowerCase());
    const id = existing?.id ?? input.id ?? cryptoRandomId();
    const previousSecrets = existing ? ((await this.getSecretFields(id)) ?? {}) : {};
    const nextSecrets = { ...previousSecrets };
    for (const [name, value] of Object.entries(input.secretFields)) {
      if (value.trim()) {
        nextSecrets[name] = value;
      }
    }
    const publicFields = {
      ...(existing?.publicFields ?? {}),
      ...(input.publicFields ?? {}),
    };
    // Never persist password-like keys in public metadata.
    for (const name of Object.keys(publicFields)) {
      if (/pass|token|secret|key/i.test(name)) {
        delete publicFields[name];
      }
    }
    const meta: SecretEntryMeta = {
      id,
      key,
      label: (input.label ?? existing?.label ?? key).trim() || key,
      kind: input.kind ?? existing?.kind ?? 'credential',
      source: input.source ?? existing?.source,
      publicFields,
      secretFields: Object.keys(nextSecrets).sort(),
      updatedAt: new Date().toISOString(),
    };
    await this.secrets.store(valueKey(id), JSON.stringify(nextSecrets));
    const nextIndex = index.filter((entry) => entry.id !== id);
    nextIndex.unshift(meta);
    await this.globalState.update(INDEX_KEY, nextIndex);
    return meta;
  }

  async delete(idOrKey: string): Promise<boolean> {
    const meta = this.getMeta(idOrKey);
    if (!meta) {
      return false;
    }
    await this.secrets.delete(valueKey(meta.id));
    const next = this.readIndex().filter((entry) => entry.id !== meta.id);
    await this.globalState.update(INDEX_KEY, next);
    return true;
  }

  async deleteAll(): Promise<number> {
    const index = this.readIndex();
    for (const entry of index) {
      await this.secrets.delete(valueKey(entry.id));
    }
    await this.globalState.update(INDEX_KEY, []);
    return index.length;
  }

  private readIndex(): SecretEntryMeta[] {
    const raw = this.globalState.get<unknown>(INDEX_KEY, []);
    if (!Array.isArray(raw)) {
      return [];
    }
    const entries: SecretEntryMeta[] = [];
    for (const item of raw) {
      const row = asRecord(item);
      if (!row || typeof row.id !== 'string' || typeof row.key !== 'string') {
        continue;
      }
      const publicFields: Record<string, string> = {};
      const publicRaw = asRecord(row.publicFields);
      if (publicRaw) {
        for (const [key, value] of Object.entries(publicRaw)) {
          if (typeof value === 'string' && !/pass|token|secret|key/i.test(key)) {
            publicFields[key] = value;
          }
        }
      }
      entries.push({
        id: row.id,
        key: row.key,
        label: typeof row.label === 'string' ? row.label : row.key,
        kind: row.kind === 'connection' ? 'connection' : 'credential',
        source: typeof row.source === 'string' ? row.source : undefined,
        publicFields,
        secretFields: Array.isArray(row.secretFields)
          ? row.secretFields.filter((name): name is string => typeof name === 'string')
          : [],
        updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : new Date(0).toISOString(),
      });
    }
    return entries;
  }
}

function cryptoRandomId(): string {
  return `sec_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}
