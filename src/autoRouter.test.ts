import assert from 'node:assert/strict';
import {
  getNextEscalationStep,
  isAutoSelection,
  isRationalePrompt,
  routeForSubtask,
  routeForTurn,
  shouldAutoEscalate,
} from './autoRouter';
import { blendedPricePerMillion, selectModelForRole } from './modelProfiles';
import type { AvailableModel } from './modelProfiles';
import { DEFAULT_AUTO_SETTINGS, type AutoSettings, type TurnModelRoute } from './types';

const catalog: AvailableModel[] = [
  { id: 'prism-claude', label: 'Prism Claude', provider: 'Augment Prism', qualityTier: 'strong' },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', provider: 'OpenAI', qualityTier: 'general', costTier: 'lower' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', provider: 'OpenAI', qualityTier: 'frontier', costTier: 'higher' },
  { id: 'grok-4.7', label: 'Grok 4.7', provider: 'xAI', qualityTier: 'strong', costTier: 'balanced' },
  { id: 'gemini-4-argon', label: 'Gemini 4 Argon', provider: 'Google', qualityTier: 'frontier', costTier: 'higher' },
  { id: 'claude-sonnet-5.5', label: 'Claude Sonnet 5.5', provider: 'Anthropic', qualityTier: 'strong', costTier: 'balanced' },
  { id: 'claude-opus-5.5', label: 'Claude Opus 5.5', provider: 'Anthropic', qualityTier: 'frontier', costTier: 'higher' },
  { id: 'haiku4.5', label: 'Haiku 4.5', provider: 'Anthropic', qualityTier: 'general', costTier: 'lower' },
];

function settings(partial: Partial<AutoSettings> = {}): AutoSettings {
  return {
    ...DEFAULT_AUTO_SETTINGS,
    enabledModels: { ...(partial.enabledModels ?? {}) },
    roleOverrides: { ...(partial.roleOverrides ?? {}) },
    ...partial,
  };
}

function baseInput(partial: Partial<Parameters<typeof routeForTurn>[0]> = {}) {
  return {
    prompt: 'Add a unit test for the login form',
    attachments: [] as Parameters<typeof routeForTurn>[0]['attachments'],
    appMode: 'interactive' as const,
    selection: 'auto',
    thinkingEffort: 'medium' as const,
    catalog,
    settings: settings(),
    ...partial,
  };
}

function assertAutoShape(route: TurnModelRoute): void {
  assert.ok(route.modelId);
  assert.ok(route.modelLabel);
  assert.ok(route.provider);
  assert.ok(route.effort);
  assert.ok((route.routeReason ?? '').trim().length > 0);
}

assert.equal(isAutoSelection('auto'), true);
assert.equal(isAutoSelection('auto:efficient'), true);
assert.equal(isAutoSelection('auto:max'), true);
assert.equal(isAutoSelection('grok-4.7'), false);
// Saved defaultModel "auto" remains a valid Auto Regular selection (no remapping/breakage).
{
  const route = routeForTurn(baseInput({ selection: 'auto' }));
  assert.equal(route.autoMode, 'auto');
  assert.ok(route.modelId && route.modelId !== 'auto');
  console.log('T0 Saved defaultModel=auto → Auto Regular: PASS');
}

// T2.1 — Image / Screenshot
{
  const route = routeForTurn(
    baseInput({
      appMode: 'plan',
      attachments: [{ type: 'file', label: 'Screenshot.png', path: 'C:/tmp/shot.png' }],
    }),
  );
  assert.equal(route.role, 'research');
  assert.equal(route.modelId, 'gemini-4-argon');
  assertAutoShape(route);
  console.log('T2.1 Image Attachment: PASS');
}

