import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync, readlinkSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { startMarketplaceQueueListener } from "../scripts/marketplace-queue-listener.ts";

assert.match(process.env.PGHOST ?? "", /^\/tmp\/gmud-notify-homolog\.[^/]+\/db$/);
assert.equal(process.env.PGPORT, "55471");
assert.notEqual(readlinkSync("/proc/self/ns/net"), readlinkSync("/proc/1/ns/net"), "Isolated network required");
const port = Number(process.env.PGPORT);
const listenerUrl = new URL(`postgresql://gmud_listener@localhost:${port}/postgres`);
listenerUrl.password = process.env.GMUD_LISTENER_PASSWORD;
const caPath = process.env.GMUD_LISTENER_CA;
const admin = new Client();
const competing = new Client();
await Promise.all([admin.connect(), competing.connect()]);

async function waitFor(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "Timed out waiting for test event");
    await delay(25);
  }
}

const log = [];
const signals = [];
let ready = 0;
const start = () => startMarketplaceQueueListener(listenerUrl.href, caPath, () => ready++, (queue) => {
  signals.push(queue);
}, (event) => log.push(event));

const firewallRule = ["OUTPUT", "-o", "lo", "-p", "tcp", "--sport", String(port), "-j", "DROP"];
let listener = start();
let dropping = false;
try {
  await waitFor(() => ready === 1);
  const sessions = async () => (await admin.query(
    "select pid from pg_stat_activity where usename = 'gmud_listener' and application_name = 'marketplace-worker-listener'"
  )).rows;
  const oldIn = await admin.query("select * from claim_marketplace_activity_queue(1,true)");
  const oldOut = await admin.query("select * from claim_outgoing_marketplace_activity_queue(1,true)");
  assert.equal(oldIn.rowCount, 1);
  assert.equal(oldOut.rows[0].sku, "legacy");
  console.log("T31: baseline RPCs consumed rows preserved by migration");
  await admin.query("truncate marketplace_activities,outgoing_marketplace_activities restart identity cascade");

  // Use a separate connection temporarily to audit the exact listener's permissions.
  await listener();
  const denied = new Client({
    connectionString: listenerUrl.href,
    ssl: { ca: readFileSync(caPath), rejectUnauthorized: true, servername: "localhost" }
  });
  await denied.connect();
  const role = (await denied.query(`
    select rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit,
      has_table_privilege(current_user,(select oid from pg_class where relname='marketplace_activities' and relnamespace='public'::regnamespace),'SELECT,INSERT,UPDATE,DELETE') as incoming,
      has_table_privilege(current_user,(select oid from pg_class where relname='outgoing_marketplace_activities' and relnamespace='public'::regnamespace),'SELECT,INSERT,UPDATE,DELETE') as outgoing
    from pg_roles where rolname=current_user
  `)).rows[0];
  assert.ok(Object.values(role).every((value) => value === false));
  await assert.rejects(denied.query("select * from public.marketplace_activities"), { code: "42501" });
  await assert.rejects(denied.query("select * from public.claim_marketplace_activity_queue(1,true)"), { code: "42501" });
  await denied.end();
  listener = start();
  await waitFor(() => ready === 2);
  await admin.query(`
    begin;
    insert into marketplace_activities(marketplace,status,event_type,received_at) values
      ('mercado_livre','queued','case_reconcile',now()-interval '3 minutes'),
      ('mercado_livre','queued','orders_v2',now()-interval '2 minutes'),
      ('mercado_livre','queued',null,now()-interval '1 minute');
    insert into outgoing_marketplace_activities(destination,activity_type,sku) values
      ('mercado_livre','stock_update','first'),('mercado_livre','stock_update','second');
    commit;
  `);
  await waitFor(() => signals.length === 2);
  assert.deepEqual(signals, ["incoming", "outgoing"]);
  console.log("Restricted role received both committed signals over TLS; table and privileged RPC access rejected");

  await admin.query("begin");
  const first = await admin.query("select * from claim_marketplace_activity_queue(1,true)");
  const second = await competing.query("select * from claim_marketplace_activity_queue(1,true)");
  const third = await competing.query("select * from claim_marketplace_activity_queue(1,true)");
  assert.deepEqual([first.rows[0].event_type, second.rows[0].event_type, third.rows[0].event_type], [null, "orders_v2", "case_reconcile"]);
  assert.equal(new Set([first, second, third].map((result) => result.rows[0].id)).size, 3);
  const outgoingFirst = await admin.query("select * from claim_outgoing_marketplace_activity_queue(1,true)");
  const outgoingSecond = await competing.query("select * from claim_outgoing_marketplace_activity_queue(1,true)");
  assert.deepEqual([outgoingFirst.rows[0].sku, outgoingSecond.rows[0].sku], ["first", "second"]);
  await admin.query("commit");
  console.log("T24/T25: concurrent open transactions consumed five distinct rows in priority order");

  const [{ pid }] = await sessions();
  await admin.query("select pg_terminate_backend($1)", [pid]);
  await waitFor(() => ready === 3);
  const [{ pid: newPid }] = await sessions();
  assert.notEqual(pid, newPid);
  await admin.query("notify marketplace_worker_incoming");
  await waitFor(() => signals.length === 3);
  console.log("T20/T21: server terminated the probe backend; driver reconnected and received another signal");

  execFileSync("iptables", ["-A", ...firewallRule]);
  dropping = true;
  const disconnections = log.filter((value) => value === "queue_listener_disconnected").length;
  const since = Date.now();
  await waitFor(() => log.filter((value) => value === "queue_listener_disconnected").length > disconnections, 65_000);
  const elapsedMs = Date.now() - since;
  execFileSync("iptables", ["-D", ...firewallRule]);
  dropping = false;
  await waitFor(() => ready === 4);
  await admin.query("notify marketplace_worker_outgoing");
  await waitFor(() => signals.length === 4);
  assert.equal((await sessions()).length, 1);
  console.log(`T38: silent loss detected in ${elapsedMs} ms; one session recovered after packet flow resumed`);
  await listener();
  await delay(50);
  assert.equal((await sessions()).length, 0);
  await exerciseWorker(sessions);

} finally {
  if (dropping) execFileSync("iptables", ["-D", ...firewallRule]);
  await Promise.all([listener(), admin.end(), competing.end()]);
}

