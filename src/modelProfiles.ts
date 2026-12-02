import type { AutoSettings, ModelOption, ModelRole, TurnModelRoute } from './types';

export interface AvailableModel extends ModelOption {}

/** Preferred model families used when account catalog metadata is sparse. */
export const ROLE_FAMILY_PATTERNS: Record<ModelRole, RegExp[]> = {
  triage: [/gpt[- ]?6[- ]?luna/i, /haiku/i, /glm[- ]?5.*flash/i, /flash/i, /mini/i, /nano/i, /terra/i, /luna/i],
  coding: [/grok[- ]?4\.?7/i, /grok/i, /sonnet/i, /gpt[- ]?6[- ]?luna/i],
  planning: [/gpt[- ]?6\.2[- ]?sol/i, /gpt[- ]?6\.1[- ]?sol/i, /gpt[- ]?6.*astra/i, /opus/i, /sonnet/i],
  research: [/gemini[- ]?4/i, /gemini[- ]?3\.8/i, /gemini/i],
  heavy: [/claude[- ]?sonnet[- ]?5\.5/i, /claude[- ]?opus[- ]?5\.5/i, /fable/i, /sonnet/i, /opus/i],
};

export function isPrismModel(model: { id: string; label?: string }): boolean {
  return /prism/i.test(`${model.id} ${model.label ?? ''}`);
}

export function resolveEligibleCatalog(
  models: AvailableModel[],
  settings: Pick<AutoSettings, 'enabledModels'>,
): AvailableModel[] {
  return models.filter((model) => {
    if (isPrismModel(model)) {
      return false;
    }
    if (settings.enabledModels[model.id] === false) {
      return false;
    }
    return true;
  });
}

function modelHaystack(model: AvailableModel): string {
  return `${model.id} ${model.label}`;
}

export function matchRoleModel(
  role: ModelRole,
  catalog: AvailableModel[],
  overrideId?: string,
): AvailableModel | undefined {
  if (overrideId) {
    const pinned = catalog.find((model) => model.id === overrideId);
    if (pinned) {
      return pinned;
    }
  }
  for (const pattern of ROLE_FAMILY_PATTERNS[role]) {
    const hit = catalog.find((model) => pattern.test(modelHaystack(model)));
    if (hit) {
      return hit;
    }
  }
  // Graceful fallback: highest quality eligible, then first catalog entry.
  const byQuality = [...catalog].sort((a, b) => {
    const rank = (m: AvailableModel) =>
      m.qualityTier === 'frontier' ? 3 : m.qualityTier === 'strong' ? 2 : m.qualityTier === 'general' ? 1 : 0;
    return rank(b) - rank(a);
  });
  return byQuality[0];
}

export type AutoPickMode = 'auto:efficient' | 'auto' | 'auto:max';

const ROLE_MIN_QUALITY: Record<ModelRole, number> = {
  triage: 1,
  coding: 2,
  planning: 2,
  research: 2,
  heavy: 2,
};

const ROLE_PREFERRED_CAPABILITIES: Record<ModelRole, string[]> = {
  triage: ['fast', 'routine-coding', 'focused-edits'],
  coding: ['coding', 'debugging', 'agentic-work', 'efficient-general', 'general'],
  planning: ['architecture', 'reasoning', 'long-horizon', 'coding'],
  research: ['vision', 'multimodal', 'reasoning', 'general', 'coding'],
  heavy: ['reasoning', 'architecture', 'long-horizon', 'debugging', 'coding'],
};

/** Soft capability gates — when any eligible model has these, prefer that subset. */
const ROLE_REQUIRED_ANY: Partial<Record<ModelRole, string[]>> = {
  research: ['vision', 'multimodal'],
};

function costRank(model: AvailableModel): number {
  return model.costTier === 'lower' ? 0 : model.costTier === 'balanced' ? 1 : model.costTier === 'higher' ? 2 : 1;
}

/**
 * Agentic turns are output-heavy. Prefer a blended rate that weights output ~3× input
 * (0.25·in + 0.75·out) so equal input prices still prefer the cheaper output model.
 */
export function blendedPricePerMillion(model: AvailableModel): number | undefined {
  const input = model.inputPricePerMillion;
  const output = model.outputPricePerMillion;
  if (!Number.isFinite(input) || !Number.isFinite(output)) {
    return undefined;
  }
  return 0.25 * (input as number) + 0.75 * (output as number);
}

function compareCost(a: AvailableModel, b: AvailableModel): number {
  const aBlend = blendedPricePerMillion(a);
  const bBlend = blendedPricePerMillion(b);
  if (aBlend !== undefined && bBlend !== undefined && aBlend !== bBlend) {
    return aBlend - bBlend;
  }
  return costRank(a) - costRank(b);
}

