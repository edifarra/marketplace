import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = ts.transpileModule(readFileSync("scripts/marketplace-queue-listener.ts", "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

for (const [host, pooler] of [["db.example.supabase.co", false], ["aws-1.example.pooler.supabase.com", true]] as const) {
  test(`listener recovery and SQL traffic at ${host}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const hour = 3_600_000;
    const commands: string[] = [];
    const clients: FixtureClient[] = [];
    const ready: number[] = [];
    const signals: string[] = [];
    const logs: string[] = [];
    let dropSubscription = false;
    class FixtureClient extends EventEmitter {
      constructor(options: { keepAlive: boolean; keepAliveInitialDelayMillis: number; ssl: { rejectUnauthorized: boolean; servername: string } }) {
        super();
        assert.equal(options.keepAlive, true);
        assert.equal(options.keepAliveInitialDelayMillis, 30_000);
        assert.equal(options.ssl.rejectUnauthorized, true);
        assert.equal(options.ssl.servername, host);
        clients.push(this);
      }
      async connect() {}
      async end() { this.emit("end"); }
      async query(sql: string) {
        commands.push(sql);
        return { rows: [
          { channel: "marketplace_worker_incoming" },
          ...(dropSubscription ? [] : [{ channel: "marketplace_worker_outgoing" }])
        ] };
      }
    }
    const exports = {} as typeof import("../scripts/marketplace-queue-listener");
    runInNewContext(source, {
      exports,
      require(name: string) {
        return name === "pg" ? { Client: FixtureClient } : { readFileSync: () => "test CA" };
      },
      URL, setTimeout, clearTimeout, setInterval, clearInterval
    });
    const stop = exports.startMarketplaceQueueListener(
      `postgresql://listener@${host}:5432/postgres`,
      "fixture-ca",
      () => ready.push(clients.length),
      (queue) => signals.push(queue),
      (event) => logs.push(event)
    );
    try {
      await flush();
      assert.deepEqual(ready, [1]);
      assert.equal(commands.length, 2);
      t.mock.timers.tick(hour - 1);
      await flush();
      assert.equal(commands.length, 2);
      t.mock.timers.tick(1);
      await flush();
      assert.equal(commands.length, pooler ? 3 : 2);
      if (pooler) {
        dropSubscription = true;
        t.mock.timers.tick(hour);
        await flush();
        assert.equal(commands.at(-1), "SELECT pg_listening_channels() AS channel");
      } else {
        clients[0].emit("error", new Error("socket timeout"));
        await flush();
      }
      assert.ok(logs.includes("queue_listener_disconnected"));
      clients[0].emit("notification", { channel: "marketplace_worker_incoming" });
      assert.equal(signals.length, 0);
      t.mock.timers.tick(5_000);
      await flush();
      assert.deepEqual(ready, [1, 2]);
      clients[1].emit("notification", { channel: "marketplace_worker_outgoing" });
      assert.deepEqual(signals, ["outgoing"]);
    } finally {
      await stop();
    }
    t.mock.timers.tick(hour);
    await flush();
    assert.equal(clients.length, 2);
  });
}
