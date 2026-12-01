import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMigrationController
} from '../scripts/smart-migration-controller.mjs';

const projectRef = 'abcdefghijklmnopqrst';

const old = {
  version: '20260101000000',
  filename: '20260101000000_old.sql',
  blob: 'a'.repeat(40)
};

const first = {
  version: '20260102000000',
  filename: '20260102000000_first.sql',
  blob: 'b'.repeat(40)
};

const second = {
  version: '20260103000000',
  filename: '20260103000000_second.sql',
  blob: 'c'.repeat(40)
};

function fixture() {
  const calls = [];

  const state = {
    projectRef,
    cliVersion: '3.2.0',
    applied: [old.version],
    pending: [first.version, second.version],
    workspaceValid: true,
    dryRunValid: true,
    failApply: false,
    onDryRun: null
  };

  const authorization = {
    base: 'd'.repeat(40),
    target: 'e'.repeat(40),
    inventory: [old, first, second],
    authorized: [first, second]
  };

  const controller = createMigrationController({
    authorization,
    linkedProject: projectRef,

    assertProject() {
      calls.push('project');

      if (state.projectRef !== projectRef) {
        throw new Error('Project changed');
      }
    },

    assertWorkspace() {
      calls.push('workspace');

      if (!state.workspaceValid) {
        throw new Error('Workspace changed');
      }
    },

    readHistory() {
      calls.push('history');

      return {
        projectRef: state.projectRef,
        cliVersion: state.cliVersion,
        applied: [...state.applied],
        pending: [...state.pending]
      };
    },

    dryRun() {
      calls.push('dry-run');

      const files = authorization.authorized
        .filter(e => state.pending.includes(e.version))
        .map(e => e.filename);

      const result = {
        status: state.dryRunValid ? 0 : 1,
        stdout: 'Finished supabase db push.',
        stderr: [
          `Target: project test (${projectRef}) \u00b7 production`,
          'Initialising login role...',
          'DRY RUN: migrations will *not* be pushed to the database.',
          'Would push these migrations:',
          ...files.map(file => `\u2022 ${file}`)
        ].join('\n')
      };

      state.onDryRun?.();

      return result;
    },

    apply(args) {
      calls.push('apply');

      assert.deepEqual(args, [
        'db', 'push', '--remote', '--include-all',
        '--skip-vault', '--yes'
      ]);

      if (state.failApply) {
        throw new Error('Migration execution failed');
      }

      state.applied.push(...state.pending);
      state.pending = [];
    }
  });

  return { controller, state, calls };
}

test('preparation performs no database writes', () => {
  const f = fixture();

  const plan = f.controller.prepare();

  assert.equal(plan.pendingCount, 2);
  assert.equal(plan.appliedCount, 1);
  assert.equal(f.calls.includes('apply'), false);
});

test('exact prepared plan can execute and confirm', () => {
  const f = fixture();

  f.controller.prepare();
  assert.equal(f.controller.revalidate(), false);

  f.controller.execute();

  assert.equal(f.controller.confirmApplied(), true);
  assert.equal(
    f.calls.filter(c => c === 'apply').length,
    1
  );
});

test('execute without preparation is blocked', () => {
  const f = fixture();

  assert.throws(() => f.controller.execute());
  assert.equal(f.calls.includes('apply'), false);
});

test('legacy pending migration blocks preparation', () => {
  const f = fixture();

  f.state.applied = [];
  f.state.pending.push(old.version);

  assert.throws(() => f.controller.prepare());
  assert.equal(f.calls.includes('apply'), false);
});

test('history change after preparation blocks execution', () => {
  const f = fixture();

  f.controller.prepare();

  f.state.pending.shift();
  f.state.applied.push(first.version);

  assert.throws(
    () => f.controller.execute(),
    /history changed/
  );

  assert.equal(f.calls.includes('apply'), false);
});

test('newly prepared partial recovery only applies remaining migration', () => {
  const f = fixture();

  f.state.pending.shift();
  f.state.applied.push(first.version);

  const plan = f.controller.prepare();

  assert.equal(plan.pendingCount, 1);
  assert.equal(
    plan.migrations[0].version,
    second.version
  );

  f.controller.execute();

  assert.equal(f.controller.confirmApplied(), true);
});

test('all applied migrations need no dry-run or push', () => {
  const f = fixture();

  f.state.applied.push(...f.state.pending);
  f.state.pending = [];

  const plan = f.controller.prepare();

  assert.equal(plan.pendingCount, 0);
  assert.equal(f.controller.revalidate(), true);
  assert.equal(f.controller.confirmApplied(), true);
  assert.equal(f.calls.includes('dry-run'), false);
  assert.equal(f.calls.includes('apply'), false);
});

test('workspace mutation blocks execution', () => {
  const f = fixture();

  f.controller.prepare();

  f.state.workspaceValid = false;

  assert.throws(() => f.controller.execute());
  assert.equal(f.calls.includes('apply'), false);
});

test('linked project mutation blocks execution', () => {
  const f = fixture();

  f.controller.prepare();

  f.state.projectRef = 'zyxwvutsrqponmlkjihg';

  assert.throws(() => f.controller.execute());
  assert.equal(f.calls.includes('apply'), false);
});

test('failed execution dry-run blocks apply', () => {
  const f = fixture();

  f.controller.prepare();

  f.state.dryRunValid = false;

  assert.throws(() => f.controller.execute());
  assert.equal(f.calls.includes('apply'), false);
});

test('history mutation during preparation is blocked', () => {
  const f = fixture();

  f.state.onDryRun = () => {
    f.state.applied.push(f.state.pending.shift());
  };

  assert.throws(
    () => f.controller.prepare(),
    /history changed/
  );

  assert.equal(f.calls.includes('apply'), false);
});

test('history mutation during final dry-run is blocked', () => {
  const f = fixture();

  f.controller.prepare();

  f.state.onDryRun = () => {
    f.state.applied.push(f.state.pending.shift());
  };

  assert.throws(
    () => f.controller.execute(),
    /history changed/
  );

  assert.equal(f.calls.includes('apply'), false);
});

test('failed application cannot be repeated in same execution', () => {
  const f = fixture();

  f.controller.prepare();

  f.state.failApply = true;

  assert.throws(() => f.controller.execute());

  assert.throws(
    () => f.controller.execute(),
    /already attempted/
  );

  assert.equal(
    f.calls.filter(c => c === 'apply').length,
    1
  );
});

test('returned plan cannot mutate internal authorization', () => {
  const f = fixture();

  const plan = f.controller.prepare();

  plan.migrations.length = 0;
  plan.pendingCount = 0;

  f.controller.execute();

  assert.equal(f.controller.confirmApplied(), true);
});

test('pending migrations prevent final confirmation', () => {
  const f = fixture();

  f.controller.prepare();

  assert.equal(f.controller.confirmApplied(), false);
});

test('CLI version change blocks execution', () => {
  const f = fixture();

  f.controller.prepare();

  f.state.cliVersion = '3.4.0';

  assert.throws(() => f.controller.execute());
  assert.equal(f.calls.includes('apply'), false);
});