// T2.2 — plan mode
{
  const balanced = routeForTurn(baseInput({ appMode: 'plan', selection: 'auto' }));
  assert.equal(balanced.role, 'planning');
  // Regular prefers role-fit planning workhorses (Sol / Sonnet), not triage tiers.
  assert.ok(balanced.modelId === 'gpt-6.2-sol' || balanced.modelId === 'claude-sonnet-5.5');
  assert.equal(balanced.effort, 'medium');
  const max = routeForTurn(baseInput({ appMode: 'plan', selection: 'auto:max' }));
  assert.equal(max.role, 'planning');
  assert.equal(max.modelId, 'gpt-6.2-sol');
  assert.equal(max.effort, 'high');
  const efficient = routeForTurn(baseInput({ appMode: 'plan', selection: 'auto:efficient' }));
  assert.equal(efficient.role, 'planning');
  // Efficient stays cheaper when a lower-cost planner clears the floor.
  assert.ok(efficient.modelId === 'claude-sonnet-5.5' || efficient.modelId === 'gpt-6.2-sol');
  console.log('T2.2 Plan Mode: PASS');
}

// T2.3 — debug mode
{
  const balanced = routeForTurn(baseInput({ appMode: 'debug', selection: 'auto' }));
  assert.equal(balanced.role, 'heavy');
  assert.ok(balanced.modelId === 'claude-sonnet-5.5' || balanced.modelId === 'claude-opus-5.5');
  assert.equal(balanced.effort, 'medium');
  const max = routeForTurn(baseInput({ appMode: 'debug', selection: 'auto:max' }));
  assert.equal(max.effort, 'high');
  console.log('T2.3 Debug Mode: PASS');
}

// T2.4 — ask / explain
{
  const ask = routeForTurn(baseInput({ appMode: 'ask', prompt: 'What does this helper do?' }));
  assert.equal(ask.role, 'triage');
  assert.ok(ask.modelId === 'gpt-6-luna' || ask.modelId === 'haiku4.5');
  assert.equal(ask.effort, 'low');
  const explain = routeForTurn(baseInput({ prompt: '/explain the login flow', appMode: 'interactive' }));
  assert.equal(explain.role, 'triage');
  console.log('T2.4 Ask / Explain: PASS');
}

// T2.5 — Why rationale
{
  assert.equal(isRationalePrompt('Why did we use a CTE here?'), true);
  assert.equal(isRationalePrompt('Why did you change auth.ts?'), true);
  const route = routeForTurn(baseInput({ prompt: 'Why did we use a CTE here?', appMode: 'interactive' }));
  assert.equal(route.role, 'triage');
  assert.match(route.routeReason ?? '', /Quick Q&A.*state\.md/i);
  console.log('T2.5 Why Rationale: PASS');
}

// T2.6 — Standard coding
{
  const fix = routeForTurn(baseInput({ prompt: '/fix the null check', selection: 'auto' }));
  assert.equal(fix.role, 'coding');
  assert.equal(fix.modelId, 'grok-4.7');
  assert.ok(fix.effort === 'low' || fix.effort === 'medium');
  const max = routeForTurn(baseInput({ prompt: '/fix the null check', selection: 'auto:max' }));
  assert.ok(max.role === 'coding' || max.role === 'heavy');
  assert.ok(max.effort === 'high' || max.effort === 'medium');
  console.log('T2.6 Standard Coding: PASS');
}

// T2.7 — High complexity
{
  const auto = routeForTurn(
    baseInput({
      prompt: 'Please architect a secure refactor for this race condition',
      selection: 'auto',
    }),
  );
  assert.ok(auto.role === 'coding' || auto.role === 'heavy');
  assert.ok(auto.effort === 'high' || auto.effort === 'medium');
  const max = routeForTurn(
    baseInput({
      prompt: 'Please architect a secure refactor for this race condition',
      selection: 'auto:max',
    }),
  );
  assert.equal(max.role, 'heavy');
  assert.equal(max.effort, 'high');
  const manyFiles = routeForTurn(
    baseInput({
      prompt: 'Update these modules together',
      attachments: [
        { type: 'file', label: 'a.ts', path: '/a.ts' },
        { type: 'file', label: 'b.ts', path: '/b.ts' },
        { type: 'folder', label: 'c', path: '/c' },
        { type: 'pinned', label: 'd.ts', path: '/d.ts' },
      ],
    }),
  );
  assert.ok(manyFiles.role === 'coding' || manyFiles.role === 'heavy');
  console.log('T2.7 High Complexity: PASS');
}

