import { loadEnvConfig } from "@next/env";
import { supabaseAdmin } from "../lib/supabase-admin";
import { processMarketplaceQueue } from "../lib/marketplace-queue-worker";
import { reconcileEligibleMarketplaceMessages } from "../lib/marketplace-conversations";
import { processOutgoingActivities } from "../lib/outgoing-activities";
import workerDefaults from "./marketplace-worker-defaults.json";
import { reconcileMarketplaceClaims } from "../lib/marketplace-claim-service";
import { scheduleCaseReconciliation, CASE_RECONCILIATION_MS } from "../lib/marketplace-case-reconciliation";

import { startMarketplaceQueueListener, type WorkerQueue } from "./marketplace-queue-listener";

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
  if (process.env.MARKETPLACE_WORKER_QUEUE_MODE === "notify") return runNotificationWorker();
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


async function runNotificationWorker() {
  const queues = ["incoming", "outgoing"] as const;
  const pending = new Set<WorkerQueue>();
  const retryAt = { incoming: 0, outgoing: 0 };
  // A notification for new work must never wait for a future deadline.
  const deadlineAt = { incoming: Infinity, outgoing: Infinity };
  const failures = { incoming: 0, outgoing: 0 };
  function signal(queue: WorkerQueue) {
    pending.add(queue);
    wakeSleep?.();
  }
  function signalBoth() {
    queues.forEach(signal);
  }
  const stopListener = startMarketplaceQueueListener(
    process.env.MARKETPLACE_WORKER_LISTENER_DATABASE_URL ?? "",
    process.env.MARKETPLACE_WORKER_LISTENER_CA_FILE ?? "",
    signalBoth,
    signal,
    log
  );
  const safetyIntervalMs = 3_600_000;
  const safetyTimer = setInterval(signalBoth, safetyIntervalMs);
  const schedules = [
    { name: "claim", interval: claimsSyncIntervalMs, run: async () => {
      log("marketplace_claim_reconciliation_completed", { claims: await reconcileMarketplaceClaims() });
      return true;
    } },
    { name: "conversation", interval: workerDefaults.conversationSyncIntervalMs, run: async () => {
      log("marketplace_conversation_reconciliation_completed", { sync: await reconcileEligibleMarketplaceMessages() });
      return true;
    } },
    { name: "case", interval: CASE_RECONCILIATION_MS, run: async () => {
      const cases = await scheduleCaseReconciliation(undefined, 1);
      log("marketplace_case_reconciliation_checked", cases);
      return cases.drained;
    } }
  ].map((job) => ({ ...job, nextAt: 0 }));

  log("worker_started", { pid: process.pid, batchSize, queueMode: "notify", safetyIntervalMs });
  startMemoryTelemetry();
  try {
    while (running) {
      // Clear the signal before awaiting the RPC so signals during the capture survive.
      // Run one batch per queue before checking the scheduled jobs again.
      for (const queue of queues) {
        if (deadlineAt[queue] <= Date.now()) {
          deadlineAt[queue] = Infinity;
          pending.add(queue);
        }
        if (!running || retryAt[queue] > Date.now() || !pending.delete(queue)) continue;
        try {
          if (await processSignaledQueue(queue) > 0) pending.add(queue);
          else {
            const {data,error} = await supabaseAdmin().rpc("marketplace_queue_next_delay_ms", {p_queue:queue});
            if(error)throw new Error("Falha ao consultar próximo agendamento: "+error.message);
            const delay = data === null ? Infinity : Number(data);
            if(data !== null && (!Number.isFinite(delay)||delay<0))throw new Error("Agendamento inválido");
            // A due row may appear between claim and lookup; avoid a tight loop.
            deadlineAt[queue] = Date.now() + Math.max(1000,delay);
          }
          failures[queue] = 0;
          retryAt[queue] = 0;
        } catch (error) {
          const delayMs = exponentialDelay(errorDelayMinMs, errorDelayMaxMs, ++failures[queue]);
          retryAt[queue] = Date.now() + delayMs;
          pending.add(queue);
          log("queue_processing_error", { queue, delayMs, error: errorMessage(error) });
        }
      }
      for (const job of schedules) {
        if (!running || job.nextAt > Date.now()) continue;
        try {
          const drained = await job.run();
          job.nextAt = Date.now() + (drained ? job.interval : 0);
        } catch (error) {
          job.nextAt = Date.now() + (job.name === "conversation" ? job.interval : errorDelayMinMs);
          log("marketplace_scheduled_reconciliation_failed", { job: job.name, error: errorMessage(error) });
        }
      }
      const nextAt = Math.min(...schedules.map((job) => job.nextAt), ...Array.from(pending, (queue) => retryAt[queue]), ...queues.map(queue=>deadlineAt[queue]));
      const delayMs = nextAt - Date.now();
      if (delayMs > 0) await sleep(delayMs);
    }
  } finally {
    clearInterval(safetyTimer);
    await stopListener();
    stopMemoryTelemetry();
    log("worker_stopped", { pid: process.pid });
  }
}

async function processSignaledQueue(queue: WorkerQueue) {
  if (queue === "incoming") {
    const result = await processMarketplaceQueue(batchSize, { includeFinancialRefresh: true });
    if (result.claimed > 0) {
      log("batch_completed", { queue, claimed: result.claimed, processed: result.processed, failed: result.failed });
      for (const item of result.results.filter((entry) => !entry.ok)) log("activity_failed", item);
    }
    return result.claimed;
  }
  const result = await processOutgoingActivities(batchSize);
  if (result.claimed > 0) {
    log("batch_completed", { queue, outgoingClaimed: result.claimed, outgoingCompleted: result.completed, outgoingFailed: result.failed });
  }
  return result.claimed;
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