function qualityRank(model: AvailableModel): number {
  return model.qualityTier === 'frontier' ? 3 : model.qualityTier === 'strong' ? 2 : model.qualityTier === 'general' ? 1 : 0;
}

function modelCapabilities(model: AvailableModel): string[] {
  if (model.capabilities?.length) {
    return model.capabilities;
  }
  return inferCapabilities(modelHaystack(model));
}

function capabilityScore(model: AvailableModel, role: ModelRole): number {
  const caps = new Set(modelCapabilities(model).map((item) => item.toLowerCase()));
  let score = 0;
  for (const wanted of ROLE_PREFERRED_CAPABILITIES[role]) {
    if (caps.has(wanted.toLowerCase())) {
      score += 1;
    }
  }
  return score;
}

function patternBonus(model: AvailableModel, role: ModelRole): number {
  const haystack = modelHaystack(model);
  const index = ROLE_FAMILY_PATTERNS[role].findIndex((pattern) => pattern.test(haystack));
  if (index < 0) {
    return 0;
  }
  return Math.max(0, 6 - index);
}

/** Regular Auto value: role fit + soft quality, with frontier soft-penalized vs workhorses. */
function regularValueScore(model: AvailableModel, role: ModelRole): number {
  const quality = qualityRank(model);
  const caps = capabilityScore(model, role);
  const pattern = patternBonus(model, role);
  const effectiveQuality = Math.min(quality, 2) + (quality >= 3 ? 0.35 : 0);
  const blend = blendedPricePerMillion(model);
  const costPenalty = blend !== undefined ? Math.min(blend / 8, 3) : costRank(model);
  return effectiveQuality * 4 + caps * 3 + pattern * 2 - costPenalty;
}

export interface RolePickResult {
  model: AvailableModel;
  via: 'pin' | 'metadata' | 'pattern' | 'fallback';
  preferredMissing?: string;
}

/**
 * 3-layer role resolution: user pin → catalog metadata score → name-pattern fallback.
 */
export function selectModelForRole(
  role: ModelRole,
  catalog: AvailableModel[],
  settings: AutoSettings,
  autoMode: AutoPickMode = 'auto',
): RolePickResult | undefined {
  const eligible = resolveEligibleCatalog(catalog, settings);
  if (!eligible.length) {
    return undefined;
  }

  const overrideId = settings.roleOverrides[role];
  if (overrideId) {
    const pinned = eligible.find((model) => model.id === overrideId);
    if (pinned) {
      return { model: pinned, via: 'pin' };
    }
  }

  // Keep role quality floors for all Auto modes — Efficient must not drop coding
  // turns onto triage-tier models (Luna/Haiku) just because they are cheapest.
  const minQuality = ROLE_MIN_QUALITY[role];
  const qualityOk = eligible.filter((model) => qualityRank(model) >= minQuality);
  let pool = qualityOk.length ? qualityOk : eligible;
  const requiredAny = ROLE_REQUIRED_ANY[role];
  if (requiredAny?.length) {
    const capable = pool.filter((model) => {
      const caps = new Set(modelCapabilities(model).map((item) => item.toLowerCase()));
      return requiredAny.some((wanted) => caps.has(wanted.toLowerCase()));
    });
    if (capable.length) {
      pool = capable;
    }
  }
  const hasMetadata = pool.some(
    (model) =>
      model.costTier !== undefined ||
      model.qualityTier !== undefined ||
      modelCapabilities(model).length > 0,
  );

  if (hasMetadata) {
    const ranked = [...pool].sort((a, b) => {
      if (autoMode === 'auto:max') {
        const qualityDiff = qualityRank(b) - qualityRank(a);
        if (qualityDiff) return qualityDiff;
        const capDiff = capabilityScore(b, role) - capabilityScore(a, role);
        if (capDiff) return capDiff;
        const patternDiff = patternBonus(b, role) - patternBonus(a, role);
        if (patternDiff) return patternDiff;
        return compareCost(a, b);
      }
      if (autoMode === 'auto:efficient') {
        // Cost-first among models that clear the role floor.
        const costDiff = compareCost(a, b);
        if (costDiff) return costDiff;
        const capDiff = capabilityScore(b, role) - capabilityScore(a, role);
        if (capDiff) return capDiff;
        const qualityDiff = qualityRank(b) - qualityRank(a);
        if (qualityDiff) return qualityDiff;
        return patternBonus(b, role) - patternBonus(a, role);
      }
      // Regular: balanced value — prefer role-fit workhorses over bare-floor cheap
      // models, without leaping straight to the priciest frontier tier.
      const valueDiff = regularValueScore(b, role) - regularValueScore(a, role);
      if (valueDiff) return valueDiff;
      return compareCost(a, b);
    });
    const pick = ranked[0];
    return {
      model: pick,
      via: 'metadata',
      preferredMissing: preferredMissingNote(role, catalog, settings, overrideId),
    };
  }

  const patterned = matchRoleModel(role, eligible, undefined);
  if (patterned) {
    return {
      model: patterned,
      via: 'pattern',
      preferredMissing: preferredMissingNote(role, catalog, settings, overrideId),
    };
  }
  return {
    model: eligible[0],
    via: 'fallback',
    preferredMissing: preferredMissingNote(role, catalog, settings, overrideId) ?? overrideId,
  };
}