// T2.8 — Fixed passthrough
{
  const route = routeForTurn(baseInput({ selection: 'grok-4.7', thinkingEffort: 'high' }));
  assert.equal(route.modelId, 'grok-4.7');
  assert.equal(route.effort, 'high');
  assert.match(route.routeReason ?? '', /fixed model/i);
  assert.equal(route.autoMode, undefined);
  console.log('T2.8 Fixed Passthrough: PASS');
}

// T2.9 — routeReason always populated
{
  for (const selection of ['auto', 'auto:max'] as const) {
    const route = routeForTurn(baseInput({ selection }));
    assertAutoShape(route);
  }
  console.log('T2.9 Route Shape: PASS');
}

function priorMemory(
  route: TurnModelRoute,
  partial: Partial<{ completedAt: number; appMode: 'interactive' | 'plan' | 'ask' | 'debug' | 'autopilot'; sessionId: string; autoMode: 'auto' | 'auto:max' }> = {},
) {
  return {
    route,
    completedAt: Date.now(),
    appMode: 'interactive' as const,
    sessionId: 'session-a',
    autoMode: (route.autoMode ?? 'auto') as 'auto' | 'auto:max',
    ...partial,
  };
}

// T3.1 — Sticky short follow-up
{
  const priorRoute = routeForTurn(baseInput());
  const sticky = routeForTurn(
    baseInput({
      prompt: 'yes, do that',
      sessionId: 'session-a',
      prior: priorMemory(priorRoute),
    }),
  );
  assert.equal(sticky.modelId, 'grok-4.7');
  assert.match(sticky.routeReason ?? '', /Cache-sticky/);
  console.log('T3.1 Sticky Follow-Up: PASS');
}

// T3.2 — Expired window
{
  const priorRoute = routeForTurn(baseInput());
  const next = routeForTurn(
    baseInput({
      prompt: 'yes, do that',
      sessionId: 'session-a',
      prior: priorMemory(priorRoute, { completedAt: Date.now() - 6 * 60 * 1000 }),
    }),
  );
  assert.notEqual(next.routeReason, 'Cache-sticky follow-up');
  console.log('T3.2 Expired Stickiness: PASS');
}

// T3.3 — Mode change breaks stickiness
{
  const priorRoute = routeForTurn(baseInput());
  const next = routeForTurn(
    baseInput({
      prompt: 'yes, do that',
      appMode: 'plan',
      sessionId: 'session-a',
      prior: priorMemory(priorRoute),
    }),
  );
  assert.equal(next.role, 'planning');
  assert.notEqual(next.routeReason, 'Cache-sticky follow-up');
  console.log('T3.3 Mode Change Stickiness: PASS');
}

// T3.4 — New attachments break stickiness
{
  const priorRoute = routeForTurn(baseInput());
  const next = routeForTurn(
    baseInput({
      prompt: 'check these',
      sessionId: 'session-a',
      prior: priorMemory(priorRoute),
      attachments: [
        { type: 'file', label: 'a.ts', path: '/a.ts' },
        { type: 'file', label: 'b.ts', path: '/b.ts' },
        { type: 'file', label: 'c.ts', path: '/c.ts' },
        { type: 'file', label: 'd.ts', path: '/d.ts' },
      ],
    }),
  );
  assert.notEqual(next.routeReason, 'Cache-sticky follow-up');
  const shot = routeForTurn(
    baseInput({
      prompt: 'check these',
      sessionId: 'session-a',
      prior: priorMemory(priorRoute),
      attachments: [{ type: 'file', label: 'shot.png', path: '/shot.png' }],
    }),
  );
  assert.equal(shot.role, 'research');
  console.log('T3.4 Attachment Stickiness Break: PASS');
}

