import { loadEnvConfig } from "@next/env";
import { processMarketplaceQueue } from "../lib/marketplace-queue-worker";
import { reconcileEligibleMarketplaceMessages } from "../lib/marketplace-conversations";
import { processOutgoingActivities } from "../lib/outgoing-activities";
import workerDefaults from "./marketplace-worker-defaults.json";
import { reconcileMarketplaceClaims } from "../lib/marketplace-claim-service";
import { scheduleCaseReconciliation, CASE_RECONCILIATION_MS } from "../lib/marketplace-case-reconciliation";

loadEnvConfig(process.cwd());

const batchSize = integerEnv("MARKETPLACE_WORKER_BATCH_SIZE", 5, 1, 50);
const idleDelayMinMs = integerEnv("MARKETPLACE_WORKER_IDLE_MIN_MS", 2_000, 250, 60_000);
const idleDelayMaxMs = integerEnv("MARKETPLACE_WORKER_IDLE_MAX_MS", workerDefaults.idleDelayMaxMs, idleDelayMinMs, 300_000);
const errorDelayMinMs = integerEnv("MARKETPLACE_WORKER_ERROR_MIN_MS", 5_000, 1_000, 300_000);
const errorDelayMaxMs = integerEnv("MARKETPLACE_WORKER_ERROR_MAX_MS", 60_000, errorDelayMinMs, 600_000);
const validateOnly = process.env.MARKETPLACE_WORKER_VALIDATE_ONLY === "1";
const claimsSyncIntervalMs = integerEnv(
  "MARKETPLACE_CLAIM_RECONCILIATION_INTERVAL_MS",
  workerDefaults.claimsSyncIntervalMs,
  60_000,
  60 * 60_000
);

const MEMORY_LOG_INTERVAL_MS = 5 * 60_000;

let memoryLogTimer: ReturnType<typeof setInterval> | null = null;

function logMemoryUsage() {
  const memory = process.memoryUsage();
  const toMb = (bytes: number) =>
    Math.round((bytes / 1024 / 1024) * 100) / 100;

  log("worker_memory_usage", {
    pid: process.pid,
    rssMb: toMb(memory.rss),
    heapUsedMb: toMb(memory.heapUsed),
    heapTotalMb: toMb(memory.heapTotal),
    externalMb: toMb(memory.external),
    arrayBuffersMb: toMb(memory.arrayBuffers),
    uptimeSeconds: Math.round(process.uptime())
  });
}

function startMemoryTelemetry() {
  if (memoryLogTimer !== null) return;

  logMemoryUsage();

  memoryLogTimer = setInterval(
    logMemoryUsage,
    MEMORY_LOG_INTERVAL_MS
  );

  memoryLogTimer.unref();
}

function stopMemoryTelemetry() {
  if (memoryLogTimer === null) return;

  clearInterval(memoryLogTimer);
  memoryLogTimer = null;
}

let running = true;
let wakeSleep: (() => void) | null = null;

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    running = false;
    stopMemoryTelemetry();
    log("shutdown_requested", { signal });
    wakeSleep?.();
  });
}

export async function runMarketplaceWorker() {
  let emptyCycles = 0;
  let errorCycles = 0;
  let lastConversationSyncAt = 0;
  let lastClaimsSyncAt = 0;
  let lastCaseSyncAt = 0;

  log("worker_started", {
    pid: process.pid,
    batchSize,
    idleDelayMinMs,
    idleDelayMaxMs,
    errorDelayMinMs,
    errorDelayMaxMs
  });

  if (running) startMemoryTelemetry();

  while (running) {
    const startedAt = Date.now();
    try {
      if (Date.now() - lastClaimsSyncAt >= claimsSyncIntervalMs) {
        const claims = await reconcileMarketplaceClaims();
        lastClaimsSyncAt = Date.now();
        log("marketplace_claim_reconciliation_completed", { claims });
      }
      if (Date.now() - lastConversationSyncAt >= workerDefaults.conversationSyncIntervalMs) {
        try {
          const sync = await reconcileEligibleMarketplaceMessages();
          log("marketplace_conversation_reconciliation_completed", { sync });
        } catch (error) {
          log("marketplace_conversation_reconciliation_failed", { error: errorMessage(error) });
        } finally {
          lastConversationSyncAt = Date.now();
        }
      }
      const result = await processMarketplaceQueue(batchSize, { includeFinancialRefresh: true });
      const outgoing = await processOutgoingActivities(batchSize);
      let caseChecksPending = false;
      // Webhooks/outgoing operations are drained before leased hourly safety reads.
      if (Date.now() - lastCaseSyncAt >= CASE_RECONCILIATION_MS) {
        const cases = await scheduleCaseReconciliation(undefined, 1);
        caseChecksPending = !cases.drained;
        if (cases.drained) lastCaseSyncAt = Date.now();
        log("marketplace_case_reconciliation_checked", cases);
      }
      errorCycles = 0;

      if (result.claimed > 0 || outgoing.claimed > 0 || caseChecksPending) {
        emptyCycles = 0;
        log("batch_completed", {
          durationMs: Date.now() - startedAt,
          claimed: result.claimed,
          processed: result.processed,
          failed: result.failed
          , outgoingClaimed: outgoing.claimed, outgoingCompleted: outgoing.completed, outgoingFailed: outgoing.failed
        });
        for (const item of result.results.filter((entry) => !entry.ok)) {
          log("activity_failed", item);
        }
        continue;
      }

      emptyCycles += 1;
      const delayMs = exponentialDelay(idleDelayMinMs, idleDelayMaxMs, emptyCycles);
      log("queue_empty", { delayMs, emptyCycles });
      await sleep(delayMs);
    } catch (error) {
      emptyCycles = 0;
      errorCycles += 1;
      const delayMs = exponentialDelay(errorDelayMinMs, errorDelayMaxMs, errorCycles);
      log("worker_cycle_error", {
        durationMs: Date.now() - startedAt,
        delayMs,
        error: errorMessage(error)
      });
      await sleep(delayMs);
    }
  }

  stopMemoryTelemetry();
  log("worker_stopped", { pid: process.pid });
}

function sleep(delayMs: number) {
  if (!running) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(finish, delayMs);
    wakeSleep = finish;

    function finish() {
      clearTimeout(timer);
      if (wakeSleep === finish) wakeSleep = null;
      resolve();
    }
  });
}

function exponentialDelay(minimum: number, maximum: number, attempt: number) {
  return Math.min(maximum, minimum * (2 ** Math.max(0, attempt - 1)));
}

function integerEnv(name: string, fallback: number, minimum: number, maximum: number) {
  const parsed = Number(process.env[name]);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(parsed)));
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.stack || error.message : String(error);
}

function log(event: string, details: Record<string, unknown> = {}) {
  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    service: "marketplace-worker",
    event,
    ...details
  }));
}

if (validateOnly) {
  log("configuration_validated", {
    batchSize,
    idleDelayMinMs,
    idleDelayMaxMs,
    errorDelayMinMs,
    errorDelayMaxMs
  });
} else {
  runMarketplaceWorker().catch((error) => {
    stopMemoryTelemetry();
    log("worker_fatal_error", { error: errorMessage(error) });
    process.exitCode = 1;
  });
}
