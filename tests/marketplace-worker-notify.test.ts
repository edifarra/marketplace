import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import defaults from "../scripts/marketplace-worker-defaults.json";

const workerSource = ts.transpileModule(readFileSync("scripts/marketplace-worker.ts", "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
}).outputText;

test("notification worker drains each lane, retains a signal during an empty capture and keeps independent timers", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const hour = 3_600_000;
  const subprocess = Object.assign(new EventEmitter(), {
    env: { MARKETPLACE_WORKER_QUEUE_MODE: "notify" },
    pid: 1,
    cwd: () => ".",
    memoryUsage: process.memoryUsage,
    uptime: () => 0
  });
  let ready!: () => void;
  let signal!: (queue: "incoming" | "outgoing") => void;
  let closed = false;
  let incomingWork = 10;
  let outgoingWork = 0;
  let duringEmptyCapture: (() => void) | undefined;
  let whileIncomingBusy: (() => Promise<void>) | undefined;
  const calls: string[] = [];
  const deadlines: Record<"incoming"|"outgoing", number[]> = {incoming:[],outgoing:[]};
  const deadlineReads: string[] = [];
  function due(queue: "incoming"|"outgoing") {
    const count=deadlines[queue].filter(at=>at<=Date.now()).length;
    deadlines[queue]=deadlines[queue].filter(at=>at>Date.now());
    return count;
  }
  const mocks: Record<string, unknown> = {
    "@next/env": { loadEnvConfig() {} },
    "../lib/supabase-admin": { supabaseAdmin:()=>({async rpc(name:string,args:{p_queue:"incoming"|"outgoing"}){
      assert.equal(name,"marketplace_queue_next_delay_ms");
      deadlineReads.push(args.p_queue);
      const next=Math.min(...deadlines[args.p_queue]);
      return {data:Number.isFinite(next)?Math.max(0,next-Date.now()):null,error:null};
    }}) },
    "./marketplace-worker-defaults.json": defaults,
    "./marketplace-queue-listener": {
      startMarketplaceQueueListener(_url: string, _ca: string, onReady: typeof ready, onQueue: typeof signal) {
        ready = onReady;
        signal = onQueue;
        return async () => { closed = true; };
      }
    },
    "../lib/marketplace-queue-worker": {
      async processMarketplaceQueue(limit: number, options: { includeFinancialRefresh: boolean }) {
        assert.equal(options.includeFinancialRefresh, true);
        calls.push("incoming");
        incomingWork += due("incoming");
        const claimed = Math.min(limit, incomingWork);
        incomingWork -= claimed;
        if (claimed > 0) await whileIncomingBusy?.();
        if (!claimed) duringEmptyCapture?.();
        return { claimed, processed: claimed, failed: 0, results: [] };
      }
    },
    "../lib/outgoing-activities": {
      async processOutgoingActivities(limit: number) {
        calls.push("outgoing");
        outgoingWork += due("outgoing");
        const claimed = Math.min(limit, outgoingWork);
        outgoingWork -= claimed;
        return { claimed, completed: claimed, failed: 0 };
      }
    },
    "../lib/marketplace-claim-service": { async reconcileMarketplaceClaims() { calls.push("claims"); } },
    "../lib/marketplace-conversations": { async reconcileEligibleMarketplaceMessages() { calls.push("messages"); } },
    "../lib/marketplace-case-reconciliation": {
      CASE_RECONCILIATION_MS: hour,
      async scheduleCaseReconciliation() { calls.push("cases"); return { drained: true }; }
    }
  };
  const count = (name: string) => calls.filter((call) => call === name).length;
  runInNewContext(workerSource, {
    exports: {},
    require(name: string) {
      assert.ok(Object.hasOwn(mocks, name), name);
      return mocks[name];
    },
    process: subprocess,
    console: { log() {} },
    Date,
    setTimeout,
    clearTimeout,
    setInterval(...args: Parameters<typeof setInterval>) {
      const timer = setInterval(...args);
      return Object.assign(timer, { unref() {} });
    },
    clearInterval
  });

  await flush();
  assert.equal(count("incoming"), 0);
  assert.equal(count("outgoing"), 0);
  ready();
  await flush();
  assert.equal(incomingWork, 0);
  assert.equal(count("incoming"), 3);
  assert.equal(count("outgoing"), 1);

  duringEmptyCapture = () => {
    duringEmptyCapture = undefined;
    incomingWork = 1;
    signal("incoming");
    signal("incoming");
  };
  signal("incoming");
  await flush();
  assert.equal(count("incoming"), 6);
  assert.equal(count("outgoing"), 1);

  outgoingWork = 1;
  t.mock.timers.tick(hour / 4);
  await flush();
  assert.equal(count("claims"), 2);
  assert.equal(count("outgoing"), 1);
  assert.equal(outgoingWork, 1);

  t.mock.timers.tick(hour / 4);
  await flush();
  t.mock.timers.tick(hour / 4);
  await flush();
  signal("incoming");
  await flush();
  assert.equal(count("incoming"), 7);
  t.mock.timers.tick(hour / 4);
  await flush();
  assert.equal(count("incoming"), 8);
  assert.equal(count("outgoing"), 3);
  assert.equal(outgoingWork, 0);
  assert.equal(count("claims"), 5);
  assert.equal(count("messages"), 2);
  assert.equal(count("cases"), 2);

  outgoingWork = 6;
  ready();
  await flush();
  assert.equal(count("incoming"), 9);
  assert.equal(count("outgoing"), 6);
  assert.equal(outgoingWork, 0);
  // The first queue stays busy across rounds while a signal arrives for the second.
  calls.length = 0;
  incomingWork = 30;
  let resume!: () => void;
  whileIncomingBusy = () => new Promise<void>((resolve) => { resume = resolve; });
  signal("incoming");
  await flush();
  assert.deepEqual(calls, ["incoming"]);
  outgoingWork = 30;
  signal("outgoing");
  signal("incoming");
  whileIncomingBusy = undefined;
  resume();
  await flush();
  assert.deepEqual(calls.slice(0, 12), Array.from({ length: 6 }, () => ["incoming", "outgoing"]).flat());
  assert.equal(incomingWork, 0);
  assert.equal(outgoingWork, 0);
  assert.equal(count("incoming"), 7);
  assert.equal(count("outgoing"), 7);

  // A persisted future retry wakes the lane without a notification at its due time.
  const start=Date.now();
  deadlines.incoming.push(start+300_000);
  deadlines.outgoing.push(start+180_000);
  ready(); // startup/reconnect reads durable deadlines
  await flush();
  const beforeIncoming=count("incoming"),beforeOutgoing=count("outgoing"),beforeReads=deadlineReads.length;
  t.mock.timers.tick(179_999);
  await flush();
  assert.equal(count("incoming"),beforeIncoming);
  assert.equal(count("outgoing"),beforeOutgoing);
  assert.equal(deadlineReads.length,beforeReads);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(count("outgoing"),beforeOutgoing+2);
  assert.equal(count("incoming"),beforeIncoming);
  // A fresh immediate sale is never deferred to an existing future retry.
  incomingWork=1;
  signal("incoming");
  await flush();
  assert.equal(count("incoming"),beforeIncoming+2);
  t.mock.timers.tick(120_000);
  await flush();
  assert.equal(count("incoming"),beforeIncoming+4);
  assert.equal(deadlines.incoming.length,0);
  assert.equal(deadlines.outgoing.length,0);
  // New future deadlines while idle arrive via normal signals, and an earlier
  // deadline replaces the current timer without waiting for the hourly sweep.
  const idleAt=Date.now();
  deadlines.incoming.push(idleAt+60_000);
  signal("incoming");
  await flush();
  deadlines.incoming.push(idleAt+20_000);
  signal("incoming");
  await flush();
  const countBeforeDue=count("incoming"), readsBeforeDue=deadlineReads.length;
  t.mock.timers.tick(19_999);
  await flush();
  assert.equal(count("incoming"),countBeforeDue);
  assert.equal(deadlineReads.length,readsBeforeDue);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(count("incoming"),countBeforeDue+2);
  t.mock.timers.tick(40_000);
  await flush();
  assert.equal(count("incoming"),countBeforeDue+4);
  assert.equal(deadlines.incoming.length,0);
  assert.equal(deadlines.outgoing.length,0);
  const finalIncoming=count("incoming"),finalOutgoing=count("outgoing");
  subprocess.emit("SIGTERM");
  await flush();
  assert.ok(closed);
  t.mock.timers.tick(hour);
  await flush();
  assert.equal(count("incoming"), finalIncoming);
  assert.equal(count("outgoing"), finalOutgoing);
});
