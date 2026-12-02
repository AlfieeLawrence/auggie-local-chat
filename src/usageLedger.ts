import * as fs from 'fs';
import * as path from 'path';
import { runAuggie } from './cliRunner';
import type { CreditSummary, ModelCreditBreakdown } from './types';

interface LedgerEntry {
  sessionId: string;
  credits: number;
  unit: string;
  title?: string;
  modified?: string;
  updatedAt: string;
}

interface ModelLedgerEntry {
  modelId: string;
  modelLabel: string;
  provider?: string;
  credits: number;
  turns: number;
  updatedAt: string;
}

interface LedgerFile {
  sessions: Record<string, LedgerEntry>;
  byModel?: Record<string, ModelLedgerEntry>;
}

interface SessionStats {
  sessionId: string;
  title?: string;
  modified?: string;
  usageUnit?: string;
  creditsUsed: number | null;
}

export interface ModelRateInfo {
  modelId: string;
  modelLabel: string;
  provider?: string;
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
}

function readLedger(ledgerPath: string): LedgerFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as LedgerFile;
    if (!parsed || typeof parsed !== 'object' || !parsed.sessions) {
      return { sessions: {}, byModel: {} };
    }
    return {
      sessions: parsed.sessions,
      byModel: parsed.byModel && typeof parsed.byModel === 'object' ? parsed.byModel : {},
    };
  } catch {
    return { sessions: {}, byModel: {} };
  }
}