function preferredMissingNote(
  role: ModelRole,
  catalog: AvailableModel[],
  settings: AutoSettings,
  overrideId?: string,
): string | undefined {
  if (overrideId && !resolveEligibleCatalog(catalog, settings).some((model) => model.id === overrideId)) {
    const labeled = catalog.find((model) => model.id === overrideId);
    return labeled ? `${labeled.label} unavailable` : `${overrideId} unavailable`;
  }
  const preferredAny = ROLE_FAMILY_PATTERNS[role]
    .map((pattern) =>
      catalog.find((model) => !isPrismModel(model) && pattern.test(modelHaystack(model))),
    )
    .find(Boolean);
  if (preferredAny && settings.enabledModels[preferredAny.id] === false) {
    return `${preferredAny.label} disabled in settings`;
  }
  return undefined;
}

export function resolveRoleModel(
  role: ModelRole,
  catalog: AvailableModel[],
  settings: AutoSettings,
  autoMode: AutoPickMode = 'auto',
): AvailableModel | undefined {
  return selectModelForRole(role, catalog, settings, autoMode)?.model;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstText(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && Boolean(value.trim()))?.trim();
}

function textList(...values: unknown[]): string[] {
  for (const value of values) {
    if (Array.isArray(value)) {
      const items = value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()));
      if (items.length) return items.map((item) => item.trim());
    }
    if (typeof value === 'string' && value.trim()) {
      return value.split(/[,;|]/).map((item) => item.trim()).filter(Boolean);
    }
  }
  return [];
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (value === null || value === undefined || value === '') {
      continue;
    }
    const number = typeof value === 'number' ? value : Number(value);
    if (Number.isFinite(number) && number >= 0) {
      return number;
    }
  }
  return undefined;
}

function inferProvider(modelName: string, declared?: string): string {
  if (declared) {
    return declared;
  }
  const name = modelName.toLowerCase();
  if (/claude|anthropic/.test(name)) return 'Anthropic';
  if (/gemini|google|vertex/.test(name)) return 'Google';
  if (/gpt|openai/.test(name)) return 'OpenAI';
  if (/grok|xai/.test(name)) return 'xAI';
  if (/kimi|moonshot/.test(name)) return 'Moonshot AI';
  if (/deepseek/.test(name)) return 'DeepSeek';
  if (/glm|zhipu/.test(name)) return 'Zhipu AI';
  if (/qwen|alibaba/.test(name)) return 'Alibaba';
  if (/prism/.test(name)) return 'Augment Prism';
  return 'Provider not listed';
}

function inferCostTier(modelName: string): 'lower' | 'balanced' | 'higher' {
  const name = modelName.toLowerCase();
  if (/haiku|flash|nano|mini|luna|terra|economy|lite|small/.test(name)) return 'lower';
  if (/fable|opus|mythos|astra|gpt\s*-?5\.5|gpt\s*-?6\.2|gemini\s*4\s*(carbon|argon|neon)/.test(name)) return 'higher';
  return 'balanced';
}

function inferBestFor(modelName: string, declared?: string): string {
  if (declared) {
    return declared;
  }
  const name = modelName.toLowerCase();
  if (/grok/.test(name)) {
    return 'Strong general coding, debugging, and agent work at a comparatively moderate model cost.';
  }
  if (/haiku|flash|nano|mini|luna|terra|economy|lite|small/.test(name)) {
    return 'Quick answers, focused debugging, and small edits.';
  }
  if (/fable|opus|mythos|astra|gpt\s*-?5\.5|gpt\s*-?6\.2/.test(name)) {
    return 'Deep reasoning, architecture, difficult debugging, and long-running changes.';
  }
  if (/sonnet|gpt|gemini|grok|kimi|deepseek|glm|qwen/.test(name)) {
    return 'Everyday coding, iterative fixes, and multi-step work.';
  }
  return 'General coding and conversation; model details were not supplied by the account catalog.';
}

