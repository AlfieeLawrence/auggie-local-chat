import {
  ROLE_FAMILY_PATTERNS,
  matchRoleModel,
  resolveEligibleCatalog,
  resolveRoleModel,
  routeForFixedModel,
  selectModelForRole,
  type AvailableModel,
} from './modelProfiles';
import type {
  AppMode,
  AutoMode,
  AutoSettings,
  AutoSubtaskPolicy,
  ContextAttachment,
  ModelRole,
  ThinkingEffort,
  TurnModelRoute,
} from './types';

const EFFORT_ORDER: ThinkingEffort[] = ['low', 'medium', 'high'];
const ESCALATION_ROLES: ModelRole[] = ['triage', 'coding', 'heavy'];
const STICKY_ROLES: ModelRole[] = ['coding', 'planning', 'heavy'];
const STICKY_WINDOW_MS = 5 * 60 * 1000;

const ROLE_REASON: Record<ModelRole, string> = {
  triage: 'Quick Q&A',
  coding: 'Routine coding, lower cost',
  planning: 'Architecture & planning',
  research: 'Image / visual research',
  heavy: 'Complex debugging',
};

export function isAutoSelection(modelId: string): modelId is AutoMode {
  return modelId === 'auto:efficient' || modelId === 'auto' || modelId === 'auto:max';
}

export function parseAutoMode(modelId: string): AutoMode | undefined {
  return isAutoSelection(modelId) ? modelId : undefined;
}

export interface PriorRouteMemory {
  route: TurnModelRoute;
  completedAt: number;
  appMode: AppMode;
  sessionId: string;
  autoMode: AutoMode;
}

export interface RouteForTurnInput {
  prompt: string;
  attachments: ContextAttachment[];
  appMode: AppMode;
  selection: string;
  thinkingEffort: ThinkingEffort;
  catalog: AvailableModel[];
  settings: AutoSettings;
  prior?: PriorRouteMemory;
  sessionId?: string;
  /** When true, prefer triage and mention state.md in the reason. */
  stateMdHint?: boolean;
}

function nextEffort(effort: ThinkingEffort): ThinkingEffort | undefined {
  const index = EFFORT_ORDER.indexOf(effort);
  if (index < 0 || index >= EFFORT_ORDER.length - 1) {
    return undefined;
  }
  return EFFORT_ORDER[index + 1];
}

function hasImageAttachment(attachments: ContextAttachment[]): boolean {
  return attachments.some((item) => /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(item.path) || /screenshot|image/i.test(item.label));
}

function attachmentComplexity(attachments: ContextAttachment[]): number {
  return attachments.filter((item) => item.type === 'file' || item.type === 'folder' || item.type === 'pinned').length;
}

function isHighComplexity(prompt: string, attachments: ContextAttachment[]): boolean {
  if (attachmentComplexity(attachments) >= 4) {
    return true;
  }
  return /\b(architect|refactor|race condition|security|stuck)\b/i.test(prompt);
}

function isTrivialPrompt(prompt: string, attachments: ContextAttachment[]): boolean {
  const trimmed = prompt.trim();
  if (attachments.length > 0) {
    return false;
  }
  if (trimmed.length > 80) {
    return false;
  }
  if (/^(yes|yep|ok|okay|sure|do it|go ahead|thanks|thank you)[.!]?$/i.test(trimmed)) {
    return true;
  }
  return trimmed.split(/\s+/).length <= 8 && !/\b(fix|implement|refactor|debug|build|test)\b/i.test(trimmed);
}

/** Detect "why / rationale" prompts that should inject state.md and use triage. */
export function isRationalePrompt(prompt: string): boolean {
  return /\b(why|rationale|reason|what changed|remind me|earlier)\b/i.test(prompt);
}

function qualityRank(model: AvailableModel): number {
  return model.qualityTier === 'frontier' ? 3 : model.qualityTier === 'strong' ? 2 : model.qualityTier === 'general' ? 1 : 0;
}

