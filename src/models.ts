import * as vscode from 'vscode';
import { runAuggie } from './cliRunner';
import type { ModelId } from './types';

export interface AvailableModel {
  id: string;
  label: string;
  isDefault?: boolean;
}

export interface ModelCatalog {
  models: AvailableModel[];
  defaultModelId?: string;
  source: 'api' | 'cli' | 'fallback';
  error?: string;
}

const FALLBACK_MODELS: AvailableModel[] = [
  { id: 'prism', label: 'Prism (Auto)' },
  { id: 'sonnet4.5', label: 'Sonnet 4.5' },
  { id: 'opus4.1', label: 'Opus 4.1' },
  { id: 'haiku4.5', label: 'Haiku 4.5' },
  { id: 'gpt5', label: 'GPT-5' },
  { id: 'sonnet4', label: 'Sonnet 4' },
];

function normalizeCliModels(payload: unknown): AvailableModel[] {
  if (!payload || typeof payload !== 'object') {
    return [];
  }
  const root = payload as {
    models?: Array<Record<string, unknown>>;
    defaultModelId?: string | null;
  };
  if (!Array.isArray(root.models)) {
    return [];
  }
  return root.models
    .map((m) => {
      const id = String(m.id ?? m.modelId ?? m.name ?? '').trim();
      if (!id) {
        return null;
      }
      const label = String(m.displayName ?? m.name ?? m.shortName ?? id);
      const isDefault = Boolean(m.isDefault);
      return { id, label, isDefault } satisfies AvailableModel;
    })
    .filter((m): m is AvailableModel => m !== null);
}

/** Fetch models allowed for the signed-in account. Prefer API, then CLI. */
export async function refreshModelCatalog(auggiePath = 'auggie'): Promise<ModelCatalog> {
  try {
    const { listModels, resolveAugmentCredentials } = await import(
      '@augmentcode/auggie-sdk'
    );
    const credentials = await resolveAugmentCredentials();
    const result = await listModels(credentials);
    const models = result.models.map((m) => ({
      id: m.id,
      label: m.displayName || m.id,
      isDefault: m.isDefault,
    }));
    if (models.length) {
      return {
        models,
        defaultModelId: result.defaultModelId ?? models.find((m) => m.isDefault)?.id,
        source: 'api',
      };
    }
  } catch (err) {
    const apiError = err instanceof Error ? err.message : String(err);
    // Try CLI JSON next
    const cli = await runAuggie(['model', 'list', '--json'], {
      auggiePath,
      timeoutMs: 45_000,
    });
    try {
      const parsed = JSON.parse(cli.stdout || '{}') as unknown;
      const models = normalizeCliModels(parsed);
      if (models.length) {
        const defaultModelId =
          (parsed as { defaultModelId?: string | null }).defaultModelId ??
          models.find((m) => m.isDefault)?.id;
        return {
          models,
          defaultModelId: defaultModelId ?? undefined,
          source: 'cli',
        };
      }
    } catch {
      // ignore parse
    }
    return {
      models: FALLBACK_MODELS,
      source: 'fallback',
      error: apiError,
    };
  }

  const cli = await runAuggie(['model', 'list', '--json'], {
    auggiePath,
    timeoutMs: 45_000,
  });
  try {
    const parsed = JSON.parse(cli.stdout || '{}') as unknown;
    const models = normalizeCliModels(parsed);
    if (models.length) {
      return {
        models,
        defaultModelId:
          (parsed as { defaultModelId?: string | null }).defaultModelId ??
          models.find((m) => m.isDefault)?.id ??
          undefined,
        source: 'cli',
      };
    }
  } catch {
    // ignore
  }

  return { models: FALLBACK_MODELS, source: 'fallback' };
}

export async function ensureDefaultModel(
  catalog: ModelCatalog,
): Promise<ModelId | undefined> {
  const cfg = vscode.workspace.getConfiguration('auggieChat');
  const configured = cfg.get<boolean>('defaultModelConfigured', false);
  const current = cfg.get<string>('defaultModel', '')?.trim();

  const ids = new Set(catalog.models.map((m) => m.id));
  const currentStillValid = current ? ids.has(current) : false;

  if (configured && currentStillValid) {
    return current;
  }

  // Drop stale default if the tenant no longer allows it.
  if (configured && current && !currentStillValid) {
    void vscode.window.showWarningMessage(
      `Your default model "${current}" is no longer available for this account. Pick a new default.`,
    );
  }

  if (!catalog.models.length) {
    return current || undefined;
  }

  const picks = catalog.models.map((m) => ({
    label: m.label,
    description: m.id,
    id: m.id,
  }));
  const suggested =
    picks.find((p) => p.id === catalog.defaultModelId) ??
    picks.find((p) => p.id === current) ??
    picks[0];

  const choice = await vscode.window.showQuickPick(picks, {
    title: 'Auggie Chat: choose your default model',
    placeHolder: suggested?.label ?? 'Select default model',
    ignoreFocusOut: true,
  });

  const selectedId = choice?.id ?? suggested?.id;
  if (!selectedId) {
    return undefined;
  }

  await cfg.update('defaultModel', selectedId, vscode.ConfigurationTarget.Global);
  await cfg.update('defaultModelConfigured', true, vscode.ConfigurationTarget.Global);
  return selectedId;
}

/** If the saved default vanished from the catalog, clear the configured flag. */
export function validateSavedDefault(catalog: ModelCatalog): string | undefined {
  const cfg = vscode.workspace.getConfiguration('auggieChat');
  const current = cfg.get<string>('defaultModel', '')?.trim();
  if (!current) {
    return undefined;
  }
  if (catalog.models.some((m) => m.id === current)) {
    return current;
  }
  return catalog.defaultModelId ?? catalog.models[0]?.id;
}
