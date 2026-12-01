import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileWorker, hasStartupEvidence } from '../scripts/smart-worker-supervisor.mjs';

const NAME = 'marketplace-worker';

function fixture(options = {}) {
  const calls = [];

  const legacy = {
    name: NAME,
    pid: 100,
    pm2_env: {
      status: 'online',
      pm_exec_path: '/usr/bin/npm',
      exec_interpreter: 'none'
    }
  };

  const direct = {
    name: NAME,
    pid: 200,
    pm2_env: {
      status: 'online',
      pm_exec_path:
        '/opt/gestao-marketplace/scripts/marketplace-worker.ts',
      exec_interpreter: '/usr/bin/node'
    }
  };

  let apps = options.apps ?? [legacy];
  let transition = options.transition ?? null;

  const io = {
    run(command, args) {
      assert.equal(command, 'pm2');

      const action = args[0];

      calls.push(action);

      if (action === options.failAt) {
        throw new Error(`Injected failure: ${action}`);
      }

      switch (action) {
        case 'jlist':
          return JSON.stringify(apps);

        case 'stop':
          assert.equal(args[1], NAME);
          apps = [{
            ...legacy,
            pid: 0,
            pm2_env: {
              ...legacy.pm2_env,
              status: 'stopped'
            }
          }];
          return '';

        case 'delete':
          assert.equal(args[1], NAME);
          apps = [];
          return '';

        case 'start':
          assert.deepEqual(args, [
            'start', 'ecosystem.config.cjs', '--only', NAME
          ]);

          assert.equal(apps.length, 0);

          apps = [direct];
          return '';

        case 'restart':
          assert.deepEqual(args, [
            'restart', 'ecosystem.config.cjs',
            '--only', NAME, '--update-env'
          ]);

          apps = [direct];
          return '';

        default:
          throw new Error(`Unexpected command: ${action}`);
      }
    },

    loadTransition() {
      calls.push('load-transition');
      return transition;
    },

    validateConfiguration() {
      calls.push('validate-config');

      if (options.invalidConfig) {
        throw new Error('Invalid configuration');
      }
    },

    directArchitecture(worker) {
      return worker.pm2_env.pm_exec_path ===
        direct.pm2_env.pm_exec_path &&
        worker.pm2_env.exec_interpreter === '/usr/bin/node';
    },

    legacyArchitecture(worker) {
      return worker.pm2_env.pm_exec_path === '/usr/bin/npm' &&
        worker.pm2_env.exec_interpreter === 'none';
    },

    processTree(pid) {
      calls.push('process-tree');
      assert.equal(pid, 100);

      return options.currentPids ?? [100, 101, 102];
    },

    beginTransition(oldPids) {
      calls.push('begin-transition');

      transition = { oldPids };

      return transition;
    },

    assertStopped(pids) {
      calls.push('assert-stopped');

      assert.deepEqual(pids, [100, 101, 102]);

      if (options.survivingProcess) {
        throw new Error('Old process still exists');
      }
    },

    validateStability() {
      calls.push('validate-stability');

      if (options.unstable) {
        throw new Error('Worker PID changed');
      }

      assert.equal(apps.length, 1);
      assert.equal(apps[0].pid, 200);

      return 200;
    },

    persistConfiguration(pid) {
      calls.push('persist');
      assert.equal(pid, 200);

      if (options.persistFailure) {
        throw new Error('Persistence failed');
      }
    },

    finishTransition() {
      calls.push('finish-transition');
      transition = null;
    }
  };

  return {
    io,
    calls,
    legacy,
    direct,
    transition: () => transition
  };
}

test('legacy worker is replaced without overlapping processes', () => {
  const f = fixture();

  reconcileWorker(f.io);

  assert.deepEqual(f.calls, [
    'validate-config',
    'jlist',
    'load-transition',
    'process-tree',
    'begin-transition',
    'stop',
    'assert-stopped',
    'delete',
    'jlist',
    'assert-stopped',
    'start',
    'validate-stability',
    'persist',
    'finish-transition'
  ]);

  assert.equal(f.transition(), null);
});

test('direct worker is restarted without stop or delete', () => {
  const direct = fixture().direct;
  const f = fixture({ apps: [direct] });

  reconcileWorker(f.io);

  assert.deepEqual(f.calls, [
    'validate-config',
    'jlist',
    'load-transition',
    'restart',
    'validate-stability',
    'persist',
    'finish-transition'
  ]);
});

test('invalid configuration blocks all PM2 operations', () => {
  const f = fixture({ invalidConfig: true });

  assert.throws(() => reconcileWorker(f.io), /configuration/);

  assert.deepEqual(f.calls, ['validate-config']);
});

test('surviving legacy process blocks delete and start', () => {
  const f = fixture({ survivingProcess: true });

  assert.throws(() => reconcileWorker(f.io), /still exists/);

  assert.ok(f.calls.includes('stop'));
  assert.ok(!f.calls.includes('delete'));
  assert.ok(!f.calls.includes('start'));
  assert.ok(!f.calls.includes('persist'));
  assert.ok(f.transition());
});