function inferQualityTier(modelName: string): 'general' | 'strong' | 'frontier' | undefined {
  const name = modelName.toLowerCase();
  if (/fable|opus|mythos|astra|gemini\s*4\s*(carbon|argon|neon)|gpt\s*-?6\.2\s*sol|gpt\s*-?5\.5/.test(name)) return 'frontier';
  if (/sonnet|grok|gpt|gemini|kimi|deepseek|glm|qwen/.test(name)) return 'strong';
  if (/haiku|flash|nano|mini|luna|terra|lite|small/.test(name)) return 'general';
  return undefined;
}

function inferCapabilities(modelName: string): string[] {
  const name = modelName.toLowerCase();
  if (/grok/.test(name)) return ['coding', 'debugging', 'agentic-work', 'efficient-general'];
  if (/gemini/.test(name)) return ['vision', 'multimodal', 'coding', 'reasoning', 'general'];
  if (/fable|opus|mythos|astra|gpt\s*-?6\.2\s*sol/.test(name)) {
    return ['coding', 'reasoning', 'architecture', 'long-horizon'];
  }
  if (/sonnet|gpt|kimi|deepseek|glm|qwen/.test(name)) return ['coding', 'reasoning', 'general'];
  if (/haiku|flash|nano|mini|luna|terra|lite|small/.test(name)) return ['fast', 'routine-coding', 'focused-edits'];
  return [];
}

export function normalizeAvailableModel(value: unknown): AvailableModel | undefined {
  const row = asRecord(value);
  if (!row) return undefined;
  const id = firstText(row.id, row.modelId, row.name);
  if (!id) return undefined;
  const label = firstText(row.displayName, row.label, row.name, row.shortName) ?? id;
  const pricing = asRecord(row.pricing) ?? asRecord(row.prices) ?? {};
  const declaredProvider = firstText(row.provider, row.providerName, row.vendor, row.providerDisplayName, row.publisher);
  const rawCapabilities = textList(row.capabilities, row.strengths, row.features, row.tags);
  const description = firstText(
    row.bestFor,
    row.description,
    row.summary,
    row.useCases,
    row.recommendedFor,
    typeof row.capabilities === 'string' ? row.capabilities : undefined,
  );
  const inputPricePerMillion = firstNumber(
    row.inputPricePerMillionUsd,
    row.inputCostPerMillionUsd,
    row.inputPricePerMillion,
    pricing.inputPricePerMillionUsd,
    pricing.inputCostPerMillionUsd,
    pricing.inputPricePerMillion,
  );
  const outputPricePerMillion = firstNumber(
    row.outputPricePerMillionUsd,
    row.outputCostPerMillionUsd,
    row.outputPricePerMillion,
    pricing.outputPricePerMillionUsd,
    pricing.outputCostPerMillionUsd,
    pricing.outputPricePerMillion,
  );
  const declaredTier = firstText(row.costTier, row.priceTier, row.relativeCost)?.toLowerCase();
  const costTier = declaredTier === 'lower' || declaredTier === 'low' || declaredTier === 'economy'
    ? 'lower'
    : declaredTier === 'higher' || declaredTier === 'high' || declaredTier === 'premium'
      ? 'higher'
      : declaredTier === 'balanced' || declaredTier === 'medium'
        ? 'balanced'
        : inferCostTier(`${id} ${label}`);
  const knownCapabilities = inferCapabilities(`${id} ${label}`);
  const capabilities = [...new Set([...rawCapabilities, ...knownCapabilities])];
  const profileSource =
    description || declaredProvider || rawCapabilities.length || inputPricePerMillion !== undefined
      ? 'account'
      : knownCapabilities.length
        ? 'curated'
        : 'unknown';
  return {
    id,
    label,
    isDefault: Boolean(row.isDefault),
    provider: inferProvider(`${id} ${label}`, declaredProvider),
    bestFor: inferBestFor(`${id} ${label}`, description),
    costTier,
    qualityTier: firstText(row.qualityTier, row.capabilityTier)?.toLowerCase() === 'frontier'
      ? 'frontier'
      : firstText(row.qualityTier, row.capabilityTier)?.toLowerCase() === 'strong'
        ? 'strong'
        : inferQualityTier(`${id} ${label}`),
    capabilities,
    profileSource,
    inputPricePerMillion,
    outputPricePerMillion,
  };
}

export function routeForFixedModel(
  model: AvailableModel | undefined,
  modelId: string,
  effort?: TurnModelRoute['effort'],
): TurnModelRoute {
  return {
    modelId,
    modelLabel: model?.label ?? modelId,
    provider: model?.provider ?? inferProvider(modelId),
    routeReason: 'Using the fixed model selected in the model picker.',
    ...(effort ? { effort } : {}),
  };
}

export { inferProvider };
