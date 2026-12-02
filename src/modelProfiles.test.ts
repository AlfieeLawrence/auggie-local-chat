import assert from 'node:assert/strict';
import {
  matchRoleModel,
  resolveEligibleCatalog,
  resolveRoleModel,
  type AvailableModel,
} from './modelProfiles';
import { routeForTurn } from './autoRouter';
import { DEFAULT_AUTO_SETTINGS, type AutoSettings } from './types';

const fullCatalog: AvailableModel[] = [
  { id: 'prism-claude', label: 'Prism Claude', provider: 'Augment Prism', qualityTier: 'strong' },
  { id: 'prism-gpt', label: 'Prism GPT', provider: 'Augment Prism', qualityTier: 'strong' },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', provider: 'OpenAI', qualityTier: 'general', costTier: 'lower' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', provider: 'OpenAI', qualityTier: 'frontier', costTier: 'higher' },
  { id: 'grok-4.7', label: 'Grok 4.7', provider: 'xAI', qualityTier: 'strong', costTier: 'balanced' },
  { id: 'gemini-4-argon', label: 'Gemini 4 Argon', provider: 'Google', qualityTier: 'frontier', costTier: 'higher' },
  { id: 'claude-sonnet-5.5', label: 'Claude Sonnet 5.5', provider: 'Anthropic', qualityTier: 'strong', costTier: 'balanced' },
  { id: 'claude-opus-5.5', label: 'Claude Opus 5.5', provider: 'Anthropic', qualityTier: 'frontier', costTier: 'higher' },
];

function settings(partial: Partial<AutoSettings> = {}): AutoSettings {
  return {
    ...DEFAULT_AUTO_SETTINGS,
    enabledModels: { ...(partial.enabledModels ?? {}) },
    roleOverrides: { ...(partial.roleOverrides ?? {}) },
    ...partial,
  };
}

// T1.1 — Prism Filtering
{
  const eligible = resolveEligibleCatalog(fullCatalog, settings());
  assert.ok(eligible.every((model) => !/prism/i.test(`${model.id} ${model.label}`)));
  assert.equal(eligible.some((model) => model.id.startsWith('prism')), false);
  console.log('T1.1 Prism Filtering: PASS');
}

// T1.2 — Org Restriction / Graceful Fallback (no grok)
{
  const withoutGrok = fullCatalog.filter((model) => model.id !== 'grok-4.7');
  const coding = resolveRoleModel('coding', withoutGrok, settings());
  assert.ok(coding);
  assert.equal(coding!.id, 'claude-sonnet-5.5');
  console.log('T1.2 Org Restriction Fallback: PASS');
}

// T1.3 — enabledModels Exclusion
{
  const cfg = settings({ enabledModels: { 'claude-opus-5.5': false } });
  const eligible = resolveEligibleCatalog(fullCatalog, cfg);
  assert.equal(eligible.some((model) => model.id === 'claude-opus-5.5'), false);
  assert.ok(fullCatalog.some((model) => model.id === 'claude-opus-5.5'));
  console.log('T1.3 enabledModels Exclusion: PASS');
}

// T1.4 — All preferred research models disabled
{
  const cfg = settings({
    enabledModels: {
      'gemini-4-argon': false,
    },
  });
  const research = resolveRoleModel('research', fullCatalog, cfg);
  assert.ok(research);
  assert.notEqual(research!.id, 'gemini-4-argon');
  assert.ok(['claude-opus-5.5', 'gpt-6.2-sol', 'claude-sonnet-5.5', 'grok-4.7'].includes(research!.id));
  console.log('T1.4 Research Fallback: PASS');
}

// T1.5 — All models disabled guard
{
  const enabledModels: Record<string, boolean> = {};
  for (const model of fullCatalog) {
    enabledModels[model.id] = false;
  }
  const route = routeForTurn({
    prompt: 'hello',
    attachments: [],
    appMode: 'interactive',
    selection: 'auto',
    thinkingEffort: 'medium',
    catalog: fullCatalog,
    settings: settings({ enabledModels }),
  });
  assert.equal(route.blocked, true);
  assert.equal(route.modelId, '');
  assert.match(
    route.routeReason ?? '',
    /All Auto models are disabled in Settings/i,
  );
  console.log('T1.5 All Models Disabled Guard: PASS');
}

// T1.6 — roleOverrides Pinning
{
  const cfg = settings({ roleOverrides: { planning: 'claude-sonnet-5.5' } });
  const planning = resolveRoleModel('planning', fullCatalog, cfg);
  assert.equal(planning?.id, 'claude-sonnet-5.5');
  const route = routeForTurn({
    prompt: 'Draft an architecture plan',
    attachments: [],
    appMode: 'plan',
    selection: 'auto',
    thinkingEffort: 'medium',
    catalog: fullCatalog,
    settings: cfg,
  });
  assert.equal(route.modelId, 'claude-sonnet-5.5');
  console.log('T1.6 roleOverrides Pinning: PASS');
}

// T1.7 — Stale Override Fallback
{
  const cfg = settings({
    roleOverrides: { coding: 'missing-model-id' },
    enabledModels: { 'grok-4.7': false },
  });
  // Stale pin ignored; grok disabled → sonnet
  const coding = matchRoleModel(
    'coding',
    resolveEligibleCatalog(fullCatalog, cfg),
    cfg.roleOverrides.coding,
  );
  assert.ok(coding);
  assert.notEqual(coding!.id, 'missing-model-id');
  assert.equal(coding!.id, 'claude-sonnet-5.5');
  console.log('T1.7 Stale Override Fallback: PASS');
}

console.log('modelProfiles.test.ts: all assertions passed');
