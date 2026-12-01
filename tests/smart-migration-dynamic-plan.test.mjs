import test from 'node:test';
import assert from 'node:assert/strict';

import {
  validateAuthorizedMigrationPlan as validate
} from '../scripts/smart-migration-confirmation.mjs';

const projectRef = 'abcdefghijklmnopqrst';

const authorized = [
  {
    version: '20260102000000',
    filename: '20260102000000_first.sql'
  },
  {
    version: '20260104000000',
    filename: '20260104000000_second.sql'
  }
];

const history = {
  projectRef,
  cliVersion: '3.2.0',
  pending: authorized.map(entry => entry.version)
};

const filenames = authorized.map(entry => entry.filename);

const result = {
  status: 0,
  signal: null,
  stdout: 'Finished supabase db push.',
  stderr: [
    `Target: project test (${projectRef}) \u00b7 production`,
    'Initialising login role...',
    'DRY RUN: migrations will *not* be pushed to the database.',
    'Would push these migrations:',
    ...filenames.map(filename => `\u2022 ${filename}`)
  ].join('\n')
};

const expectedArgs = [
  'db', 'push', '--remote', '--include-all',
  '--skip-vault', '--yes'
];

const structured = {
  upToDate: false,
  dryRun: true,
  migrations: filenames,
  seeds: [],
  roles: [],
  message: 'Finished supabase db push.',
  target: {
    kind: 'linked',
    project_ref: projectRef,
    project_name: 'test',
    environment: 'production'
  }
};

test('multiple authorized migrations accept exact text plan', () => {
  assert.deepEqual(
    validate(history, result, authorized),
    expectedArgs
  );
});

test('multiple authorized migrations accept exact structured plan', () => {
  assert.deepEqual(
    validate(
      history,
      { ...result, stdout: JSON.stringify(structured) },
      authorized
    ),
    expectedArgs
  );
});

test('single remaining migration supports partial recovery', () => {
  const remaining = authorized.slice(1);

  const partialHistory = {
    ...history,
    pending: [remaining[0].version]
  };

  const partialResult = {
    ...result,
    stderr: result.stderr
      .split('\n')
      .filter(line => !line.includes(filenames[0]))
      .join('\n')
  };

  assert.deepEqual(
    validate(partialHistory, partialResult, remaining),
    expectedArgs
  );
});

test('empty authorization cannot produce DB push arguments', () => {
  assert.throws(() =>
    validate(
      { ...history, pending: [] },
      result,
      []
    )
  );
});

test('legacy pending migration blocks execution', () => {
  assert.throws(() =>
    validate({
      ...history,
      pending: [...history.pending, '20260101000000']
    }, result, authorized)
  );
});

test('missing authorized pending migration is rejected', () => {
  assert.throws(() =>
    validate({
      ...history,
      pending: history.pending.slice(1)
    }, result, authorized)
  );
});

test('duplicate pending migration is rejected', () => {
  assert.throws(() =>
    validate({
      ...history,
      pending: [...history.pending, history.pending[0]]
    }, result, authorized)
  );
});

test('duplicate authorized entry is rejected', () => {
  assert.throws(() =>
    validate(history, result, [
      ...authorized,
      authorized[0]
    ])
  );
});

test('invalid migration filename is rejected', () => {
  assert.throws(() =>
    validate(history, result, [
      { ...authorized[0], filename: '../unsafe.sql' },
      authorized[1]
    ])
  );
});

test('unknown CLI version is rejected', () => {
  assert.throws(() =>
    validate({
      ...history,
      cliVersion: '3.4.0'
    }, result, authorized)
  );
});

test('different Supabase project is rejected', () => {
  assert.throws(() =>
    validate(history, {
      ...result,
      stderr: result.stderr.replace(
        projectRef, 'zyxwvutsrqponmlkjihg'
      )
    }, authorized)
  );
});

test('non-production target is rejected', () => {
  assert.throws(() =>
    validate(history, {
      ...result,
      stderr: result.stderr.replace(
        'production', 'preview'
      )
    }, authorized)
  );
});

test('extra migration in dry-run is rejected', () => {
  assert.throws(() =>
    validate(history, {
      ...result,
      stderr: result.stderr +
        '\n\u2022 20260105000000_extra.sql'
    }, authorized)
  );
});

test('missing migration in dry-run is rejected', () => {
  assert.throws(() =>
    validate(history, {
      ...result,
      stderr: result.stderr
        .split('\n')
        .filter(line => !line.includes(filenames[0]))
        .join('\n')
    }, authorized)
  );
});

test('unexpected migration order is rejected', () => {
  const lines = result.stderr.split('\n');

  [lines[4], lines[5]] = [lines[5], lines[4]];

  assert.throws(() =>
    validate(history, {
      ...result,
      stderr: lines.join('\n')
    }, authorized)
  );
});

test('nonzero dry-run exit is rejected', () => {
  assert.throws(() =>
    validate(history, {
      ...result,
      status: 1
    }, authorized)
  );
});

test('seed operations are rejected', () => {
  assert.throws(() =>
    validate(history, {
      ...result,
      stdout: JSON.stringify({
        ...structured,
        seeds: ['seed.sql']
      })
    }, authorized)
  );
});

test('role operations are rejected', () => {
  assert.throws(() =>
    validate(history, {
      ...result,
      stdout: JSON.stringify({
        ...structured,
        roles: ['roles.sql']
      })
    }, authorized)
  );
});

test('unexpected structured fields are rejected', () => {
  assert.throws(() =>
    validate(history, {
      ...result,
      stdout: JSON.stringify({
        ...structured,
        unexpected: true
      })
    }, authorized)
  );
});

test('official CLI update notice is accepted', () => {
  const notice =
    'A new version of Supabase CLI is available: v3.4.0 (currently installed v3.2.0)';

  const help =
    'We recommend updating regularly for new features and bug fixes: https://supabase.com/docs/guides/cli/getting-started#updating-the-supabase-cli';

  assert.deepEqual(
    validate(history, {
      ...result,
      stderr: result.stderr + '\n' + notice + '\n' + help
    }, authorized),
    expectedArgs
  );
});

test('unexpected warning is rejected', () => {
  assert.throws(() =>
    validate(history, {
      ...result,
      stderr: result.stderr + '\nUnknown warning'
    }, authorized)
  );
});

test('approved arguments exclude seed and role operations', () => {
  const args = validate(history, result, authorized);

  assert.ok(args.includes('--skip-vault'));
  assert.ok(args.includes('--yes'));
  assert.ok(!args.includes('--include-seed'));
  assert.ok(!args.includes('--include-roles'));
});
