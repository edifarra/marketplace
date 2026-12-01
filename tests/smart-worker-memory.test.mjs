import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import fs from 'node:fs';
import ts from 'typescript';

const source = fs.readFileSync(
  new URL('../scripts/marketplace-worker.ts', import.meta.url),
  'utf8'
);

const start = source.indexOf('const MEMORY_LOG_INTERVAL_MS');
const end = source.indexOf('let running = true;', start);

assert.ok(start >= 0 && end > start);

const compiled = ts.transpileModule(
  source.slice(start, end),
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022
    }
  }
).outputText;

function fixture() {
  const events = [];
  const timers = [];
  const cleared = [];

  let uptime = 10;

  const context = vm.createContext({
    process: {
      pid: 12345,
      uptime: () => uptime,
      memoryUsage: () => ({
        rss: 256 * 1024 * 1024,
        heapUsed: 128 * 1024 * 1024,
        heapTotal: 192 * 1024 * 1024,
        external: 16 * 1024 * 1024,
        arrayBuffers: 8 * 1024 * 1024
      })
    },

    log(event, details) {
      events.push({ event, ...details });
    },

    setInterval(callback, interval) {
      const timer = {
        callback,
        interval,
        unreferenced: false,
        unref() {
          this.unreferenced = true;
        }
      };

      timers.push(timer);

      return timer;
    },

    clearInterval(timer) {
      cleared.push(timer);
    }
  });

  vm.runInContext(compiled, context);

  return {
    events,
    timers,
    cleared,
    setUptime(value) {
      uptime = value;
    },
    start() {
      vm.runInContext('startMemoryTelemetry()', context);
    },
    stop() {
      vm.runInContext('stopMemoryTelemetry()', context);
    }
  };
}

test('memory telemetry emits an immediate measurement', () => {
  const f = fixture();

  f.start();

  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].event, 'worker_memory_usage');
  assert.equal(f.events[0].pid, 12345);
  assert.equal(f.events[0].rssMb, 256);
  assert.equal(f.events[0].heapUsedMb, 128);
  assert.equal(f.events[0].heapTotalMb, 192);
  assert.equal(f.events[0].externalMb, 16);
  assert.equal(f.events[0].arrayBuffersMb, 8);
  assert.equal(f.events[0].uptimeSeconds, 10);
});

test('memory telemetry schedules every five minutes', () => {
  const f = fixture();

  f.start();

  assert.equal(f.timers.length, 1);
  assert.equal(f.timers[0].interval, 300000);
});

test('memory telemetry does not prevent process shutdown', () => {
  const f = fixture();

  f.start();

  assert.equal(f.timers[0].unreferenced, true);
});

test('memory telemetry does not create duplicate timers', () => {
  const f = fixture();

  f.start();
  f.start();
  f.start();

  assert.equal(f.timers.length, 1);
  assert.equal(f.events.length, 1);
});

test('memory telemetry emits subsequent measurements', () => {
  const f = fixture();

  f.start();

  f.setUptime(310);
  f.timers[0].callback();

  assert.equal(f.events.length, 2);
  assert.equal(f.events[1].uptimeSeconds, 310);
});

test('memory telemetry clears its timer on shutdown', () => {
  const f = fixture();

  f.start();
  f.stop();
  f.stop();

  assert.equal(f.cleared.length, 1);
  assert.equal(f.cleared[0], f.timers[0]);
});

test('memory telemetry can restart after cleanup', () => {
  const f = fixture();

  f.start();
  f.stop();
  f.start();

  assert.equal(f.timers.length, 2);
  assert.equal(f.cleared.length, 1);
  assert.equal(f.events.length, 2);
});
