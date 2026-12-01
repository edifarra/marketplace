import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';

const NAME = 'marketplace-worker';
const ROOT = '/opt/gestao-marketplace';
const SCRIPT = path.join(ROOT, 'scripts/marketplace-worker.ts');
const NODE = '/usr/bin/node';
const ECOSYSTEM = 'ecosystem.config.cjs';

function run(command, args) {
  const longOperation =
    command === 'pm2' &&
    ['stop', 'restart'].includes(args[0]);

  const timeout = longOperation ? 660_000 : 30_000;

  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout,
    maxBuffer: 8 * 1024 * 1024
  });

  if (result.error || result.status !== 0) {
    throw new Error(`Command failed: ${command} ${args.join(' ')}`);
  }

  return result.stdout || '';
}

function workers() {
  return JSON.parse(run('pm2', ['jlist']))
    .filter(p => p.name === NAME);
}

function directArchitecture(worker) {
  return worker.pm2_env.pm_exec_path === SCRIPT &&
    worker.pm2_env.exec_interpreter === NODE;
}

function legacyArchitecture(worker) {
  return worker.pm2_env.pm_exec_path === '/usr/bin/npm' &&
    worker.pm2_env.exec_interpreter === 'none';
}

function processTree(pid) {
  const rows = run('ps', ['-eo', 'pid=,ppid='])
    .trim()
    .split(/\r?\n/)
    .map(line => line.trim().split(/\s+/).map(Number));

  const result = new Set([pid]);

  let changed = true;

  while (changed) {
    changed = false;

    for (const [child, parent] of rows) {
      if (result.has(parent) && !result.has(child)) {
        result.add(child);
        changed = true;
      }
    }
  }

  return [...result];
}

function assertStopped(pids) {
  for (const pid of pids) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') continue;
      throw error;
    }

    throw new Error(`Old worker process still exists: ${pid}`);
  }
}

function assertExclusiveDaemon() {
  const apps = JSON.parse(run('pm2', ['jlist']));

  if (apps.length !== 1 || apps[0].name !== NAME) {
    throw new Error('PM2 root daemon is not exclusive to marketplace-worker.');
  }
}

function validateConfiguration() {
  const result = spawnSync(NODE, [
    '--require', './scripts/register-server-only.cjs',
    '--import', 'tsx',
    SCRIPT
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      MARKETPLACE_WORKER_VALIDATE_ONLY: '1'
    }
  });

  if (result.error ||
      result.status !== 0 ||
      !result.stdout?.includes('"event":"configuration_validated"') ||
      result.stdout?.includes('"event":"worker_started"')) {
    throw new Error('Worker configuration validation failed.');
  }

  console.log('WORKER_SUPERVISOR_CONFIGURATION_VALIDATED');
}

function assertHealthyWorker(expectedPid) {
  const apps = workers();

  if (apps.length !== 1) {
    throw new Error('Expected exactly one healthy worker.');
  }

  const worker = apps[0];

  if (!directArchitecture(worker) ||
      worker.pm2_env.status !== 'online' ||
      worker.pm2_env.pm_cwd !== ROOT ||
      worker.pm2_env.exec_mode !== 'fork_mode' ||
      worker.pm2_env.kill_timeout !== 600000 ||
      JSON.stringify(worker.pm2_env.node_args) !==
        JSON.stringify([
          '--require',
          './scripts/register-server-only.cjs',
          '--import',
          'tsx'
        ]) ||
      worker.pm2_env.max_memory_restart !== 536870912 ||
      !Number.isInteger(worker.pid) ||
      worker.pid <= 1) {
    throw new Error('Worker health validation failed.');
  }

  if (expectedPid !== undefined && worker.pid !== expectedPid) {
    throw new Error('Worker PID changed during stability validation.');
  }

  process.kill(worker.pid, 0);

  return worker.pid;
}

export function hasStartupEvidence(text, pid, startedAt, now = Date.now()) {
  if (!Number.isInteger(pid) || pid <= 1 ||
      !Number.isFinite(startedAt) || startedAt <= 0 ||
      startedAt > now) {
    return false;
  }

  return text.split(/\r?\n/).some(line => {
    try {
      const event = JSON.parse(line);
      const timestamp = Date.parse(event.timestamp);

      return event.service === NAME &&
        event.event === 'worker_started' &&
        event.pid === pid &&
        Number.isFinite(timestamp) &&
        timestamp >= startedAt &&
        timestamp <= now;
    } catch {
      return false;
    }
  });
}

function assertStartupEvidence(pid) {
  const apps = workers();

  if (apps.length !== 1 || apps[0].pid !== pid) {
    throw new Error('Worker changed before startup verification.');
  }

  const env = apps[0].pm2_env;
  const logPath = env.pm_out_log_path;

  if (typeof logPath !== 'string' ||
      !logPath.startsWith('/root/.pm2/logs/')) {
    throw new Error('Unexpected worker log path.');
  }

  const output = run('tail', ['-c', '4194304', '--', logPath]);

  if (!hasStartupEvidence(output, pid, env.pm_uptime)) {
    throw new Error('Fresh worker startup evidence unavailable.');
  }

  assertHealthyWorker(pid);

  console.log(`WORKER_SUPERVISOR_STARTUP_CONFIRMED=${pid}`);
}

function validateStability() {
  const pid = assertHealthyWorker();

  for (let attempt = 0; attempt < 5; attempt++) {
    run('sleep', ['3']);
    assertHealthyWorker(pid);
  }

  assertStartupEvidence(pid);

  console.log(`WORKER_SUPERVISOR_STABLE_PID=${pid}`);

  return pid;
}

