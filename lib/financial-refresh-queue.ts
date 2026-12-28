import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { appendActivityHistory, completeQueuedActivity, retryQueuedActivity, failQueuedActivity } from "./marketplace-queue";
import { supabaseAdmin } from "./supabase-admin";
import { importerAccountName, planFinancialRefresh, planFinancialRefreshWork, financialRetryPatch } from "./financial-refresh-planner";
const defaultHistory = appendActivityHistory;
const defaultComplete = completeQueuedActivity;
const defaultFail = failQueuedActivity;
const execFileAsync = promisify(execFile);
const ACCOUNTS = new Set(["ML-ED", "ML-GI", "ML-MEI", "SP-ED", "SP-GI"]);
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const IMPORTER = "scripts/import-financial-refresh.mjs";
const activeFinancialRefreshes = new Set<string>();
type RefreshResult = {
  runId: string;
  status: string;
  accounts: Array<{ account: string; sources: Array<Record<string, any>> }>;
};
export function launchFinancialRefreshActivity(activity: Record<string, any>) {
  const id = String(activity.id);
  if (activeFinancialRefreshes.has(id)) return { requestId: id, alreadyRunning: true };
  activeFinancialRefreshes.add(id);
  void processFinancialRefreshActivity(activity)
    .catch(error => retryQueuedActivity(activity, error))
    .catch(error => console.error("[financial_refresh_queue] status update failed", { requestId: id, error: error instanceof Error ? error.message : "unknown" }))
    .finally(() => activeFinancialRefreshes.delete(id));
  return { requestId: id, launched: true };
}
export async function processFinancialRefreshActivity(activity: Record<string, any>, dependencies: {
  db?: ReturnType<typeof supabaseAdmin>;
  execute?: typeof execFileAsync;
  history?: typeof appendActivityHistory;
  complete?: typeof completeQueuedActivity;
  fail?: typeof failQueuedActivity;
} = {}) {
  const appendActivityHistory = dependencies.history || defaultHistory;
  const completeQueuedActivity = dependencies.complete || defaultComplete;
  const failQueuedActivity = dependencies.fail || defaultFail;
  const execute = dependencies.execute || execFileAsync;
  const payload = (activity.raw_payload || {}) as Record<string, any>;
  const accounts = payload.accounts;
  const start = payload.start ?? null;
  const end = payload.end ?? null;
  if (!Array.isArray(accounts) || !accounts.length || accounts.some(name => typeof name !== "string" || !ACCOUNTS.has(name)) || new Set(accounts).size !== accounts.length)
    throw new Error("Solicitação financeira inválida: contas não autorizadas.");
  if (Boolean(start) !== Boolean(end) || (start && (typeof start !== "string" || typeof end !== "string")))
    throw new Error("Solicitação financeira inválida: período incompleto.");
  const db = dependencies.db || supabaseAdmin();
  await recoverInterruptedRuns(activity, db);
  const runs: Array<{ id: string; status: string; summary?: any }> = [];
  // An explicitly requested period needs no historical coverage scan.
  if (!start) for (let offset = 0; ; offset += 1000) {
    const page = await db.from("financial_import_runs").select("id,status,summary")
      .order("started_at", { ascending: true }).range(offset, offset + 999).throwOnError();
    runs.push(...(page.data || []));
    if ((page.data || []).length < 1000) break;
  }
  const plan = planFinancialRefresh({ accounts, start, end, runs });
  // Freeze the original cutoff on retries, including incremental requests.
  const previousPlan = await db.from("marketplace_activity_history").select("details")
    .eq("activity_id", String(activity.id)).eq("stage", "financial_refresh_plan")
    .order("created_at", {ascending:true}).limit(1).throwOnError();
  const cutoff = previousPlan.data?.[0]?.details?.end || plan.requested.end;
  const work: ReturnType<typeof planFinancialRefreshWork> = previousPlan.data?.[0]?.details?.work ||
    planFinancialRefreshWork({accounts, start, end: start ? cutoff : null, runs, now:Date.parse(cutoff)});
  if (!previousPlan.data?.length) await appendActivityHistory(String(activity.id), "financial_refresh_plan", "planned", {end:cutoff,work});
  const chunks = await db.from("marketplace_activity_history").select("details")
    .eq("activity_id",String(activity.id)).eq("stage","financial_refresh_chunk").throwOnError();
  if (start) {
    const ids = [...new Set<string>((chunks.data || []).map((c:any)=>c.details).filter((c:any)=>c.sourceStatus==="complete" || c.failureKind==="definitive").map((c:any)=>String(c.financialImportRunId)))];
    for (let i=0;i<ids.length;i+=100) {
      const saved = await db.from("financial_import_runs").select("id,status,summary").in("id",ids.slice(i,i+100)).throwOnError();
      runs.push(...(saved.data || []));
    }
  }
  const stopped = new Set<string>();
  let waiting = false, retryable = false, definitive = false;
  const runIds: string[] = [];
  const summaries: RefreshResult[] = [];
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let heartbeatFailure: Error | undefined;
  heartbeat = setInterval(() => {
    void (async () => {
      try {
        const { data, error } = await db.from("marketplace_activities").update({ locked_at: new Date().toISOString() })
          .eq("id", activity.id).eq("status", "processing").select("id").maybeSingle();
        if (error || !data?.id) heartbeatFailure = new Error("Lease da solicitação financeira não foi renovado.");
      } catch {
        heartbeatFailure = new Error("Lease da solicitação financeira não foi renovado.");
      }
    })();
  }, 60_000);
  heartbeat.unref();
  try {
    for (const {account,source,period} of work) {
      const key = `${account}:${source}`;
      if (stopped.has(key)) continue;
      if (heartbeatFailure) throw heartbeatFailure;
      const prior = (chunks.data || []).map((c:any)=>c.details).find((c:any)=>
        c.account===account && c.source===source && c.period?.start===period.start && c.period?.end===period.end &&
        (c.sourceStatus==="complete" || c.failureKind==="definitive"));
      if (prior) {
        const saved = runs.find(r=>r.id===prior.financialImportRunId)?.summary;
        if (!saved) throw new Error("Resumo financeiro anterior ausente.");
        summaries.push(saved); runIds.push(prior.financialImportRunId);
        if(prior.failureKind==="definitive"){ definitive=true; stopped.add(key); }
        continue;
      }
      const runId = randomUUID();
      runIds.push(runId);
      const args = [ ...(source === "shopee_wallet" ? ["scripts/refresh-shopee-finance.mjs", "--write", "--wallet-only"] : [IMPORTER, "--write", "--generate-reports"]), `--accounts=${importerAccountName(account)}`, `--sources=${source}`,
        `--start=${period.start}`, `--end=${period.end}`, `--run-id=${runId}`];
      await appendActivityHistory(String(activity.id), "financial_refresh_started", "processing", {account,source,period});
      let summary: RefreshResult;
      try {
        const result = await execute(process.execPath, args, {
          cwd: process.cwd(), timeout: 45 * 60_000, maxBuffer: MAX_REPORT_BYTES,
          windowsHide: true, encoding: "utf8"
        });
        summary = parseSummary(result.stdout);
      } catch (error: any) {
        const partial = typeof error?.stdout === "string" ? tryParseSummary(error.stdout) : null;
        if (!partial) {
          await appendActivityHistory(String(activity.id), "financial_refresh_chunk", "interrupted", {
            financialImportRunId:runId, account,source,period,status:"interrupted"
          });
          retryable = true; stopped.add(key); continue;
        }
        summary = partial;
      }
      if (summary.runId !== runId) throw new Error("Importador financeiro retornou ID de execução inesperado.");
      summaries.push(summary);
      const results = summary.accounts.find(item=>item.account===importerAccountName(account))?.sources || [];
      await appendActivityHistory(String(activity.id), "financial_refresh_chunk", summary.status, {
        financialImportRunId:summary.runId,account,source,period,status:summary.status,
        sourceStatus:results[0]?.status, failureKind:results[0]?.failureKind, warning:results[0]?.coverageWarning ? "coverage" : undefined
      });
      if (!results.length || summary.status === "failed") {
        definitive = true; stopped.add(key);
      }
      for (const result of results) {
        if (result.status === "complete") continue; // warning is retained, not full coverage
        stopped.add(key); // Never advance this source across a gap.
        if (result.failureKind === "waiting") waiting = true;
        else if (result.failureKind === "retryable") retryable = true;
        else definitive = true;
      }
      if (heartbeatFailure) throw heartbeatFailure;
    }
  } finally {
    if (heartbeat) clearInterval(heartbeat);
  }
  const details = {
    requestId:String(activity.id), accounts, requested:{...plan.requested,end:cutoff},
    status:definitive ? "partial" : waiting ? "waiting" : retryable ? "retry" :
      summaries.some(s=>s.status!=="complete") ? "partial" : "complete",
    financialImportRunIds:runIds,
    // Only original source results carry coverage, never a blanket list of periods.
    accountsSummary:summaries.flatMap(s=>s.accounts)
  };
  if (retryable) throw new Error("Falha transitória na atualização financeira; consulte os resultados individuais.");
  if (waiting) {
    await db.from("marketplace_activities").update(financialRetryPatch(Number(activity.attempt_count || 1)))
      .eq("id",activity.id).eq("status","processing").throwOnError();
    await appendActivityHistory(String(activity.id),"financial_refresh_wait","retry",details);
    return;
  }
  if (definitive) return failQueuedActivity(String(activity.id),new Error("Atualização financeira parcial: fonte com falha definitiva; demais fontes processadas."),details,"financial_refresh_failure");
  return completeQueuedActivity(String(activity.id), details.status === "partial" ? "Atualização financeira parcial; limitações de cobertura preservadas." : "Atualização financeira concluída.",details);
}
async function recoverInterruptedRuns(activity: Record<string, any>, db: ReturnType<typeof supabaseAdmin>) {
  const history = await db.from("marketplace_activity_history").select("details")
    .eq("activity_id", String(activity.id)).eq("stage", "financial_refresh_chunk")
    .throwOnError();
  const ids = [...new Set((history.data || [])
    .filter((entry: any) => entry.details?.status === "interrupted" && typeof entry.details?.financialImportRunId === "string")
    .map((entry: any) => entry.details.financialImportRunId as string)
    .filter((id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)))];
  for (const id of ids) {
    const update = await db.from("financial_import_runs").update({
      finished_at: new Date().toISOString(), status: "failed",
      summary: { recovery: "Worker recovered an expired lease after importer interruption; safe to replay idempotently." }
    }).eq("id", id).eq("status", "running").select("id").maybeSingle().throwOnError();
    if (update.data?.id) await appendActivityHistory(String(activity.id), "financial_refresh_recovered_run", "failed", {
      financialImportRunId: id
    });
  }
}
function parseSummary(stdout: string): RefreshResult {
  const summary = tryParseSummary(stdout);
  if (!summary) throw new Error("Resumo do importador financeiro não encontrado.");
  return summary;
}
function tryParseSummary(stdout: string): RefreshResult | null {
  const start = stdout.lastIndexOf("\n{");
  if (start < 0) return null;
  try {
    const value = JSON.parse(stdout.slice(start + 1));
    return typeof value?.runId === "string" && Array.isArray(value.accounts) ? value : null;
  } catch { return null; }
}
