import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { appendActivityHistory, completeQueuedActivity, retryQueuedActivity } from "./marketplace-queue";
import { supabaseAdmin } from "./supabase-admin";
import { importerAccountName, planFinancialRefresh } from "./financial-refresh-planner";

const execFileAsync = promisify(execFile);
const ACCOUNTS = new Set(["ML-ED", "ML-GI", "ML-MEI"]);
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

async function processFinancialRefreshActivity(activity: Record<string, any>) {
  const payload = (activity.raw_payload || {}) as Record<string, any>;
  const accounts = payload.accounts;
  const start = payload.start ?? null;
  const end = payload.end ?? null;
  if (!Array.isArray(accounts) || !accounts.length || accounts.some(name => typeof name !== "string" || !ACCOUNTS.has(name)) || new Set(accounts).size !== accounts.length)
    throw new Error("Solicitação financeira inválida: contas não autorizadas.");
  if (Boolean(start) !== Boolean(end) || (start && (typeof start !== "string" || typeof end !== "string")))
    throw new Error("Solicitação financeira inválida: período incompleto.");

  const db = supabaseAdmin();
  await recoverInterruptedRuns(activity, db);
  const runs: Array<{ status: string; summary?: any }> = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await db.from("financial_import_runs").select("status,summary")
      .order("started_at", { ascending: true }).range(offset, offset + 999).throwOnError();
    runs.push(...(page.data || []));
    if ((page.data || []).length < 1000) break;
  }
  const plan = planFinancialRefresh({ accounts, start, end, runs });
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
    for (const period of plan.periods) {
      if (heartbeatFailure) throw heartbeatFailure;
      const runId = randomUUID();
      runIds.push(runId);
      const args = [IMPORTER, "--write", "--generate-reports", `--accounts=${accounts.map(importerAccountName).join(",")}`,
        `--start=${period.start}`, `--end=${period.end}`, `--run-id=${runId}`];
      let summary: RefreshResult;
      try {
        const result = await execFileAsync(process.execPath, args, {
          cwd: process.cwd(), timeout: 45 * 60_000, maxBuffer: MAX_REPORT_BYTES,
          windowsHide: true, encoding: "utf8"
        });
        summary = parseSummary(result.stdout);
      } catch (error: any) {
        const stdout = typeof error?.stdout === "string" ? error.stdout : "";
        const partial = stdout ? tryParseSummary(stdout) : null;
        if (partial) {
          summaries.push(partial);
        }
        await appendActivityHistory(String(activity.id), "financial_refresh_chunk", partial?.status || "interrupted", {
          financialImportRunId: partial?.runId || runId, period, status: partial?.status || "interrupted"
        });
        const code = Number.isInteger(error?.code) ? ` (exit ${error.code})` : error?.killed ? " (timeout)" : "";
        throw new Error(`Importação financeira falhou${code}; consulte financial_import_runs e o histórico da solicitação.`);
      }
      if (summary.runId !== runId) throw new Error("Importador financeiro retornou ID de execução inesperado.");
      summaries.push(summary);
      await appendActivityHistory(String(activity.id), "financial_refresh_chunk", summary.status, {
        financialImportRunId: summary.runId, period, status: summary.status
      });
      if (summary.status !== "complete") {
        return completeQueuedActivity(String(activity.id), "Atualização financeira parcial; existe ao menos uma lacuna a revisar.", {
          requestId: String(activity.id), accounts, requested: plan.requested,
          status: "partial", completedPeriods: summaries.length, financialImportRunIds: runIds
        });
      }
      if (heartbeatFailure) throw heartbeatFailure;
    }
  } finally {
    if (heartbeat) clearInterval(heartbeat);
  }

  const result = {
    requestId: String(activity.id), accounts, requested: plan.requested, periods: plan.periods,
    status: summaries.some(summary => summary.status === "partial") ? "partial" : "complete",
    financialImportRunIds: runIds,
    accountsSummary: accounts.map(account => ({
      account,
      sources: [...new Set(summaries.flatMap(summary => summary.accounts.find(item => item.account === importerAccountName(account))?.sources.map(source => source.source) || []))]
        .map(source => ({
          source,
          eligible: sumSource(summaries, account, source, "eligible"),
          inserted: sumSource(summaries, account, source, "inserted"),
          replayed: sumSource(summaries, account, source, "replayed"),
          coverage: plan.periods
        }))
    }))
  };
  return completeQueuedActivity(String(activity.id), "Atualização financeira concluída.", result);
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

function sumSource(summaries: RefreshResult[], account: string, source: string, field: string) {
  const importerAccount = importerAccountName(account);
  return summaries.reduce((sum, run) => sum + Number(run.accounts.find(item => item.account === importerAccount)?.sources.find(item => item.source === source)?.[field] || 0), 0);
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
