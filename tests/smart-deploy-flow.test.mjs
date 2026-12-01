import assert from 'node:assert/strict';
import test from 'node:test';
import { executeDeployment } from '../scripts/smart-deploy-flow.mjs';

function fixture(c, failAt, options = {}) {
  const calls = [];
  let published = options.published ?? false;
  let migrated = options.applied ?? false;
  let progress = options.progress;
  const io = Object.fromEntries(['preflight', 'validate', 'revalidate', 'verifyPublished', 'updateWorker', 'clearProgress'].map(name => [name, async () => step(name)]));
  function step(name) { calls.push(name); if (name === failAt) throw new Error(`failed ${name}`); }
  Object.assign(io, {
    confirm: async () => { step('confirm'); return options.answer ?? 'DEPLOY'; },
    loadProgress: async () => progress,
    saveProgress: async value => { step('saveProgress'); progress = structuredClone(value); },
    prepareMigrations: async () => step('prepareMigrations'),
    revalidateMigrations: async () => {
      step('revalidateMigrations');
      return options.neverConfirm ? false : migrated;
    },
    confirmMigrations: async () => { step('confirmMigrations'); return options.neverConfirm ? false : migrated; },
    migrate: async () => { step('migrate'); migrated = true; },
    isPublished: async () => published,
    push: async () => { step('push'); published = true; },
    waitVercel: async () => { step('waitVercel'); return 'deployment'; },
    complete: async state => { step('complete'); assert.equal(state.commit, 'target'); },
    canSupersede: async () => { step('canSupersede'); return options.canSupersede ?? true; }
  });
  const plan = { mode: options.mode ?? 'execute', target: 'target', base: 'base', classification: c, supersedeFrontend: options.supersedeFrontend };
  return { calls, io, plan, progress: () => progress };
}
for (const frontend of [false, true]) for (const migration of [false, true]) for (const worker of [false, true]) {
  test(`combination frontend=${frontend} migration=${migration} worker=${worker}`, async () => {
    const f = fixture({ frontend, migration, worker });
    await executeDeployment(f.plan, f.io);
    if (!frontend && !migration && !worker) return assert.deepEqual(f.calls, []);
    assert.equal(f.calls.includes('migrate'), migration);
    assert.equal(f.calls.includes('waitVercel'), frontend);
    assert.equal(f.calls.includes('updateWorker'), worker);
    assert.equal(f.calls.includes('complete'), true);
    if (migration) {
      assert.ok(f.calls.indexOf('prepareMigrations') < f.calls.indexOf('confirm'));
      assert.ok(f.calls.indexOf('revalidateMigrations') > f.calls.indexOf('confirm'));
      assert.ok(f.calls.indexOf('revalidateMigrations') < f.calls.indexOf('migrate'));
      assert.ok(f.calls.lastIndexOf('confirmMigrations') < f.calls.indexOf('push'));
    }
    if (frontend && worker) assert.ok(f.calls.indexOf('waitVercel') < f.calls.indexOf('updateWorker'));
    assert.ok(f.calls.indexOf('complete') > f.calls.indexOf('push'));
  });
}
for (const failAt of ['preflight', 'validate', 'confirm', 'revalidate', 'confirmMigrations', 'migrate', 'push', 'verifyPublished', 'waitVercel', 'updateWorker', 'complete']) {
  test(`failure ${failAt} stops subsequent actions`, async () => {
    const f = fixture({ frontend: true, migration: true, worker: true }, failAt);
    await assert.rejects(executeDeployment(f.plan, f.io));
    assert.equal(f.calls.at(-1), failAt);
    if (['preflight','validate','confirm','revalidate','confirmMigrations','migrate'].includes(failAt)) assert.equal(f.calls.includes('push'), false);
    if (failAt === 'waitVercel') assert.equal(f.calls.includes('updateWorker'), false);
    if (failAt !== 'complete') assert.equal(f.calls.includes('complete'), false);
  });
}
for (const mode of ['plan', 'dry-run']) test(`${mode} has zero side effects`, async () => {
  const f = fixture({ frontend: true, migration: true, worker: true }, null, { mode });
  await executeDeployment(f.plan, f.io); assert.deepEqual(f.calls, []);
});
test('confirmation cannot be replaced by yes', async () => {
  const f = fixture({ frontend: true }, null, { answer: 'yes' });
  await assert.rejects(executeDeployment(f.plan, f.io), /DEPLOY/);
  assert.equal(f.calls.includes('push'), false);
});
test('migration confirmation failure blocks push', async () => {
  const f = fixture({ migration: true }, null, { neverConfirm: true });
  await assert.rejects(executeDeployment(f.plan, f.io), /confirmation failed/);
  assert.equal(f.calls.includes('push'), false);
});
test('uncontrolled published migration commit is blocked', async () => {
  const f = fixture({ migration: true }, null, { published: true, applied: true });
  await assert.rejects(executeDeployment(f.plan, f.io), /already published/);
});
test('resume after Vercel failure does not repeat migration or push', async () => {
  const first = fixture({ frontend: true, migration: true, worker: true }, 'waitVercel');
  await assert.rejects(executeDeployment(first.plan, first.io));
  const next = fixture(first.plan.classification, null, { published: true, applied: true, progress: first.progress() });
  await executeDeployment(next.plan, next.io);
  assert.equal(next.calls.includes('migrate'), false);
  assert.equal(next.calls.includes('push'), false);
  assert.equal(next.calls.includes('waitVercel'), true);
});
test('unrelated partial deployment blocks execution', async () => {
  const f = fixture({ frontend: true }, null, { progress: { target: 'other', base: 'base' } });
  await assert.rejects(executeDeployment(f.plan, f.io), /another target/);
});
test('explicit frontend-only correction supersedes canceled target, preserving baseline until READY', async () => {
  const progress = { target: '364b312', base: 'base', pushed: true };
  const f = fixture({ frontend: true, worker: false, migration: false }, null, { progress, supersedeFrontend: '364b312' });
  await executeDeployment(f.plan, f.io);
  assert.deepEqual(f.progress().superseded, progress);
  assert.equal(f.calls.includes('migrate'), false);
  assert.equal(f.calls.includes('updateWorker'), false);
  assert.ok(f.calls.indexOf('complete') > f.calls.indexOf('waitVercel'));
});
for (const classification of [{ frontend: true, migration: true }, { frontend: true, worker: true }]) test('supersession cannot bypass migration/worker recovery', async () => {
  const f = fixture(classification, null, { progress: { target: 'old', base: 'base' }, supersedeFrontend: 'old' });
  await assert.rejects(executeDeployment(f.plan, f.io), /another target/);
  assert.equal(f.calls.includes('push'), false);
});
test('non-ancestor/unsafe previous target cannot be superseded', async () => {
  const f = fixture({ frontend: true }, null, { progress: { target: 'old', base: 'base' }, supersedeFrontend: 'old', canSupersede: false });
  await assert.rejects(executeDeployment(f.plan, f.io), /another target/);
});
test('failed corrective deployment preserves baseline and superseded progress', async () => {
  const progress = { target: 'old', base: 'base', pushed: true };
  const f = fixture({ frontend: true }, 'waitVercel', { progress, supersedeFrontend: 'old' });
  await assert.rejects(executeDeployment(f.plan, f.io));
  assert.equal(f.calls.includes('complete'), false);
  assert.deepEqual(f.progress().superseded, progress);
});