// T3.5 — Scoped stickiness: autoMode / sessionId
{
  const priorRoute = routeForTurn(baseInput({ selection: 'auto' }));
  const modeBreak = routeForTurn(
    baseInput({
      prompt: 'yes, do that',
      selection: 'auto:max',
      sessionId: 'session-a',
      prior: priorMemory(priorRoute, { autoMode: 'auto' }),
    }),
  );
  assert.notEqual(modeBreak.routeReason, 'Cache-sticky follow-up');
  const sessionBreak = routeForTurn(
    baseInput({
      prompt: 'yes, do that',
      selection: 'auto',
      sessionId: 'session-b',
      prior: priorMemory(priorRoute, { sessionId: 'session-a', autoMode: 'auto' }),
    }),
  );
  assert.notEqual(sessionBreak.routeReason, 'Cache-sticky follow-up');
  console.log('T3.5 Scoped Stickiness: PASS');
}

// T4.1 — Effort bump
{
  const current: TurnModelRoute = {
    modelId: 'grok-4.7',
    modelLabel: 'Grok 4.7',
    provider: 'xAI',
    effort: 'low',
    autoMode: 'auto',
    role: 'coding',
    routeReason: 'test',
  };
  const mid = getNextEscalationStep({
    current,
    catalog,
    settings: settings({ bumpEffortFirst: true, escalationPolicy: 'notify' }),
    reason: 'retry',
  });
  assert.equal(mid?.modelId, 'grok-4.7');
  assert.equal(mid?.effort, 'medium');
  const high = getNextEscalationStep({
    current: { ...current, effort: 'medium' },
    catalog,
    settings: settings({ bumpEffortFirst: true }),
    reason: 'retry',
  });
  assert.equal(high?.modelId, 'grok-4.7');
  assert.equal(high?.effort, 'high');
  console.log('T4.1 Effort Bump: PASS');
}

// T4.2 — Model upgrade
{
  const current: TurnModelRoute = {
    modelId: 'grok-4.7',
    modelLabel: 'Grok 4.7',
    provider: 'xAI',
    effort: 'high',
    autoMode: 'auto',
    role: 'coding',
    routeReason: 'test',
  };
  const step1 = getNextEscalationStep({
    current,
    catalog,
    settings: settings({ bumpEffortFirst: true }),
    reason: 'retry',
  });
  assert.equal(step1?.modelId, 'claude-sonnet-5.5');
  assert.equal(step1?.effort, 'high');
  const step2 = getNextEscalationStep({
    current: { ...step1!, role: 'heavy' },
    catalog,
    settings: settings({ bumpEffortFirst: true }),
    reason: 'retry',
  });
  assert.equal(step2?.modelId, 'claude-opus-5.5');
  console.log('T4.2 Model Upgrade: PASS');
}

// T4.3 — bumpEffortFirst false
{
  const current: TurnModelRoute = {
    modelId: 'grok-4.7',
    modelLabel: 'Grok 4.7',
    provider: 'xAI',
    effort: 'low',
    autoMode: 'auto',
    role: 'coding',
    routeReason: 'test',
  };
  const step = getNextEscalationStep({
    current,
    catalog,
    settings: settings({ bumpEffortFirst: false }),
    reason: 'retry',
  });
  assert.equal(step?.modelId, 'claude-sonnet-5.5');
  console.log('T4.3 Skip Effort Bump: PASS');
}

// T4.4 — Ceiling
{
  const current: TurnModelRoute = {
    modelId: 'claude-opus-5.5',
    modelLabel: 'Claude Opus 5.5',
    provider: 'Anthropic',
    effort: 'high',
    autoMode: 'auto',
    role: 'heavy',
    routeReason: 'test',
  };
  const step = getNextEscalationStep({
    current,
    catalog,
    settings: settings({ bumpEffortFirst: true }),
    reason: 'retry',
  });
  assert.equal(step, undefined);
  console.log('T4.4 Ceiling: PASS');
}