function isStickyFollowUp(
  prompt: string,
  attachments: ContextAttachment[],
  appMode: AppMode,
  autoMode: AutoMode,
  sessionId: string | undefined,
  prior?: PriorRouteMemory,
): boolean {
  if (!prior?.route.role || !STICKY_ROLES.includes(prior.route.role)) {
    return false;
  }
  if (Date.now() - prior.completedAt > STICKY_WINDOW_MS) {
    return false;
  }
  if (prior.appMode !== appMode) {
    return false;
  }
  if (prior.autoMode !== autoMode) {
    return false;
  }
  if (sessionId && prior.sessionId && prior.sessionId !== sessionId) {
    return false;
  }
  if (prompt.trim().length >= 120) {
    return false;
  }
  if (attachments.some((item) => item.type === 'file' || item.type === 'folder' || item.type === 'pinned')) {
    return false;
  }
  return true;
}

function formatReason(base: string, preferredMissing?: string): string {
  if (!preferredMissing) {
    return base;
  }
  return `${base} · fallback (${preferredMissing})`;
}

/** Guard used after turnEnd: never escalate on cancel / permission deny. */
export function shouldAutoEscalate(input: {
  isAuto: boolean;
  toolErrors: number;
  wasCancelled: boolean;
  wasPermissionDenied: boolean;
}): boolean {
  return (
    input.isAuto &&
    !input.wasCancelled &&
    !input.wasPermissionDenied &&
    input.toolErrors >= 2
  );
}

function buildRoute(
  model: AvailableModel,
  role: ModelRole,
  effort: ThinkingEffort,
  autoMode: AutoMode,
  routeReason: string,
  escalatedFrom?: TurnModelRoute['escalatedFrom'],
): TurnModelRoute {
  return {
    modelId: model.id,
    modelLabel: model.label,
    provider: model.provider ?? 'Provider not listed',
    routeReason,
    effort,
    autoMode,
    role,
    ...(escalatedFrom ? { escalatedFrom } : {}),
  };
}

function pickEffort(autoMode: AutoMode, preferred: ThinkingEffort): ThinkingEffort {
  if (autoMode === 'auto:max') {
    return preferred === 'low' ? 'medium' : preferred === 'medium' ? 'high' : 'high';
  }
  return preferred;
}

function resolveRoleOrFallback(
  role: ModelRole,
  catalog: AvailableModel[],
  settings: AutoSettings,
  autoMode: AutoMode = 'auto',
): AvailableModel | undefined {
  return resolveRoleModel(role, catalog, settings, autoMode);
}