test('migration preparation failure blocks authorization and writes', async () => {
  const f = fixture(
    { frontend: true, migration: true, worker: true },
    'prepareMigrations'
  );

  await assert.rejects(
    executeDeployment(f.plan, f.io)
  );

  assert.equal(f.calls.includes('confirm'), false);
  assert.equal(f.calls.includes('migrate'), false);
  assert.equal(f.calls.includes('push'), false);
  assert.equal(f.calls.includes('complete'), false);
});

test('migration revalidation failure blocks all writes', async () => {
  const f = fixture(
    { frontend: true, migration: true, worker: true },
    'revalidateMigrations'
  );

  await assert.rejects(
    executeDeployment(f.plan, f.io)
  );

  assert.equal(f.calls.includes('confirm'), true);
  assert.equal(f.calls.includes('migrate'), false);
  assert.equal(f.calls.includes('push'), false);
  assert.equal(f.calls.includes('complete'), false);
});

test('cancelled migration deployment never applies SQL', async () => {
  const f = fixture(
    { migration: true },
    null,
    { answer: 'CANCEL' }
  );

  await assert.rejects(
    executeDeployment(f.plan, f.io),
    /DEPLOY/
  );

  assert.equal(f.calls.includes('prepareMigrations'), true);
  assert.equal(f.calls.includes('revalidateMigrations'), false);
  assert.equal(f.calls.includes('migrate'), false);
  assert.equal(f.calls.includes('push'), false);
});

