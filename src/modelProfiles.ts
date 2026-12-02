import type { ModelOption, TurnModelRoute } from './types';

export interface AvailableModel extends ModelOption {}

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
  if (/fable|opus|mythos|astra|gemini\s*4\s*(carbon|argon|neon)|gpt\s*-?6\.2\s*sol/.test(name)) {
    return ['coding', 'reasoning', 'architecture', 'long-horizon'];
  }
  if (/sonnet|gpt|gemini|kimi|deepseek|glm|qwen/.test(name)) return ['coding', 'reasoning', 'general'];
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

export function routeForFixedModel(model: AvailableModel | undefined, modelId: string): TurnModelRoute {
  return {
    modelId,
    modelLabel: model?.label ?? modelId,
    provider: model?.provider ?? inferProvider(modelId),
    routeReason: 'Using the fixed model selected in the model picker.',
  };
}
