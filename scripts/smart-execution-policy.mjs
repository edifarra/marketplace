export function deploymentMode({ execute = false, dryRun = false } = {}) {
  if (dryRun) return "dry-run";
  if (execute) return "execute";
  return "plan";
}

export function mayModifyExternalEnvironment(mode) {
  return mode === "execute";
}

const ADMINISTRATIVE_FILES = new Set([
  '.smart-deploy-plan.json',
  'scripts/smart-deploy.mjs',
  'scripts/smart-deploy-flow.mjs',
  'scripts/smart-execution-policy.mjs',
  'scripts/smart-migration-authorization.mjs',
  'scripts/smart-migration-confirmation.mjs',
  'scripts/smart-migration-controller.mjs',
  'tests/smart-deploy-flow.test.mjs',
  'tests/smart-execution-policy.test.mjs',
  'tests/smart-migration-authorization.test.mjs',
  'tests/smart-migration-confirmation.test.mjs',
  'tests/smart-migration-controller.test.mjs',
  'tests/smart-migration-dynamic-plan.test.mjs'
]);

export function assertToolingOnly(classification) {
  if (classification.frontend !== false ||
      classification.worker !== false ||
      classification.migration !== false ||
      classification.dependencies !== false ||
      classification.build !== false) {
    throw new Error(
      'Tooling-only publication cannot include runtime changes.'
    );
  }

  if (!Array.isArray(classification.files) ||
      !classification.files.length) {
    throw new Error('Tooling-only publication requires committed changes.');
  }

  if (classification.files.some(
      file => !ADMINISTRATIVE_FILES.has(file))) {
    throw new Error(
      'Unauthorized file in tooling-only publication.'
    );
  }

  return true;
}