export function routeForTurn(input: RouteForTurnInput): TurnModelRoute {
  const autoMode = parseAutoMode(input.selection);
  if (!autoMode) {
    const model = input.catalog.find((candidate) => candidate.id === input.selection);
    return routeForFixedModel(model, input.selection, input.thinkingEffort);
  }

  const eligible = resolveEligibleCatalog(input.catalog, input.settings);
  if (!eligible.length) {
    // Never bypass enabledModels exclusions or fall back to Prism.
    return {
      modelId: '',
      modelLabel: 'Auto blocked',
      provider: 'Provider not listed',
      routeReason:
        'All Auto models are disabled in Settings. Enable at least one model in Auto Routing or select a fixed model.',
      effort: input.thinkingEffort,
      autoMode,
      blocked: true,
    };
  }

  if (
    isStickyFollowUp(
      input.prompt,
      input.attachments,
      input.appMode,
      autoMode,
      input.sessionId,
      input.prior,
    )
  ) {
    const prior = input.prior!.route;
    const still = eligible.find((model) => model.id === prior.modelId);
    if (still && prior.role) {
      return buildRoute(
        still,
        prior.role,
        prior.effort ?? input.thinkingEffort,
        autoMode,
        'Cache-sticky follow-up',
      );
    }
  }

  const rationale = Boolean(input.stateMdHint) || isRationalePrompt(input.prompt);
  let role: ModelRole = 'coding';
  let effort: ThinkingEffort = 'medium';
  let reason = ROLE_REASON.coding;

  if (hasImageAttachment(input.attachments)) {
    role = 'research';
    effort = pickEffort(autoMode, 'medium');
    reason = ROLE_REASON.research;
  } else if (input.appMode === 'plan') {
    role = 'planning';
    effort = pickEffort(autoMode, autoMode === 'auto:max' ? 'high' : 'medium');
    reason = ROLE_REASON.planning;
  } else if (input.appMode === 'debug') {
    role = 'heavy';
    effort = pickEffort(autoMode, autoMode === 'auto:max' ? 'high' : 'medium');
    reason = ROLE_REASON.heavy;
  } else if (input.appMode === 'ask' || /^\s*\/explain\b/i.test(input.prompt) || rationale) {
    role = 'triage';
    effort = pickEffort(autoMode, 'low');
    reason = rationale ? 'Quick Q&A (using state.md)' : 'Quick Q&A';
  } else if (isHighComplexity(input.prompt, input.attachments)) {
    if (autoMode === 'auto:max' || /\b(stuck|race condition|security|architect)\b/i.test(input.prompt)) {
      role = 'heavy';
      effort = autoMode === 'auto:max' ? 'high' : 'medium';
      reason = ROLE_REASON.heavy;
    } else {
      role = 'coding';
      effort = 'high';
      reason = 'Routine coding, higher effort';
    }
  } else if (isTrivialPrompt(input.prompt, input.attachments)) {
    role = 'triage';
    effort = 'low';
    reason = 'Quick Q&A';
  } else if (/^\s*\/fix\b/i.test(input.prompt) && /\b(hard|difficult|stuck|complex)\b/i.test(input.prompt)) {
    role = 'heavy';
    effort = pickEffort(autoMode, 'high');
    reason = ROLE_REASON.heavy;
  } else if (autoMode === 'auto:max') {
    role = /\b(debug|architect|multi[- ]?file)\b/i.test(input.prompt) ? 'heavy' : 'coding';
    effort = role === 'heavy' ? 'medium' : 'high';
    reason = role === 'heavy' ? ROLE_REASON.heavy : 'Routine coding, stronger model';
  } else {
    role = 'coding';
    effort = /^\s*\/(fix|test|doc)\b/i.test(input.prompt) ? 'medium' : 'low';
    reason =
      autoMode === 'auto:efficient'
        ? 'Efficient coding, lowest cost'
        : ROLE_REASON.coding;
  }

  const picked = selectModelForRole(role, input.catalog, input.settings, autoMode);
  if (!picked) {
    return {
      modelId: eligible[0].id,
      modelLabel: eligible[0].label,
      provider: eligible[0].provider ?? 'Provider not listed',
      routeReason: formatReason(reason, 'preferred models'),
      effort,
      autoMode,
      role,
    };
  }
  return buildRoute(
    picked.model,
    role,
    effort,
    autoMode,
    formatReason(reason, picked.preferredMissing),
  );
}

export function routeForSubtask(input: {
  title: string;
  task: string;
  selection: string;
  thinkingEffort: ThinkingEffort;
  catalog: AvailableModel[];
  settings: AutoSettings;
  parentRoute?: TurnModelRoute;
  policy?: AutoSubtaskPolicy;
}): TurnModelRoute {
  const policy = input.policy ?? input.settings.subtaskPolicy;
  const autoMode = input.parentRoute?.autoMode ?? parseAutoMode(input.selection);

  if (!autoMode) {
    const model = input.catalog.find((candidate) => candidate.id === input.selection);
    return routeForFixedModel(model, input.selection, input.thinkingEffort);
  }

  if (policy === 'inherit' && input.parentRoute?.modelId) {
    const model = input.catalog.find((candidate) => candidate.id === input.parentRoute!.modelId);
    if (model) {
      return {
        modelId: model.id,
        modelLabel: model.label,
        provider: model.provider ?? 'Provider not listed',
        routeReason: 'Subtask inherit parent route',
        effort: input.parentRoute.effort ?? input.thinkingEffort,
        autoMode,
        role: input.parentRoute.role,
      };
    }
    // Parent was already a concrete route even if catalog lookup missed — preserve ids.
    if (!isAutoSelection(input.parentRoute.modelId)) {
      return {
        ...input.parentRoute,
        routeReason: `Subtask inherit · ${input.parentRoute.routeReason ?? input.parentRoute.modelLabel}`,
        autoMode,
      };
    }
  }

  if (policy === 'triage') {
    const picked = selectModelForRole('triage', input.catalog, input.settings, autoMode);
    if (picked) {
      return buildRoute(
        picked.model,
        'triage',
        'low',
        autoMode,
        formatReason('Subtask triage policy', picked.preferredMissing),
      );
    }
  }

  return routeForTurn({
    prompt: `${input.title}\n${input.task}`,
    attachments: [],
    appMode: 'interactive',
    selection: autoMode,
    thinkingEffort: input.thinkingEffort,
    catalog: input.catalog,
    settings: input.settings,
  });
}