function writeLedger(ledgerPath: string, ledger: LedgerFile): void {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const payload = JSON.stringify(ledger, null, 2);
  const tempPath = `${ledgerPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, payload, 'utf8');
  try {
    fs.renameSync(tempPath, ledgerPath);
  } catch {
    fs.writeFileSync(ledgerPath, payload, 'utf8');
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup of the temp write.
    }
  }
}

function parseJsonBlob(text: string): unknown {
  const source = text.trim();
  if (!source) {
    return null;
  }
  try {
    return JSON.parse(source);
  } catch {
    const objStart = source.indexOf('{');
    const objEnd = source.lastIndexOf('}');
    const arrStart = source.indexOf('[');
    const arrEnd = source.lastIndexOf(']');
    const useArray = arrStart >= 0 && (objStart < 0 || arrStart < objStart);
    const start = useArray ? arrStart : objStart;
    const end = useArray ? arrEnd : objEnd;
    if (start < 0 || end <= start) {
      return null;
    }
    try {
      return JSON.parse(source.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function asStats(value: unknown): SessionStats | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const row = value as Record<string, unknown>;
  const sessionId = String(row.sessionId ?? row.id ?? '').trim();
  if (!sessionId) {
    return null;
  }
  const creditsRaw = row.creditsUsed;
  const credits =
    typeof creditsRaw === 'number' && Number.isFinite(creditsRaw) ? creditsRaw : null;
  return {
    sessionId,
    title: typeof row.title === 'string' ? row.title : undefined,
    modified: typeof row.modified === 'string' ? row.modified : undefined,
    usageUnit: typeof row.usageUnit === 'string' ? row.usageUnit : undefined,
    creditsUsed: credits,
  };
}

function listedIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) {
      ids.push(item.trim());
      continue;
    }
    if (item && typeof item === 'object') {
      const row = item as Record<string, unknown>;
      const id = String(row.sessionId ?? row.id ?? '').trim();
      if (id) {
        ids.push(id);
      }
    }
  }
  return ids;
}

async function runJson(
  args: string[],
  options: { cwd?: string; auggiePath?: string },
): Promise<unknown> {
  const result = await runAuggie(args, {
    cwd: options.cwd,
    auggiePath: options.auggiePath,
    timeoutMs: 20000,
  });
  return parseJsonBlob(result.stdout);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecent(modified?: string): boolean {
  if (!modified) {
    return true;
  }
  const time = Date.parse(modified);
  if (Number.isNaN(time)) {
    return true;
  }
  return Date.now() - time < 3 * 60 * 1000;
}

async function readLatest(options: {
  workspaceRoot: string | null;
  auggiePath: string;
}): Promise<SessionStats | null> {
  return asStats(
    await runJson(['session', 'stats', '--json'], {
      cwd: options.workspaceRoot ?? undefined,
      auggiePath: options.auggiePath,
    }),
  );
}

function remember(ledger: LedgerFile, stats: SessionStats | null): void {
  if (!stats || stats.creditsUsed == null) {
    return;
  }
  const unit = stats.usageUnit && stats.usageUnit !== 'unknown' ? stats.usageUnit : 'credits';
  ledger.sessions[stats.sessionId] = {
    sessionId: stats.sessionId,
    credits: stats.creditsUsed,
    unit,
    title: stats.title,
    modified: stats.modified,
    updatedAt: new Date().toISOString(),
  };
}

/** Attribute a completed turn's credit delta to a concrete model. */
export function recordModelCreditUsage(
  ledgerPath: string,
  entry: {
    modelId: string;
    modelLabel: string;
    provider?: string;
    creditDelta: number;
  },
): void {
  const modelId = entry.modelId.trim();
  const delta = entry.creditDelta;
  if (!modelId || !Number.isFinite(delta) || delta <= 0) {
    return;
  }
  const ledger = readLedger(ledgerPath);
  if (!ledger.byModel) {
    ledger.byModel = {};
  }
  const existing = ledger.byModel[modelId];
  ledger.byModel[modelId] = {
    modelId,
    modelLabel: entry.modelLabel || existing?.modelLabel || modelId,
    provider: entry.provider || existing?.provider,
    credits: (existing?.credits ?? 0) + delta,
    turns: (existing?.turns ?? 0) + 1,
    updatedAt: new Date().toISOString(),
  };
  writeLedger(ledgerPath, ledger);
}

function buildModelBreakdown(
  ledger: LedgerFile,
  rates: ModelRateInfo[],
  usdPerCredit: number | null,
  overallCredits: number,
): { byModel: ModelCreditBreakdown[]; totalEstimatedUsd: number | null } {
  const lookup = new Map<string, ModelRateInfo>();
  for (const rate of rates) {
    lookup.set(rate.modelId, rate);
  }

  const rows = Object.values(ledger.byModel ?? {});
  let totalEstimatedUsd: number | null = usdPerCredit && usdPerCredit > 0 ? 0 : null;
  const byModel: ModelCreditBreakdown[] = rows
    .map((row) => {
      const rate = lookup.get(row.modelId);
      const estimatedUsd =
        usdPerCredit && usdPerCredit > 0 ? row.credits * usdPerCredit : null;
      if (totalEstimatedUsd !== null && estimatedUsd !== null) {
        totalEstimatedUsd += estimatedUsd;
      }
      const rateParts: string[] = [];
      if (rate?.inputPricePerMillion != null) {
        rateParts.push(`$${rate.inputPricePerMillion}/M in`);
      }
      if (rate?.outputPricePerMillion != null) {
        rateParts.push(`$${rate.outputPricePerMillion}/M out`);
      }
      if (usdPerCredit && usdPerCredit > 0) {
        rateParts.push(`$${usdPerCredit}/credit`);
      }
      return {
        modelId: row.modelId,
        modelLabel: rate?.modelLabel || row.modelLabel || row.modelId,
        provider: rate?.provider || row.provider,
        credits: row.credits,
        turns: row.turns,
        shareOfTotal: overallCredits > 0 ? row.credits / overallCredits : 0,
        inputPricePerMillion: rate?.inputPricePerMillion,
        outputPricePerMillion: rate?.outputPricePerMillion,
        estimatedUsd,
        rateNote: rateParts.length ? rateParts.join(' · ') : 'No catalog rate on file',
      };
    })
    .sort((a, b) => b.credits - a.credits);

  return { byModel, totalEstimatedUsd };
}

export function summarizeLedger(
  ledgerPath: string,
  currentChatAuggieId: string | null,
  options?: { rates?: ModelRateInfo[]; usdPerCredit?: number | null },
): CreditSummary {
  const ledger = readLedger(ledgerPath);
  return buildSummary(
    ledger,
    currentChatAuggieId,
    'Includes Auggie sessions saved on this computer. Cosmos website usage counts after that chat is synced locally. Per-model totals accumulate from turns attributed in this extension.',
    options?.rates ?? [],
    options?.usdPerCredit ?? null,
  );
}

function buildSummary(
  ledger: LedgerFile,
  currentChatAuggieId: string | null,
  note: string,
  rates: ModelRateInfo[] = [],
  usdPerCredit: number | null = null,
): CreditSummary {
  const entries = Object.values(ledger.sessions);
  const current = currentChatAuggieId ? ledger.sessions[currentChatAuggieId] : undefined;
  const unit = current?.unit || entries.find((entry) => entry.unit)?.unit || 'credits';
  const sameUnit = entries.filter((entry) => entry.unit === unit);
  const overall = sameUnit.reduce((sum, entry) => sum + entry.credits, 0);
  const { byModel, totalEstimatedUsd } = buildModelBreakdown(ledger, rates, usdPerCredit, overall);
  return {
    sessionCredits: current ? current.credits : null,
    sessionUnit: current?.unit || unit,
    sessionTitle: current?.title || '',
    overallCredits: overall,
    overallUnit: unit,
    trackedSessions: sameUnit.length,
    updatedAt: new Date().toISOString(),
    note,
    byModel,
    totalEstimatedUsd,
    usdPerCredit: usdPerCredit && usdPerCredit > 0 ? usdPerCredit : null,
  };
}

export async function collectCreditSummary(options: {
  ledgerPath: string;
  workspaceRoot: string | null;
  auggiePath: string;
  currentChatAuggieId: string | null;
  assignLatestToChat: boolean;
  includeHistory: boolean;
  /** Prefer this ACP session id when binding “this chat” credits. */
  preferSessionId?: string | null;
  /**
   * When false, never steal current-chat binding from whichever session happens
   * to be newest (e.g. while background workers are finishing).
   */
  allowRebindCurrentChat?: boolean;
  rates?: ModelRateInfo[];
  usdPerCredit?: number | null;
}): Promise<{ summary: CreditSummary; currentChatAuggieId: string | null }> {
  const ledger = readLedger(options.ledgerPath);
  let currentId = options.currentChatAuggieId;
  let note =
    'Includes Auggie sessions saved on this computer. Cosmos website usage counts after that chat is synced locally. Per-model totals accumulate from turns attributed in this extension.';
  let failed = false;
  const allowRebind = options.allowRebindCurrentChat !== false;

  try {
    if (options.includeHistory) {
      const listed = listedIds(
        await runJson(['session', 'list', '--json', '--all', '-n', '40'], {
          cwd: options.workspaceRoot ?? undefined,
          auggiePath: options.auggiePath,
        }),
      );
      for (const id of listed) {
        remember(
          ledger,
          asStats(
            await runJson(['session', 'stats', id, '--json'], {
              cwd: options.workspaceRoot ?? undefined,
              auggiePath: options.auggiePath,
            }),
          ),
        );
      }
    }

    const preferred = options.preferSessionId?.trim() || null;
    if (preferred) {
      remember(
        ledger,
        asStats(
          await runJson(['session', 'stats', preferred, '--json'], {
            cwd: options.workspaceRoot ?? undefined,
            auggiePath: options.auggiePath,
          }),
        ),
      );
      if (options.assignLatestToChat) {
        currentId = preferred;
      }
    }

    const latest = await readLatest(options);
    remember(ledger, latest);
    let chosen = latest;
    if (options.assignLatestToChat && !preferred && allowRebind && latest && !isRecent(latest.modified)) {
      await delay(1500);
      chosen = await readLatest(options);
      remember(ledger, chosen);
    }
    if (
      options.assignLatestToChat &&
      !preferred &&
      allowRebind &&
      chosen?.sessionId &&
      chosen.creditsUsed != null &&
      isRecent(chosen.modified)
    ) {
      currentId = chosen.sessionId;
    } else if (options.assignLatestToChat && !preferred && !allowRebind && currentId) {
      // Refresh the locked chat’s own stats without adopting a background worker session.
      remember(
        ledger,
        asStats(
          await runJson(['session', 'stats', currentId, '--json'], {
            cwd: options.workspaceRoot ?? undefined,
            auggiePath: options.auggiePath,
          }),
        ),
      );
    }
    if (chosen && chosen.creditsUsed == null && !preferred) {
      note = 'Auggie has a session, but it has not reported a credit total yet.';
    }
  } catch (error) {
    failed = true;
    const message = error instanceof Error ? error.message : String(error);
    note = `Could not refresh Auggie credit stats (${message}). Showing the last saved totals.`;
  }

  if (!failed && !currentId) {
    note =
      'This chat has no credit total yet. Overall totals include Auggie sessions saved on this computer. Cosmos website usage counts after that chat is synced locally.';
  }

  try {
    writeLedger(options.ledgerPath, ledger);
  } catch {
    note = 'Credit totals were read, but could not be saved locally.';
  }

  return {
    summary: buildSummary(
      ledger,
      currentId,
      note,
      options.rates ?? [],
      options.usdPerCredit ?? null,
    ),
    currentChatAuggieId: currentId,
  };
}