function persistConfiguration(pid) {
  assertExclusiveDaemon();
  assertHealthyWorker(pid);

  run('pm2', ['save']);

  const dump = JSON.parse(
    readFileSync('/root/.pm2/dump.pm2', 'utf8')
  );

  if (dump.length !== 1 ||
      dump[0].name !== NAME ||
      dump[0].pm_exec_path !== SCRIPT ||
      dump[0].exec_interpreter !== NODE ||
      dump[0].max_memory_restart !== 536870912 ||
      dump[0].pm_cwd !== ROOT) {
    throw new Error('Persisted PM2 configuration validation failed.');
  }

  assertHealthyWorker(pid);

  console.log('WORKER_SUPERVISOR_PERSISTED');
}

const TRANSITION_FILE =
  '/root/.pm2/marketplace-worker-transition.json';

function currentCommit() {
  return run('git', ['rev-parse', 'HEAD']).trim();
}

function currentBootId() {
  return readFileSync(
    '/proc/sys/kernel/random/boot_id', 'utf8'
  ).trim();
}

function loadTransition() {
  if (!existsSync(TRANSITION_FILE)) return null;

  const record = JSON.parse(
    readFileSync(TRANSITION_FILE, 'utf8')
  );

  if (record.commit !== currentCommit() ||
      record.bootId !== currentBootId() ||
      !Array.isArray(record.oldPids) ||
      record.oldPids.length === 0 ||
      !record.oldPids.every(
        pid => Number.isInteger(pid) && pid > 1
      )) {
    throw new Error('Invalid transition record. Manual recovery required.');
  }

  return record;
}

function beginTransition(oldPids) {
  const record = {
    commit: currentCommit(),
    bootId: currentBootId(),
    oldPids,
    createdAt: new Date().toISOString()
  };

  writeFileSync(
    TRANSITION_FILE,
    JSON.stringify(record),
    { flag: 'wx', mode: 0o600, flush: true }
  );

  return record;
}

function finishTransition() {
  if (existsSync(TRANSITION_FILE)) {
    unlinkSync(TRANSITION_FILE);
  }
}

function main() {
  if (process.platform !== 'linux' || process.getuid() !== 0) {
    throw new Error('Worker supervisor requires the root Linux environment.');
  }

  if (process.cwd() !== ROOT) {
    throw new Error('Unexpected worker workspace.');
  }

  if (process.env.PM2_HOME &&
      process.env.PM2_HOME !== '/root/.pm2') {
    throw new Error('Unexpected PM2 home.');
  }

  process.env.PM2_HOME = '/root/.pm2';

  if (process.env.MARKETPLACE_WORKER_VALIDATE_ONLY === '1') {
    throw new Error('Unsafe validate-only environment.');
  }

  reconcileWorker({
    run,
    loadTransition,
    validateConfiguration,
    directArchitecture,
    legacyArchitecture,
    assertStopped,
    beginTransition,
    processTree,
    validateStability,
    persistConfiguration,
    finishTransition
  });
}

export function reconcileWorker({
  run,
  loadTransition,
  validateConfiguration,
  directArchitecture,
  legacyArchitecture,
  assertStopped,
  beginTransition,
  processTree,
  validateStability,
  persistConfiguration,
  finishTransition
}) {

  validateConfiguration();

  const apps = JSON.parse(run('pm2', ['jlist']));

  if (apps.length > 1 ||
      apps.some(app => app.name !== NAME)) {
    throw new Error('Unexpected applications in PM2 root daemon.');
  }

  let transition = loadTransition();



  const worker = apps[0];

  if (!worker) {
    if (!transition) {
      throw new Error('Missing worker without recovery record.');
    }

    console.log('WORKER_SUPERVISOR_ACTION=recover');

    assertStopped(transition.oldPids);

    run('pm2', [
      'start', ECOSYSTEM, '--only', NAME
    ]);

  } else if (directArchitecture(worker)) {
    if (transition) {
      assertStopped(transition.oldPids);
    }

    console.log('WORKER_SUPERVISOR_ACTION=restart');

    run('pm2', [
      'restart', ECOSYSTEM,
      '--only', NAME, '--update-env'
    ]);

  } else if (legacyArchitecture(worker)) {
    console.log('WORKER_SUPERVISOR_ACTION=replace');

    if (worker.pm2_env.status === 'online') {
      if (!Number.isInteger(worker.pid) || worker.pid <= 1) {
        throw new Error('Invalid legacy worker PID.');
      }

      if (!transition) {
        transition = beginTransition(processTree(worker.pid));
      } else {
        const currentPids = processTree(worker.pid);

        if (currentPids.some(pid => !transition.oldPids.includes(pid))) {
          throw new Error('Legacy process tree changed. Manual recovery required.');
        }
      }

      run('pm2', ['stop', NAME]);

    } else if (
      worker.pm2_env.status !== 'stopped' ||
      worker.pid !== 0 ||
      !transition
    ) {
      throw new Error('Unsafe legacy worker state.');
    }

    assertStopped(transition.oldPids);

    run('pm2', ['delete', NAME]);

    if (JSON.parse(run('pm2', ['jlist'])).length !== 0) {
      throw new Error('PM2 daemon is not empty.');
    }

    assertStopped(transition.oldPids);

    run('pm2', [
      'start', ECOSYSTEM, '--only', NAME
    ]);

  } else {
    throw new Error('Unrecognized worker architecture.');
  }

  const stablePid = validateStability();

  persistConfiguration(stablePid);

  finishTransition();

  console.log('WORKER_SUPERVISOR_CONFIRMED');
}

if (process.argv[1] &&
    import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(`WORKER_SUPERVISOR_FAILED: ${error.message}`);
    process.exitCode = 1;
  }
}
