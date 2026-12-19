import assert from "node:assert/strict";
import test from "node:test";
import { classifyChanges, buildWorkerFileSet } from "../scripts/smart-change-classifier.mjs";

const workerFiles = new Set([
  "scripts/marketplace-worker.ts",
  "lib/marketplace-queue-worker.ts",
  "lib/outgoing-activities.ts"
]);
const classify = (files) => classifyChanges(files, { workerFiles });

test('frontend code and configuration require a build', () => {
  for (const file of ['app/page.tsx', 'tsconfig.json', 'scripts/smart-vercel-ignore.mjs']) {
    const result = classify([file]);
    assert.equal(result.frontend, true); assert.equal(result.build, true);
  }
});
test('migration combined with shared module retains all impacts', () => {
  const result = classify(['supabase/migrations/101_new.sql', 'lib/outgoing-activities.ts']);
  assert.deepEqual(pick(result), [true, true, false, true]);
});

test("classifies frontend-only changes", () => {
  assert.deepEqual(pick(classify(["app/produtos/page.tsx"])), [true, false, false, false]);
});

test("classifies worker-only changes", () => {
  assert.deepEqual(pick(classify(["scripts/marketplace-worker.ts"])), [false, true, false, false]);
});

test("classifies frontend and worker through a shared module", () => {
  assert.deepEqual(pick(classify(["lib/outgoing-activities.ts"])), [true, true, false, false]);
});

test("classifies dependency changes for both runtimes", () => {
  const result = classifyChanges(["package.json"], { workerFiles, dependenciesChanged: true });
  assert.deepEqual(pick(result), [true, true, true, false]);
});

test("package scripts-only change does not affect either runtime by itself", () => {
  const result = classifyChanges(["package.json"], { workerFiles, dependenciesChanged: false });
  assert.deepEqual(pick(result), [false, false, false, false]);
});

test("detects migrations without inventing application changes", () => {
  assert.deepEqual(pick(classify(["supabase/migrations/091_example.sql"])), [false, false, false, true]);
});

test("test-only and documentation-only changes do not deploy", () => {
  assert.deepEqual(pick(classify(["tests/price-value.test.ts", "README.md"])), [false, false, false, false]);
});

test("unrelated lib change affects frontend but not worker", () => {
  assert.deepEqual(pick(classify(["lib/price-value.ts"])), [true, false, false, false]);
});

function pick(result) {
  return [result.frontend, result.worker, result.dependencies, result.migration];
}


test("worker infrastructure changes trigger worker deployment", () => {
  const actualWorkerFiles = buildWorkerFileSet(process.cwd());

  for (const file of [
    "ecosystem.config.cjs",
    "scripts/marketplace-worker.ts",
    "scripts/register-server-only.cjs",
    "scripts/smart-worker-supervisor.mjs",
    "scripts/smart-worker-command.mjs",
    "scripts/smart-worker-update.mjs",
    "scripts/import-financial-refresh.mjs",
    "scripts/financial-refresh-core.mjs",
    "scripts/financial-import-core.mjs"
  ]) {
    const result = classifyChanges([file], {
      workerFiles: actualWorkerFiles
    });

    assert.deepEqual(
      pick(result),
      [false, true, false, false],
      file
    );
  }
});
