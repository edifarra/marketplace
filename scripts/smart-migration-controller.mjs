import { isDeepStrictEqual } from 'node:util';

import {
  authorizedPendingMigrations
} from './smart-migration-authorization.mjs';

import {
  validateAuthorizedMigrationPlan
} from './smart-migration-confirmation.mjs';

export function createMigrationController({
  authorization,
  linkedProject,
  assertProject,
  assertWorkspace,
  readHistory,
  dryRun,
  apply
}) {
  let approved = null;
  let executionAttempted = false;

  function captureHistory() {
    assertProject();
    assertWorkspace();

    const history = readHistory();

    assertProject();
    assertWorkspace();

    if (history.projectRef !== linkedProject) {
      throw new Error('Supabase migration project mismatch.');
    }

    if (history.cliVersion !== '3.2.0') {
      throw new Error('Unvalidated Supabase CLI version.');
    }

    const pending = authorizedPendingMigrations(
      history,
      authorization
    );

    return {
      history,
      pending,
      snapshot: {
        projectRef: history.projectRef,
        cliVersion: history.cliVersion,
        applied: [...history.applied].sort(),
        pending: [...history.pending].sort(),
        files: pending.map(entry => ({
          version: entry.version,
          filename: entry.filename,
          blob: entry.blob
        }))
      }
    };
  }

  function assertUnchanged(current) {
    if (!approved) {
      throw new Error('Migration plan has not been prepared.');
    }

    if (!isDeepStrictEqual(current.snapshot, approved)) {
      throw new Error(
        'Migration history changed after plan preparation. Restart deployment.'
      );
    }
  }

  function validateDryRun(current) {
    const result = dryRun();

    assertProject();
    assertWorkspace();

    return validateAuthorizedMigrationPlan(
      current.history,
      result,
      current.pending
    );
  }

  function prepare() {
    if (approved) {
      throw new Error('Migration plan already prepared.');
    }

    const current = captureHistory();

    if (current.pending.length > 0) {
      validateDryRun(current);
    }

    const confirmed = captureHistory();

    if (!isDeepStrictEqual(
        current.snapshot,
        confirmed.snapshot)) {
      throw new Error(
        'Migration history changed during plan preparation.'
      );
    }

    approved = structuredClone(confirmed.snapshot);

    return structuredClone({
      base: authorization.base,
      target: authorization.target,
      projectRef: approved.projectRef,
      cliVersion: approved.cliVersion,
      appliedCount: approved.applied.length,
      pendingCount: approved.pending.length,
      migrations: approved.files
    });
  }

  function revalidate() {
    const current = captureHistory();

    assertUnchanged(current);

    return current.pending.length === 0;
  }

  function execute() {
    if (!approved) {
      throw new Error('Migration plan has not been prepared.');
    }

    if (executionAttempted) {
      throw new Error(
        'Migration execution already attempted. Restart deployment.'
      );
    }

    const current = captureHistory();

    assertUnchanged(current);

    if (current.pending.length === 0) {
      throw new Error('No pending authorized migrations.');
    }

    const args = validateDryRun(current);

    const final = captureHistory();

    assertUnchanged(final);

    assertProject();
    assertWorkspace();

    executionAttempted = true;

    return apply(args);
  }

  function confirmApplied() {
    if (!approved) {
      throw new Error('Migration plan has not been prepared.');
    }

    const current = captureHistory();

    return current.pending.length === 0;
  }

  return Object.freeze({
    prepare,
    revalidate,
    execute,
    confirmApplied
  });
}
