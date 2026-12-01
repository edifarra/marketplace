import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  deriveMigrationAuthorization,
  assertMigrationWorkspace,
  authorizedPendingMigrations
} from '../scripts/smart-migration-authorization.mjs';

const OLD = '20260101000000';
const OLD2 = '20260103000000';
const NEW = '20260104000000';
const OUT_OF_ORDER = '20260102000000';

function fixture(t) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'smart-migration-auth-')
  );

  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const git = args => execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();

  git(['init', '-q']);
  git(['config', 'user.name', 'Migration Test']);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'core.autocrlf', 'false']);

  const directory = path.join(root, 'supabase/migrations');

  fs.mkdirSync(directory, { recursive: true });

  const write = (name, content = 'SELECT 1;\n') =>
    fs.writeFileSync(path.join(directory, name), content);

  const commit = () => {
    git(['add', '--all']);
    git(['commit', '-qm', 'Migration fixture']);
    return git(['rev-parse', 'HEAD']);
  };

  write(`${OLD}_baseline.sql`);
  write(`${OLD2}_baseline_second.sql`);

  const base = commit();

  return {
    root,
    directory,
    write,
    commit,
    git,
    base,
    authorize: target => deriveMigrationAuthorization({
      root, base, target
    })
  };
}

test('unchanged baseline authorizes no migrations', t => {
  const f = fixture(t);
  const auth = f.authorize(f.base);

  assert.equal(auth.inventory.length, 2);
  assert.equal(auth.authorized.length, 0);

  assert.equal(
    assertMigrationWorkspace(f.root, auth),
    true
  );
});

test('new migration is authorized dynamically', t => {
  const f = fixture(t);

  f.write(`${NEW}_new.sql`);

  const auth = f.authorize(f.commit());

  assert.deepEqual(
    auth.authorized.map(e => e.version),
    [NEW]
  );

  assertMigrationWorkspace(f.root, auth);
});

test('multiple and out-of-order migrations are authorized', t => {
  const f = fixture(t);

  f.write(`${NEW}_new.sql`);
  f.write(`${OUT_OF_ORDER}_older.sql`);

  const auth = f.authorize(f.commit());

  assert.deepEqual(
    auth.authorized.map(e => e.version),
    [OUT_OF_ORDER, NEW]
  );
});

test('existing migration content cannot be changed', t => {
  const f = fixture(t);

  f.write(`${OLD}_baseline.sql`, 'SELECT 2;\n');

  assert.throws(
    () => f.authorize(f.commit()),
    /cannot be edited/
  );
});

test('existing migration cannot be removed', t => {
  const f = fixture(t);

  fs.unlinkSync(
    path.join(f.directory, `${OLD}_baseline.sql`)
  );

  assert.throws(
    () => f.authorize(f.commit()),
    /cannot be edited/
  );
});

test('existing migration cannot be renamed', t => {
  const f = fixture(t);

  fs.renameSync(
    path.join(f.directory, `${OLD}_baseline.sql`),
    path.join(f.directory, `${OLD}_renamed.sql`)
  );

  assert.throws(
    () => f.authorize(f.commit()),
    /cannot be edited/
  );
});

test('duplicate migration versions are rejected', t => {
  const f = fixture(t);

  f.write(`${OLD}_duplicate.sql`);

  assert.throws(
    () => f.authorize(f.commit()),
    /Duplicate migration versions/
  );
});

test('invalid migration filenames are rejected', t => {
  const f = fixture(t);

  f.write('invalid.sql');

  assert.throws(
    () => f.authorize(f.commit()),
    /Unrecognized migration filename/
  );
});

test('uncommitted migration content is rejected', t => {
  const f = fixture(t);

  const auth = f.authorize(f.base);

  f.write(`${OLD}_baseline.sql`, 'SELECT 99;\n');

  assert.throws(
    () => assertMigrationWorkspace(f.root, auth),
    /content differs/
  );
});

test('extra ignored migration is rejected', t => {
  const f = fixture(t);

  const auth = f.authorize(f.base);

  fs.writeFileSync(
    path.join(f.root, '.git/info/exclude'),
    `\nsupabase/migrations/${NEW}_ignored.sql\n`
  );

  f.write(`${NEW}_ignored.sql`);

  assert.equal(f.git(['status', '--porcelain']), '');

  assert.throws(
    () => assertMigrationWorkspace(f.root, auth),
    /workspace differs/
  );
});

test('missing local migration is rejected', t => {
  const f = fixture(t);

  const auth = f.authorize(f.base);

  fs.unlinkSync(
    path.join(f.directory, `${OLD}_baseline.sql`)
  );

  assert.throws(
    () => assertMigrationWorkspace(f.root, auth),
    /workspace differs/
  );
});

test('all authorized pending migrations are selected', t => {
  const f = fixture(t);

  f.write(`${NEW}_new.sql`);
  f.write(`${OUT_OF_ORDER}_older.sql`);

  const auth = f.authorize(f.commit());

  const result = authorizedPendingMigrations({
    applied: [OLD, OLD2],
    pending: [NEW, OUT_OF_ORDER]
  }, auth);

  assert.deepEqual(
    result.map(e => e.version),
    [OUT_OF_ORDER, NEW]
  );
});

test('partial application selects only remaining migrations', t => {
  const f = fixture(t);

  f.write(`${NEW}_new.sql`);
  f.write(`${OUT_OF_ORDER}_older.sql`);

  const auth = f.authorize(f.commit());

  const result = authorizedPendingMigrations({
    applied: [OLD, OLD2, OUT_OF_ORDER],
    pending: [NEW]
  }, auth);

  assert.deepEqual(
    result.map(e => e.version),
    [NEW]
  );
});

test('already applied migrations are not selected again', t => {
  const f = fixture(t);

  f.write(`${NEW}_new.sql`);

  const auth = f.authorize(f.commit());

  assert.deepEqual(
    authorizedPendingMigrations({
      applied: [OLD, OLD2, NEW],
      pending: []
    }, auth),
    []
  );
});

test('legacy pending migration blocks authorized new migration', t => {
  const f = fixture(t);

  f.write(`${NEW}_new.sql`);

  const auth = f.authorize(f.commit());

  assert.throws(
    () => authorizedPendingMigrations({
      applied: [OLD2],
      pending: [OLD, NEW]
    }, auth),
    /outside authorized deployment range/
  );
});

test('unknown migration blocks authorization', t => {
  const f = fixture(t);

  const auth = f.authorize(f.base);

  assert.throws(
    () => authorizedPendingMigrations({
      applied: [OLD, OLD2],
      pending: [NEW]
    }, auth),
    /differs from committed inventory/
  );
});

test('duplicate history entry blocks authorization', t => {
  const f = fixture(t);

  const auth = f.authorize(f.base);

  assert.throws(
    () => authorizedPendingMigrations({
      applied: [OLD, OLD2],
      pending: [OLD]
    }, auth),
    /differs from committed inventory/
  );
});

test('incomplete migration history blocks authorization', t => {
  const f = fixture(t);

  const auth = f.authorize(f.base);

  assert.throws(
    () => authorizedPendingMigrations({
      applied: [OLD],
      pending: []
    }, auth),
    /differs from committed inventory/
  );
});