test('already applied migrations never trigger another DB push', async () => {
  const f = fixture(
    { migration: true },
    null,
    { applied: true }
  );

  await executeDeployment(f.plan, f.io);

  assert.equal(f.calls.includes('prepareMigrations'), true);
  assert.equal(f.calls.includes('revalidateMigrations'), true);
  assert.equal(f.calls.includes('migrate'), false);
  assert.equal(f.calls.includes('push'), true);
});

test('deploy without migrations never invokes migration controller', async () => {
  const f = fixture({ frontend: true, worker: true });

  await executeDeployment(f.plan, f.io);

  for (const name of [
    'prepareMigrations',
    'revalidateMigrations',
    'confirmMigrations',
    'migrate'
  ]) {
    assert.equal(f.calls.includes(name), false);
  }
});

test('previously confirmed migration becoming pending blocks recovery', async () => {
  const f = fixture(
    { migration: true },
    null,
    {
      applied: false,
      published: false,
      progress: {
        target: 'target',
        base: 'base',
        migration: true
      }
    }
  );

  await assert.rejects(
    executeDeployment(f.plan, f.io),
    /Previously confirmed migrations became pending/
  );

  assert.equal(f.calls.includes('migrate'), false);
  assert.equal(f.calls.includes('push'), false);
  assert.equal(f.calls.includes('saveProgress'), false);
  assert.equal(f.calls.includes('complete'), false);
});

test('confirmed migration recovery before push does not repeat DB push', async () => {
  const f = fixture(
    { migration: true },
    null,
    {
      applied: true,
      published: false,
      progress: {
        target: 'target',
        base: 'base',
        migration: true
      }
    }
  );

  await executeDeployment(f.plan, f.io);

  assert.equal(f.calls.includes('migrate'), false);
  assert.equal(f.calls.includes('push'), true);
  assert.equal(f.calls.includes('complete'), true);
});

test('published target with pending migration blocks recovery', async () => {
  const f = fixture(
    { migration: true },
    null,
    {
      applied: false,
      published: true,
      progress: {
        target: 'target',
        base: 'base',
        migration: true,
        pushed: true
      }
    }
  );

  await assert.rejects(
    executeDeployment(f.plan, f.io)
  );

  assert.equal(f.calls.includes('migrate'), false);
  assert.equal(f.calls.includes('push'), false);
  assert.equal(f.calls.includes('complete'), false);
});

test('migration intent is persisted before database execution', async () => {
  const f = fixture({ migration: true });

  await executeDeployment(f.plan, f.io);

  assert.ok(f.calls.includes('saveProgress'));
  assert.ok(f.calls.includes('migrate'));

  assert.ok(
    f.calls.indexOf('saveProgress') <
    f.calls.indexOf('migrate')
  );
});

test('migration intent persistence failure blocks database execution', async () => {
  const f = fixture(
    { migration: true },
    'saveProgress'
  );

  await assert.rejects(
    executeDeployment(f.plan, f.io)
  );

  assert.equal(f.calls.includes('migrate'), false);
  assert.equal(f.calls.includes('push'), false);
  assert.equal(f.calls.includes('complete'), false);
});

test('failed database execution preserves recovery journal', async () => {
  const f = fixture(
    { migration: true },
    'migrate'
  );

  await assert.rejects(
    executeDeployment(f.plan, f.io)
  );

  assert.ok(f.calls.includes('saveProgress'));
  assert.equal(f.calls.includes('clearProgress'), false);
  assert.equal(f.calls.includes('push'), false);
  assert.equal(f.calls.includes('complete'), false);
});