// T4.5 — Policy enforcement
{
  const current: TurnModelRoute = {
    modelId: 'grok-4.7',
    modelLabel: 'Grok 4.7',
    provider: 'xAI',
    effort: 'high',
    autoMode: 'auto',
    role: 'coding',
    routeReason: 'test',
  };
  assert.equal(
    getNextEscalationStep({
      current,
      catalog,
      settings: settings({ escalationPolicy: 'off' }),
      reason: 'retry',
    }),
    undefined,
  );
  const manual = getNextEscalationStep({
    current,
    catalog,
    settings: settings({ escalationPolicy: 'off', bumpEffortFirst: false }),
    reason: 'manual retry',
    isManual: true,
  });
  assert.ok(manual);
  assert.notEqual(manual!.modelId, 'grok-4.7');
  assert.equal(manual!.requiresConfirmation, false);
  const confirm = getNextEscalationStep({
    current,
    catalog,
    settings: settings({ escalationPolicy: 'confirm' }),
    reason: 'retry',
  });
  assert.equal(confirm?.requiresConfirmation, true);
  const notify = getNextEscalationStep({
    current,
    catalog,
    settings: settings({ escalationPolicy: 'notify' }),
    reason: 'retry',
  });
  assert.equal(notify?.requiresConfirmation, false);
  console.log('T4.5 Policy Enforcement: PASS');
}

// T4.6 — Escalation respects enabledModels
{
  const current: TurnModelRoute = {
    modelId: 'grok-4.7',
    modelLabel: 'Grok 4.7',
    provider: 'xAI',
    effort: 'high',
    autoMode: 'auto',
    role: 'coding',
    routeReason: 'test',
  };
  const step = getNextEscalationStep({
    current,
    catalog,
    settings: settings({ enabledModels: { 'claude-sonnet-5.5': false } }),
    reason: 'retry',
  });
  assert.ok(step);
  assert.notEqual(step!.modelId, 'claude-sonnet-5.5');
  console.log('T4.6 Escalation enabledModels: PASS');
}

// T5.1 — subtask auto
{
  const triage = routeForSubtask({
    title: 'Lookup',
    task: 'What does export X mean?',
    selection: 'auto',
    thinkingEffort: 'medium',
    catalog,
    settings: settings({ subtaskPolicy: 'auto' }),
  });
  assert.ok(triage.role === 'triage' || triage.role === 'coding');
  const coding = routeForSubtask({
    title: 'Edit helper',
    task: '/fix the null check in one file',
    selection: 'auto',
    thinkingEffort: 'medium',
    catalog,
    settings: settings({ subtaskPolicy: 'auto' }),
  });
  assert.ok(coding.role === 'coding' || coding.role === 'heavy' || coding.role === 'triage');
  console.log('T5.1 Subtask Auto: PASS');
}

// T5.2 — inherit
{
  const parent = routeForTurn(baseInput({ selection: 'auto:max', appMode: 'debug' }));
  const sub = routeForSubtask({
    title: 'Lint',
    task: 'Fix lint',
    selection: 'auto',
    thinkingEffort: 'medium',
    catalog,
    settings: settings({ subtaskPolicy: 'inherit' }),
    parentRoute: parent,
  });
  assert.equal(sub.modelId, parent.modelId);
  assert.equal(sub.effort, parent.effort);
  console.log('T5.2 Subtask Inherit: PASS');
}

// T5.3 — triage policy
{
  const parent = routeForTurn(baseInput({ appMode: 'debug', selection: 'auto:max' }));
  const sub = routeForSubtask({
    title: 'Note',
    task: 'Summarize',
    selection: 'auto',
    thinkingEffort: 'medium',
    catalog,
    settings: settings({ subtaskPolicy: 'triage' }),
    parentRoute: parent,
  });
  assert.equal(sub.role, 'triage');
  console.log('T5.3 Subtask Triage: PASS');
}

// T5.4 — Fixed parent
{
  const sub = routeForSubtask({
    title: 'Work',
    task: 'Edit a file',
    selection: 'grok-4.7',
    thinkingEffort: 'high',
    catalog,
    settings: settings({ subtaskPolicy: 'inherit' }),
    parentRoute: {
      modelId: 'grok-4.7',
      modelLabel: 'Grok 4.7',
      provider: 'xAI',
      effort: 'high',
      routeReason: 'fixed',
    },
  });
  assert.equal(sub.modelId, 'grok-4.7');
  console.log('T5.4 Fixed Parent Subtask: PASS');
}