async function exerciseWorker(sessions) {
  let errors = 0;
  const captures = [];
  const http = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const name = url.pathname.split("/").at(-1);
    try {
      let data = [];
      if (name === "claim_marketplace_activity_queue") {
        captures.push("incoming");
        data = (await admin.query("select * from claim_marketplace_activity_queue(5,true)")).rows;
      } else if (name === "claim_outgoing_marketplace_activity_queue") {
        captures.push("outgoing");
      } else if (name === "marketplace_activities" && request.method === "PATCH") {
        const id = url.searchParams.get("id")?.slice(3);
        data = (await admin.query("update marketplace_activities set status='processed' where id=$1 returning id", [id])).rows[0];
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
    } catch {
      errors++;
      response.writeHead(500).end();
    }
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  let child;
  let childLog;
  function startWorker(mode) {
    childLog = [];
    child = spawn(process.execPath, [
      "--require", "./scripts/register-server-only.cjs", "--import", "tsx", "scripts/marketplace-worker.ts"
    ], {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${http.address().port}`,
        SUPABASE_SERVICE_ROLE_KEY: "isolated-fixture-key",
        MARKETPLACE_WORKER_QUEUE_MODE: mode,
        MARKETPLACE_WORKER_LISTENER_DATABASE_URL: listenerUrl.href,
        MARKETPLACE_WORKER_LISTENER_CA_FILE: caPath,
        MARKETPLACE_WORKER_IDLE_MIN_MS: "250"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        try { childLog.push(JSON.parse(line)); } catch {}
      }
    });
    child.stderr.resume();
  }
  async function stopWorker() {
    if (!child || child.exitCode !== null) return;
    child.kill("SIGINT");
    await waitFor(() => child.exitCode !== null);
    assert.equal(child.exitCode, 0);
    assert.ok(childLog.some((entry) => entry.event === "shutdown_requested" && entry.signal === "SIGINT"));
  }
  async function enqueue() {
    return (await admin.query("insert into marketplace_activities(marketplace,status) values ('isolated-fixture','queued') returning id")).rows[0].id;
  }
  async function processed(id) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { rows } = await admin.query("select status from marketplace_activities where id=$1", [id]);
      if (rows[0].status === "processed") return;
      await delay(50);
    }
    throw new Error(`Fixture was not processed: ${JSON.stringify(childLog.slice(-5))}`);
  }
  try {
    const first = await enqueue();
    startWorker("notify");
    await processed(first);
    assert.equal((await sessions()).length, 1);
    await stopWorker();
    const accumulated = await enqueue();
    startWorker("notify");
    await processed(accumulated);
    assert.equal((await sessions()).length, 1);
    await stopWorker();
    console.log("T22/T32: real worker restarted, drained backlog and shut down twice on SIGINT");

    const rollbackItem = await enqueue();
    captures.length = 0;
    startWorker("poll");
    await processed(rollbackItem);
    await waitFor(() => captures.includes("incoming") && captures.includes("outgoing"));
    assert.equal((await sessions()).length, 0);
    assert.equal(errors, 0);
    await stopWorker();
    console.log("T36: real worker returned to polling with triggers installed and no LISTEN connection");

    const soakMs = Number(process.env.GMUD_SOAK_MS ?? 0);
    if (soakMs > 0) {
      startWorker("notify");
      await waitFor(() => childLog.some((entry) => entry.event === "queue_listener_ready"));
      const started = Date.now();
      const startRss = childLog.find((entry) => entry.event === "worker_memory_usage").rssMb;
      let maxRss = startRss;
      let rounds = 0;
      while (Date.now() - started < soakMs) {
        await processed(await enqueue());
        assert.equal((await sessions()).length, 1);
        const rss = Number(readFileSync(`/proc/${child.pid}/status`, "utf8").match(/^VmRSS:\s+(\d+)/m)[1]) / 1024;
        maxRss = Math.max(maxRss, rss);
        rounds++;
        await delay(Math.min(5_000, Math.max(0, soakMs - (Date.now() - started))));
      }
      assert.equal(errors, 0);
      assert.ok(maxRss < 512);
      console.log(`T33: ${rounds} notification rounds / ${Math.round((Date.now() - started) / 1_000)} s; RSS startup ${startRss} MiB, peak ${maxRss.toFixed(1)} MiB; exactly one listener connection per sample`);
      await stopWorker();
    }
  } finally {
    await stopWorker();
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  }
}
