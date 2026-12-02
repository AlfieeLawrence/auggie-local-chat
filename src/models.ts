import * as vscode from 'vscode';
import { runAuggie } from './cliRunner';
import { normalizeAvailableModel, type AvailableModel } from './modelProfiles';
import type { ModelId } from './types';

export type { AvailableModel } from './modelProfiles';

export interface ModelCatalog {
  models: AvailableModel[];
  defaultModelId?: string;
  source: 'api' | 'cli' | 'fallback';
  error?: string;
}

const FALLBACK_MODELS: AvailableModel[] = [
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
    .map(normalizeAvailableModel)
    .filter((model): model is AvailableModel => model !== undefined);
}

async function fetchAccountModelRegistry(): Promise<{
  models: AvailableModel[];
  defaultModelId?: string;
}> {
  const { resolveAugmentCredentials } = await import('@augmentcode/auggie-sdk');
  const { apiKey, apiUrl } = await resolveAugmentCredentials();
  const response = await fetch(`${apiUrl.replace(/\/$/, '')}/get-models`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'User-Agent': 'auggie-local-chat/model-catalog',
    },
    body: JSON.stringify({}),
  });
  if (!response.ok) {
    throw new Error(`Model catalog returned ${response.status} ${response.statusText}`);
  }

  const body = await response.json() as {
    feature_flags?: { model_info_registry?: unknown; agent_chat_model?: unknown };
  };
  const featureFlags = body.feature_flags;
  if (!featureFlags || typeof featureFlags.model_info_registry !== 'string') {
    throw new Error('Model catalog did not include account model profiles.');
  }
  const registry = JSON.parse(featureFlags.model_info_registry) as Record<string, unknown>;
  const defaultModelId = typeof featureFlags.agent_chat_model === 'string'
    ? featureFlags.agent_chat_model
    : undefined;
  const models = Object.entries(registry)
    .filter(([, value]) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      return !(value as Record<string, unknown>).disabled;
    })
    .map(([id, value]) => normalizeAvailableModel({
      ...(value as Record<string, unknown>),
      id,
      isDefault: id === defaultModelId,
    }))
    .filter((model): model is AvailableModel => model !== undefined);
  return { models, defaultModelId };
}

/** Fetch models allowed for the signed-in account. Prefer API, then CLI. */
export async function refreshModelCatalog(auggiePath = 'auggie'): Promise<ModelCatalog> {
  let apiError = '';
  try {
    const result = await fetchAccountModelRegistry();
    const models = result.models;
    if (models.length) {
      return {
        models,
        defaultModelId: result.defaultModelId ?? models.find((m) => m.isDefault)?.id,
        source: 'api',
      };
    }
  } catch (err) {
    apiError = err instanceof Error ? err.message : String(err);
  }

  // Keep the SDK's stable, minimal catalog response as a fallback if the
  // account endpoint changes its richer registry shape.
  try {
    const { listModels } = await import('@augmentcode/auggie-sdk');
    const result = await listModels();
    const models = result.models
      .map(normalizeAvailableModel)
      .filter((model): model is AvailableModel => model !== undefined);
    if (models.length) {
      return {
        models,
        defaultModelId: result.defaultModelId ?? models.find((model) => model.isDefault)?.id,
        source: 'api',
      };
    }
  } catch (err) {
    if (!apiError) {
      apiError = err instanceof Error ? err.message : String(err);
    }
  }

  {
    // Try CLI JSON next.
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
}

export async function ensureDefaultModel(
  catalog: ModelCatalog,
): Promise<ModelId | undefined> {
  const cfg = vscode.workspace.getConfiguration('auggieChat');
  const configured = cfg.get<boolean>('defaultModelConfigured', false);
  const saved = cfg.get<string>('defaultModel', '')?.trim() ?? '';
  const current = saved;

  const ids = new Set(catalog.models.map((m) => m.id));
  const isAutoSelection = current === 'auto:efficient' || current === 'auto' || current === 'auto:max';
  const currentStillValid = current ? isAutoSelection || ids.has(current) : false;

  if (configured && currentStillValid && !/prism/i.test(current)) {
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

  const picks = [
    {
      label: 'Auto Efficient',
      description: 'Prefer lower-cost models and escalate only when needed',
      id: 'auto:efficient',
    },
    {
      label: 'Auto (Regular)',
      description: 'Balance model capability, quality, and cost across your account catalog',
      id: 'auto',
    },
    {
      label: 'Auto Max',
      description: 'Quality-first client-side routing across your account catalog',
      id: 'auto:max',
    },
    ...catalog.models
      .filter((model) => !/prism/i.test(`${model.id} ${model.label}`))
      .map((model) => ({
        label: model.label,
        description: `${model.provider ?? 'Provider not listed'} · ${model.bestFor ?? 'Model details unavailable'}`,
        id: model.id,
      })),
  ];
  const suggested =
    picks.find((p) => p.id === current) ??
    picks.find((p) => p.id === catalog.defaultModelId) ??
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
  const saved = cfg.get<string>('defaultModel', '')?.trim() ?? '';
  const current = saved;
  if (!current) {
    return undefined;
  }
  if (current === 'auto:efficient' || current === 'auto' || current === 'auto:max') {
    return current;
  }
  if (catalog.models.some((m) => m.id === current)) {
    return current;
  }
  return catalog.models.find((model) => model.id === catalog.defaultModelId && !/prism/i.test(model.id))?.id ??
    catalog.models.find((model) => !/prism/i.test(`${model.id} ${model.label}`))?.id;
}