// T6.1 — Metadata-first scoring for unknown model ids
{
  const withAcme: AvailableModel[] = [
    ...catalog,
    {
      id: 'acme-coder-9',
      label: 'Acme Coder 9',
      provider: 'Acme',
      qualityTier: 'strong',
      costTier: 'lower',
      inputPricePerMillion: 0.4,
      outputPricePerMillion: 1.2,
      capabilities: ['coding', 'debugging', 'agentic-work', 'efficient-general'],
    },
  ];
  // Efficient is cost-first — unknown cheap model wins without a name regex.
  const picked = selectModelForRole('coding', withAcme, settings(), 'auto:efficient');
  assert.equal(picked?.model.id, 'acme-coder-9');
  const route = routeForTurn(
    baseInput({ catalog: withAcme, selection: 'auto:efficient', prompt: '/fix the null check' }),
  );
  assert.equal(route.modelId, 'acme-coder-9');
  console.log('T6.1 Metadata-First Unknown Model: PASS');
}

// T6.2 — auto:max picks higher quality than auto for coding
{
  const auto = routeForTurn(baseInput({ selection: 'auto', prompt: '/fix the null check' }));
  const max = routeForTurn(baseInput({ selection: 'auto:max', prompt: '/fix the null check' }));
  assert.equal(auto.modelId, 'grok-4.7');
  assert.notEqual(max.modelId, auto.modelId);
  const autoQuality = catalog.find((model) => model.id === auto.modelId)?.qualityTier;
  const maxQuality = catalog.find((model) => model.id === max.modelId)?.qualityTier;
  const rank = (tier?: string) => (tier === 'frontier' ? 3 : tier === 'strong' ? 2 : 1);
  assert.ok(rank(maxQuality) >= rank(autoQuality));
  console.log('T6.2 auto:max vs auto Quality: PASS');
}

// T6.3 — Permission denial / cancel never escalate
{
  assert.equal(
    shouldAutoEscalate({ isAuto: true, toolErrors: 3, wasCancelled: false, wasPermissionDenied: true }),
    false,
  );
  assert.equal(
    shouldAutoEscalate({ isAuto: true, toolErrors: 3, wasCancelled: true, wasPermissionDenied: false }),
    false,
  );
  assert.equal(
    shouldAutoEscalate({ isAuto: true, toolErrors: 2, wasCancelled: false, wasPermissionDenied: false }),
    true,
  );
  console.log('T6.3 Permission Denial Guard: PASS');
}

// T6.4 — Fallback reason text when preferred disabled
{
  const route = routeForTurn(
    baseInput({
      prompt: '/fix the null check',
      settings: settings({ enabledModels: { 'grok-4.7': false } }),
    }),
  );
  assert.notEqual(route.modelId, 'grok-4.7');
  assert.match(route.routeReason ?? '', /fallback \(.*disabled in settings\)/i);
  console.log('T6.4 Fallback Reason Text: PASS');
}

// T6.5 — Blended cost weights output (~0.25 in + 0.75 out)
{
  const grokPriced: AvailableModel = {
    id: 'grok-4.7',
    label: 'Grok 4.7',
    provider: 'xAI',
    qualityTier: 'strong',
    costTier: 'balanced',
    inputPricePerMillion: 2.8,
    outputPricePerMillion: 8.4,
    capabilities: ['coding', 'debugging', 'agentic-work', 'efficient-general'],
  };
  const sonnetPriced: AvailableModel = {
    id: 'claude-sonnet-5.5',
    label: 'Claude Sonnet 5.5',
    provider: 'Anthropic',
    qualityTier: 'strong',
    costTier: 'balanced',
    inputPricePerMillion: 2.8,
    outputPricePerMillion: 14,
    capabilities: ['coding', 'reasoning', 'general'],
  };
  assert.ok((blendedPricePerMillion(grokPriced) ?? 99) < (blendedPricePerMillion(sonnetPriced) ?? 0));
  const picked = selectModelForRole(
    'coding',
    [sonnetPriced, grokPriced],
    settings(),
    'auto:efficient',
  );
  assert.equal(picked?.model.id, 'grok-4.7');
  console.log('T6.5 Output-Weighted Pricing: PASS');
}

