import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { deploymentMode, mayModifyExternalEnvironment } from "../scripts/smart-execution-policy.mjs";

test('normal deployment never creates a second manual Vercel deployment or force push', () => {
  const source = fs.readFileSync(new URL('../scripts/smart-deploy.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\[\s*['"]vercel['"]|--prod|--force|git.*rebase/);
  assert.match(source, /target}:refs\/heads\/main/);
  assert.doesNotMatch(source, /if\s*\([^)]*yes/);
});

test("planning mode cannot modify external environments", () => {
  const mode = deploymentMode({ execute: false, dryRun: false });
  assert.equal(mode, "plan");
  assert.equal(mayModifyExternalEnvironment(mode), false);
});

test("dry-run cannot modify external environments", () => {
  const mode = deploymentMode({ execute: false, dryRun: true });
  assert.equal(mode, "dry-run");
  assert.equal(mayModifyExternalEnvironment(mode), false);
});

test("dry-run remains safe even when combined with --execute", () => {
  const mode = deploymentMode({ execute: true, dryRun: true });
  assert.equal(mode, "dry-run");
  assert.equal(mayModifyExternalEnvironment(mode), false);
});

test("only explicit execute mode can modify external environments", () => {
  const mode = deploymentMode({ execute: true, dryRun: false });
  assert.equal(mode, "execute");
  assert.equal(mayModifyExternalEnvironment(mode), true);
});

test("smart validation contains no production action", () => {
  const source = fs.readFileSync(new URL("../scripts/smart-check.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\b(?:vercel|ssh)\b|supabase\s+db\s+push|["']scripts\/smart-deploy\.mjs["']/i);
  assert.match(source, /assertDeploymentMetadata/);
});

test("validation package scripts do not invoke deployment", () => {
  const packageJson = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const script of ["check:smart", "typecheck", "build", "test:smart-change-classifier"]) {
    assert.doesNotMatch(packageJson.scripts[script], /deploy/i, `${script} must not invoke deployment`);
  }
});

import { assertToolingOnly } from '../scripts/smart-execution-policy.mjs';
import { executeDeployment } from '../scripts/smart-deploy-flow.mjs';

const administrativeClassification = {
  frontend: false,
  worker: false,
  migration: false,
  dependencies: false,
  build: false,
  typecheck: true,
  files: [
    'scripts/smart-deploy.mjs',
    'scripts/smart-migration-controller.mjs',
    '.smart-deploy-plan.json'
  ]
};

test('explicit administrative files are authorized', () => {
  assert.equal(
    assertToolingOnly(administrativeClassification),
    true
  );
});

for (const impact of [
  'frontend', 'worker', 'migration', 'dependencies', 'build'
]) {
  test(`tooling-only rejects ${impact} impact`, () => {
    assert.throws(() =>
      assertToolingOnly({
        ...administrativeClassification,
        [impact]: true
      })
    );
  });
}

for (const file of [
  'app/page.tsx',
  'lib/inventory.ts',
  'scripts/marketplace-worker.ts',
  'scripts/smart-worker-supervisor.mjs',
  'supabase/migrations/999_test.sql',
  'package.json',
  'vercel.json',
  'scripts/smart-unknown.mjs'
]) {
  test(`tooling-only rejects unauthorized file ${file}`, () => {
    assert.throws(() =>
      assertToolingOnly({
        ...administrativeClassification,
        files: [file]
      })
    );
  });
}

test('empty administrative plan is rejected', () => {
  assert.throws(() =>
    assertToolingOnly({
      ...administrativeClassification,
      files: []
    })
  );
});

function administrativeFixture(options = {}) {
  const calls = [];

  let published = Boolean(options.published);

  const plan = {
    mode: options.mode ?? 'execute',
    target: 'target',
    base: 'base',
    toolingOnly: true,
    classification: administrativeClassification
  };

  const io = {
    preflight: async () => calls.push('preflight'),
    validate: async () => calls.push('validate'),
    confirm: async () => {
      calls.push('confirm');
      return options.answer ?? 'DEPLOY';
    },
    revalidate: async () => calls.push('revalidate'),
    loadProgress: async () => options.progress ?? null,
    isPublished: async () => published,
    push: async () => {
      calls.push('push');
      published = true;
    },
    verifyPublished: async () => {
      calls.push('verifyPublished');
      assert.equal(published, true);
    }
  };

  for (const name of [
    'prepareMigrations',
    'revalidateMigrations',
    'confirmMigrations',
    'migrate',
    'waitVercel',
    'updateWorker',
    'saveProgress',
    'clearProgress',
    'complete'
  ]) {
    io[name] = async () => {
      calls.push(name);
      throw new Error(`Forbidden action: ${name}`);
    };
  }

  return { plan, io, calls };
}

test('tooling publication only performs authorized Git operations', async () => {
  const f = administrativeFixture();

  await executeDeployment(f.plan, f.io);

  assert.deepEqual(f.calls, [
    'preflight',
    'validate',
    'confirm',
    'revalidate',
    'push',
    'verifyPublished',
    'revalidate',
    'verifyPublished'
  ]);
});

test('tooling publication cancelled by operator never pushes', async () => {
  const f = administrativeFixture({ answer: 'CANCEL' });

  await assert.rejects(executeDeployment(f.plan, f.io));

  assert.equal(f.calls.includes('push'), false);
});

test('tooling publication blocks unfinished deployment', async () => {
  const f = administrativeFixture({
    progress: { target: 'other' }
  });

  await assert.rejects(executeDeployment(f.plan, f.io));

  assert.equal(f.calls.includes('push'), false);
  assert.equal(f.calls.includes('confirm'), false);
});

test('already published tooling target is not pushed twice', async () => {
  const f = administrativeFixture({ published: true });

  await executeDeployment(f.plan, f.io);

  assert.equal(f.calls.includes('push'), false);
  assert.ok(f.calls.includes('verifyPublished'));
});

test('tooling dry-run has zero side effects', async () => {
  const f = administrativeFixture({ mode: 'dry-run' });

  await executeDeployment(f.plan, f.io);

  assert.deepEqual(f.calls, []);
});

test('tooling planning mode has zero side effects', async () => {
  const f = administrativeFixture({ mode: 'plan' });

  await executeDeployment(f.plan, f.io);

  assert.deepEqual(f.calls, []);
});