export function getNextEscalationStep(input: {
  current: TurnModelRoute;
  catalog: AvailableModel[];
  settings: AutoSettings;
  reason: string;
  /** User-clicked "Retry with heavier model" — bypasses escalationPolicy === 'off'. */
  isManual?: boolean;
}): TurnModelRoute | undefined {
  if (input.settings.escalationPolicy === 'off' && !input.isManual) {
    return undefined;
  }

  const autoMode = input.current.autoMode ?? 'auto';
  const eligible = resolveEligibleCatalog(input.catalog, input.settings);
  if (!eligible.length) {
    return undefined;
  }

  const requiresConfirmation = !input.isManual && input.settings.escalationPolicy === 'confirm';
  const withPolicy = (route: TurnModelRoute): TurnModelRoute => ({
    ...route,
    requiresConfirmation,
  });

  const currentEffort = input.current.effort ?? 'medium';
  if (input.settings.bumpEffortFirst) {
    const bumped = nextEffort(currentEffort);
    if (bumped) {
      const model = eligible.find((item) => item.id === input.current.modelId) ??
        resolveRoleOrFallback(input.current.role ?? 'coding', eligible, input.settings, autoMode);
      if (model) {
        return withPolicy(
          buildRoute(
            model,
            input.current.role ?? 'coding',
            bumped,
            autoMode,
            input.reason,
            {
              modelId: input.current.modelId,
              modelLabel: input.current.modelLabel,
              effort: currentEffort,
            },
          ),
        );
      }
    }
  }

  const currentRole = input.current.role ?? 'coding';
  const roleIndex = Math.max(0, ESCALATION_ROLES.indexOf(currentRole === 'planning' || currentRole === 'research' ? 'coding' : currentRole));
  for (let i = roleIndex + 1; i < ESCALATION_ROLES.length; i++) {
    const nextRole = ESCALATION_ROLES[i];
    // Escalation walks the curated family ladder (Sonnet → Opus), not Regular value scoring.
    const model = matchRoleModel(nextRole, eligible, input.settings.roleOverrides[nextRole]);
    if (!model || model.id === input.current.modelId) {
      continue;
    }
    return withPolicy(
      buildRoute(
        model,
        nextRole,
        'high',
        autoMode,
        input.reason,
        {
          modelId: input.current.modelId,
          modelLabel: input.current.modelLabel,
          effort: currentEffort,
        },
      ),
    );
  }

  // Within heavy: walk preferred heavy families for the next unused model (Sonnet → Opus/Fable).
  {
    let passedCurrent = currentRole !== 'heavy';
    const considered = new Set<string>();
    for (const pattern of ROLE_FAMILY_PATTERNS.heavy) {
      const hit = eligible.find((model) => pattern.test(`${model.id} ${model.label}`));
      if (!hit || considered.has(hit.id)) {
        continue;
      }
      considered.add(hit.id);
      if (hit.id === input.current.modelId) {
        passedCurrent = true;
        continue;
      }
      if (!passedCurrent) {
        continue;
      }
      return withPolicy(
        buildRoute(
          hit,
          'heavy',
          'high',
          autoMode,
          input.reason,
          {
            modelId: input.current.modelId,
            modelLabel: input.current.modelLabel,
            effort: currentEffort,
          },
        ),
      );
    }
  }

  // Final attempt: only escalate to a strictly higher-quality eligible model.
  const currentModel = eligible.find((model) => model.id === input.current.modelId);
  const currentRank = currentModel ? qualityRank(currentModel) : -1;
  const alternatives = eligible
    .filter((model) => model.id !== input.current.modelId && qualityRank(model) > currentRank)
    .sort((a, b) => qualityRank(b) - qualityRank(a));
  const upgrade = alternatives[0];
  if (!upgrade) {
    // Already at the ceiling (highest available model at high effort, or no better peer).
    return undefined;
  }
  return withPolicy(
    buildRoute(
      upgrade,
      'heavy',
      'high',
      autoMode,
      input.reason,
      {
        modelId: input.current.modelId,
        modelLabel: input.current.modelLabel,
        effort: currentEffort,
      },
    ),
  );
}