// T6.6 — Auto Efficient coding floor excludes triage-tier models
{
  const coding = selectModelForRole('coding', catalog, settings(), 'auto:efficient');
  assert.ok(coding);
  assert.notEqual(coding!.model.id, 'gpt-6-luna');
  assert.notEqual(coding!.model.id, 'haiku4.5');
  assert.ok((coding!.model.qualityTier === 'strong' || coding!.model.qualityTier === 'frontier'));
  const multi = routeForTurn(
    baseInput({
      selection: 'auto:efficient',
      prompt: 'Refactor these modules together carefully',
      attachments: [
        { type: 'file', label: 'a.ts', path: '/a.ts' },
        { type: 'file', label: 'b.ts', path: '/b.ts' },
        { type: 'file', label: 'c.ts', path: '/c.ts' },
        { type: 'pinned', label: 'd.ts', path: '/d.ts' },
      ],
    }),
  );
  assert.ok(multi.role === 'coding' || multi.role === 'heavy');
  assert.notEqual(multi.modelId, 'gpt-6-luna');
  assert.notEqual(multi.modelId, 'haiku4.5');
  const debug = routeForTurn(baseInput({ selection: 'auto:efficient', appMode: 'debug' }));
  assert.equal(debug.role, 'heavy');
  assert.notEqual(debug.modelId, 'gpt-6-luna');
  console.log('T6.6 Efficient Coding Quality Floor: PASS');
}

// T6.7 — Efficient vs Regular vs Max are genuinely distinct
{
  const splitCatalog: AvailableModel[] = [
    {
      id: 'budget-coder',
      label: 'Budget Coder',
      provider: 'Acme',
      qualityTier: 'strong',
      costTier: 'lower',
      inputPricePerMillion: 0.5,
      outputPricePerMillion: 1.5,
      capabilities: ['coding'],
    },
    {
      id: 'grok-4.7',
      label: 'Grok 4.7',
      provider: 'xAI',
      qualityTier: 'strong',
      costTier: 'balanced',
      inputPricePerMillion: 2.8,
      outputPricePerMillion: 8.4,
      capabilities: ['coding', 'debugging', 'agentic-work', 'efficient-general'],
    },
    {
      id: 'claude-opus-5.5',
      label: 'Claude Opus 5.5',
      provider: 'Anthropic',
      qualityTier: 'frontier',
      costTier: 'higher',
      inputPricePerMillion: 5,
      outputPricePerMillion: 25,
      capabilities: ['coding', 'reasoning', 'architecture', 'long-horizon'],
    },
  ];
  const efficient = selectModelForRole('coding', splitCatalog, settings(), 'auto:efficient');
  const regular = selectModelForRole('coding', splitCatalog, settings(), 'auto');
  const max = selectModelForRole('coding', splitCatalog, settings(), 'auto:max');
  assert.equal(efficient?.model.id, 'budget-coder');
  assert.equal(regular?.model.id, 'grok-4.7');
  assert.equal(max?.model.id, 'claude-opus-5.5');
  console.log('T6.7 Efficient vs Regular vs Max Distinct: PASS');
}

// T6.8 — Scoped permission denial helper (turn-specific)
{
  assert.equal(
    shouldAutoEscalate({
      isAuto: true,
      toolErrors: 3,
      wasCancelled: false,
      wasPermissionDenied: false,
    }),
    true,
  );
  // Denial on another turn must not poison this evaluation — callers pass per-turn flags only.
  assert.equal(
    shouldAutoEscalate({
      isAuto: true,
      toolErrors: 3,
      wasCancelled: false,
      wasPermissionDenied: true,
    }),
    false,
  );
  console.log('T6.8 Scoped Permission Denial Flags: PASS');
}

console.log('autoRouter.test.ts: all assertions passed');
