import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import workerDefaults from "../scripts/marketplace-worker-defaults.json";

const root = process.cwd();

test("worker limita o backoff ocioso a 60 segundos", () => {
  assert.equal(workerDefaults.idleDelayMaxMs, 60_000);

  const ecosystem = require(path.join(root, "ecosystem.config.cjs"));
  assert.equal(ecosystem.apps[0].env.MARKETPLACE_WORKER_IDLE_MAX_MS, "60000");
});

test("conversas rodam a cada 60 minutos e reclamacoes a cada 15 minutos", () => {
  assert.equal(workerDefaults.conversationSyncIntervalMs, 60 * 60_000);

  const ecosystem = require(path.join(root, "ecosystem.config.cjs"));
  assert.equal(workerDefaults.claimsSyncIntervalMs, 15 * 60_000);
  assert.equal(ecosystem.apps[0].env.MARKETPLACE_CLAIM_RECONCILIATION_INTERVAL_MS, "900000");
});

test("webhook Shopee code 10 continua no caminho imediato de uma conversa", () => {
  const queueWorker = fs.readFileSync(path.join(root, "lib/marketplace-queue-worker.ts"), "utf8");
  const codeTenBranch = queueWorker.slice(
    queueWorker.indexOf("if (code === 10)"),
    queueWorker.indexOf("if (isShopeeVerificationPush", queueWorker.indexOf("if (code === 10)"))
  );
  assert.match(codeTenBranch, /processShopeeConversationNotification\(payload\)/);

  const conversations = fs.readFileSync(path.join(root, "lib/marketplace-conversations.ts"), "utf8");
  const immediateHandler = conversations.slice(
    conversations.indexOf("export async function processShopeeConversationNotification"),
    conversations.indexOf("export async function queueConversationReply")
  );
  assert.match(immediateHandler, /if \(conversationId\)[\s\S]*syncShopeeCandidates/);
  assert.match(immediateHandler, /loadShopeeConversationSnapshots\(account\.id, \[conversationId\]\)/);
});


test("PM2 supervisiona diretamente o processo Node do worker", () => {
  const ecosystem = require(path.join(root, "ecosystem.config.cjs"));

  assert.equal(ecosystem.apps.length, 1);

  const app = ecosystem.apps[0];

  assert.equal(app.name, "marketplace-worker");
  assert.equal(app.script, "scripts/marketplace-worker.ts");
  assert.equal(app.interpreter, "/usr/bin/node");
  assert.equal(app.node_args, "--require ./scripts/register-server-only.cjs --import tsx");
  assert.equal(app.args, undefined);
  assert.equal(app.instances, 1);
  assert.equal(app.exec_mode, "fork");
  assert.equal(app.max_memory_restart, "512M");
  assert.equal(app.kill_timeout, 600000);
  assert.equal(app.autorestart, true);
});


test("worker registra telemetria de memoria a cada cinco minutos", () => {
  const source = fs.readFileSync(
    path.join(root, "scripts/marketplace-worker.ts"),
    "utf8"
  );

  assert.match(source, /MEMORY_LOG_INTERVAL_MS = 5 \* 60_000/);
  assert.match(source, /process\.memoryUsage\(\)/);
  assert.match(source, /log\("worker_memory_usage"/);
  assert.match(source, /memoryLogTimer\.unref\(\)/);

  for (const metric of [
    "rssMb",
    "heapUsedMb",
    "heapTotalMb",
    "externalMb",
    "arrayBuffersMb",
    "uptimeSeconds"
  ]) {
    assert.ok(source.includes(metric), `Missing metric: ${metric}`);
  }
});

test("worker encerra telemetria durante shutdown e falha fatal", () => {
  const source = fs.readFileSync(
    path.join(root, "scripts/marketplace-worker.ts"),
    "utf8"
  );

  assert.match(source, /running = false;\s*stopMemoryTelemetry\(\)/);
  assert.match(source, /clearInterval\(memoryLogTimer\)/);
  assert.match(source, /stopMemoryTelemetry\(\);\s*log\("worker_stopped"/);
  assert.match(source, /stopMemoryTelemetry\(\);\s*log\("worker_fatal_error"/);
});
