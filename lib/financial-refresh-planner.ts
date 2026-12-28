const BRT_DAY_MS = 24 * 60 * 60 * 1000;
const BRT_OFFSET_MS = 3 * 60 * 60 * 1000;
const MINIMUM = Date.parse("2026-10-01T03:00:00.000Z");
const MAX_CHUNK_MS = 31 * BRT_DAY_MS;
const REQUIRED_SOURCES = ["mp_settlement_report", "mp_payments"] as const;
const IMPORTER_ACCOUNTS: Record<string, string> = { "ML-ED": "ML-ED", "ML-GI": "ML-GI", "ML-MEI": "ML MEI", "SP-ED": "SP-ED", "SP-GI": "SP-GI" };
export function importerAccountName(account: string) {
  const mapped = IMPORTER_ACCOUNTS[account];
  if (!mapped) throw new Error("Invalid marketplace account");
  return mapped;
}
type Run = {
  status: string;
  summary?: { accounts?: Array<{ account: string; sources?: Array<Record<string, any>> }> };
};
export function planFinancialRefresh(input: {
  accounts: string[]; start: string | null; end: string | null; runs: Run[]; now?: number; source?: typeof REQUIRED_SOURCES[number] | "shopee_wallet";
}) {
  const { accounts, start, end, runs, now = Date.now() } = input;
  if (!Array.isArray(accounts) || !accounts.length || accounts.some(a => !["ML-ED", "ML-GI", "ML-MEI", "SP-ED", "SP-GI"].includes(a)) || new Set(accounts).size !== accounts.length)
    throw new Error("Invalid marketplace accounts");
  const explicit = Boolean(start || end);
  if (!explicit && accounts.some(a => a.startsWith("SP-"))) throw new Error("Shopee requires explicit period");
  if (explicit && (!start || !end)) throw new Error("Both start and end are required for a fixed period");
  const endMs = explicit ? Date.parse(end!) : now;
  if (!Number.isFinite(endMs) || endMs > now || endMs <= MINIMUM) throw new Error("Invalid financial refresh end");
  const startMs = explicit ? Date.parse(start!) : provenIncrementalStart(accounts, runs, input.source ? [input.source] : REQUIRED_SOURCES);
  if (!Number.isFinite(startMs) || startMs < MINIMUM || startMs >= endMs) throw new Error("Invalid financial refresh start");
  if (explicit && (startMs - BRT_OFFSET_MS) % BRT_DAY_MS !== 0) throw new Error("Start must be BRT midnight");
  const periods: Array<{ start: string; end: string }> = [];
  for (let cursor = startMs; cursor < endMs;) {
    const next = Math.min(cursor + MAX_CHUNK_MS, endMs);
    periods.push({ start: new Date(cursor).toISOString(), end: new Date(next).toISOString() });
    cursor = next;
  }
  return { accounts, mode: explicit ? "period" : "incremental", requested: { start: explicit ? new Date(startMs).toISOString() : null, end: new Date(endMs).toISOString() }, periods };
}
function provenIncrementalStart(accounts: string[], runs: Run[], sources: readonly string[]) {
  const accountCoverage = accounts.map(account => Math.min(...sources.map(source => contiguousEnd(account, source, runs))));
  const coverageEnd = Math.min(...accountCoverage);
  if (coverageEnd <= MINIMUM) return MINIMUM;
  const overlapped = Math.max(MINIMUM, coverageEnd - 7 * BRT_DAY_MS);
  return Math.floor((overlapped - BRT_OFFSET_MS) / BRT_DAY_MS) * BRT_DAY_MS + BRT_OFFSET_MS;
}
function contiguousEnd(account: string, source: string, runs: Run[]) {
  const intervals: Array<[number, number]> = [];
  for (const run of runs) {
    if (!["complete", "partial"].includes(run.status)) continue;
    const accountSummary = run.summary?.accounts?.find(item => item.account === importerAccountName(account));
    const result = accountSummary?.sources?.find(item => item.source === source);
    if (!result || result.status !== "complete" || result.coverageWarning || !result.coverage?.start || !result.coverage?.end) continue;
    const start = Date.parse(result.coverage.start), end = Date.parse(result.coverage.end);
    if (Number.isFinite(start) && Number.isFinite(end) && start <= end) intervals.push([start, end]);
  }
  intervals.sort((a, b) => a[0] - b[0]);
  let cursor = MINIMUM;
  for (const [start, end] of intervals) {
    if (start > cursor) break;
    if (end > cursor) cursor = end;
  }
  return cursor;
}
// Each source has its own contiguous cursor. Partial runs can still prove a
// successful source; warnings and gaps never establish full coverage.
export function planFinancialRefreshWork(input: Parameters<typeof planFinancialRefresh>[0]) {
  return input.accounts.flatMap(account => (account.startsWith("SP-") ? ["shopee_wallet"] as const : REQUIRED_SOURCES).flatMap(source => {
    return planFinancialRefresh({...input, accounts:[account], source}).periods.map(period => ({account,source,period}));
  }));
}
export function financialRetryPatch(attemptCount: number, now = Date.now()) {
  return { status: "retry", attempt_count: Math.max(0, attemptCount - 1),
    processing_error: null, processed_at: null, locked_at: null,
    next_attempt_at: new Date(now + 5 * 60_000).toISOString() };
}