test('missing worker with transition record can recover', () => {
  const f = fixture({
    apps: [],
    transition: { oldPids: [100, 101, 102] }
  });

  reconcileWorker(f.io);

  assert.deepEqual(f.calls, [
    'validate-config',
    'jlist',
    'load-transition',
    'assert-stopped',
    'start',
    'validate-stability',
    'persist',
    'finish-transition'
  ]);

  assert.equal(f.transition(), null);
});

test('missing worker without transition record is blocked', () => {
  const f = fixture({ apps: [] });

  assert.throws(
    () => reconcileWorker(f.io),
    /without recovery record/
  );

  assert.ok(!f.calls.includes('start'));
});

test('unstable worker cannot be persisted', () => {
  const f = fixture({ unstable: true });

  assert.throws(() => reconcileWorker(f.io), /PID changed/);

  assert.ok(!f.calls.includes('persist'));
  assert.ok(!f.calls.includes('finish-transition'));
  assert.ok(f.transition());
});

test('persistence failure preserves transition record', () => {
  const f = fixture({ persistFailure: true });

  assert.throws(() => reconcileWorker(f.io), /Persistence failed/);

  assert.ok(!f.calls.includes('finish-transition'));
  assert.ok(f.transition());
});

test('foreign PM2 application blocks all mutations', () => {
  const f = fixture({
    apps: [{ name: 'foreign-application', pid: 300 }]
  });

  assert.throws(
    () => reconcileWorker(f.io),
    /Unexpected applications/
  );

  assert.deepEqual(f.calls, [
    'validate-config',
    'jlist'
  ]);
});

test('duplicate PM2 applications block all mutations', () => {
  const legacy = fixture().legacy;
  const f = fixture({ apps: [legacy, legacy] });

  assert.throws(
    () => reconcileWorker(f.io),
    /Unexpected applications/
  );

  assert.deepEqual(f.calls, [
    'validate-config',
    'jlist'
  ]);
});

test('failed start preserves recovery record', () => {
  const f = fixture({ failAt: 'start' });

  assert.throws(
    () => reconcileWorker(f.io),
    /Injected failure: start/
  );

  assert.ok(f.calls.includes('delete'));
  assert.ok(!f.calls.includes('persist'));
  assert.ok(!f.calls.includes('finish-transition'));
  assert.ok(f.transition());
});

test('changed legacy process tree blocks transition resume', () => {
  const f = fixture({
    transition: { oldPids: [100, 101, 102] },
    currentPids: [100, 101, 102, 999]
  });

  assert.throws(
    () => reconcileWorker(f.io),
    /process tree changed/
  );

  assert.ok(!f.calls.includes('stop'));
  assert.ok(!f.calls.includes('delete'));
  assert.ok(!f.calls.includes('start'));
});


const startupNow = 1800000060000;
const startupTime = startupNow - 15000;

function startupEvent(overrides = {}) {
  return JSON.stringify({
    timestamp: new Date(startupTime + 1000).toISOString(),
    service: 'marketplace-worker',
    event: 'worker_started',
    pid: 200,
    ...overrides
  });
}

test('startup evidence accepts current worker initialization', () => {
  assert.equal(
    hasStartupEvidence(
      startupEvent(), 200, startupTime, startupNow
    ),
    true
  );
});

test('startup evidence rejects incorrect PID', () => {
  assert.equal(
    hasStartupEvidence(
      startupEvent({ pid: 999 }), 200, startupTime, startupNow
    ),
    false
  );
});

test('startup evidence rejects stale initialization', () => {
  const event = startupEvent({
    timestamp: new Date(startupTime - 1000).toISOString()
  });

  assert.equal(
    hasStartupEvidence(event, 200, startupTime, startupNow),
    false
  );
});

test('startup evidence rejects unrelated events and services', () => {
  for (const event of [
    startupEvent({ event: 'configuration_validated' }),
    startupEvent({ event: 'worker_memory_usage' }),
    startupEvent({ service: 'another-service' })
  ]) {
    assert.equal(
      hasStartupEvidence(event, 200, startupTime, startupNow),
      false
    );
  }
});

test('startup evidence rejects invalid or future timestamps', () => {
  for (const timestamp of [
    'invalid-date',
    new Date(startupNow + 1000).toISOString()
  ]) {
    assert.equal(
      hasStartupEvidence(
        startupEvent({ timestamp }), 200, startupTime, startupNow
      ),
      false
    );
  }
});

test('startup evidence ignores malformed log lines', () => {
  const output = [
    'invalid JSON',
    '',
    startupEvent(),
    '{"incomplete":'
  ].join('\n');

  assert.equal(
    hasStartupEvidence(output, 200, startupTime, startupNow),
    true
  );
});

test('startup evidence rejects missing logs', () => {
  assert.equal(
    hasStartupEvidence('', 200, startupTime, startupNow),
    false
  );
});
