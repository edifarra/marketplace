import { assertToolingOnly } from './smart-execution-policy.mjs';

// Side effects are injected so every ordering and failure can be tested offline.
export async function executeDeployment(plan, io) {
  if (plan.mode !== 'execute') return;
  const { classification: c, target, base } = plan;

  if (plan.toolingOnly) {
    assertToolingOnly(c);

    if (plan.supersedeFrontend) {
      throw new Error(
        'Tooling-only cannot supersede another deployment.'
      );
    }

    await io.preflight();

    if (await io.loadProgress()) {
      throw new Error(
        'Unfinished deployment blocks tooling-only publication.'
      );
    }

    await io.validate();

    if (await io.confirm() !== 'DEPLOY') {
      throw new Error(
        'Deployment cancelled: DEPLOY is required.'
      );
    }

    await io.revalidate();

    if (await io.loadProgress()) {
      throw new Error(
        'Unfinished deployment blocks tooling-only publication.'
      );
    }

    if (!await io.isPublished()) {
      await io.push();
    }

    await io.verifyPublished();
    await io.revalidate();
    await io.verifyPublished();

    // The production baseline and journal remain untouched.
    return;
  }

  if (!c.frontend && !c.worker && !c.migration) return;
  await io.preflight();
  await io.validate();

  if (c.migration) {
    await io.prepareMigrations();
  }

  if (await io.confirm() !== 'DEPLOY') throw new Error('Deployment cancelled: DEPLOY is required.');
  await io.revalidate();
  const progress = await io.loadProgress();
  let journal = progress ?? { target, base };
  if (progress && (progress.target !== target || progress.base !== base)) {
    if (plan.supersedeFrontend !== progress.target || progress.base !== base || !c.frontend || c.migration || c.worker || progress.migration || !await io.canSupersede(progress))
      throw new Error('Unfinished deployment belongs to another target/baseline. Reconcile it first.');
    journal = { target, base, superseded: progress };
    await io.saveProgress(journal);
  }
  if (c.migration) {
    if (await io.isPublished() && !journal.migration) throw new Error('Migration SHA already published without controlled migration confirmation. Reconcile first.');
    const applied = await io.revalidateMigrations();
    if (!applied) {
      if (journal.migration) throw new Error('Previously confirmed migrations became pending; reconcile before retrying.');
      if (await io.isPublished()) throw new Error('Pending migrations for an already published SHA; unsafe recovery.');
      await io.saveProgress(journal);
      await io.migrate();
      if (!await io.confirmMigrations()) throw new Error('Migration confirmation failed; push blocked.');
    }
    journal.migration = true;
    await io.saveProgress(journal);
  }
  await io.revalidate();
  if (!await io.isPublished()) await io.push();
  await io.verifyPublished();
  journal.pushed = true;
  await io.saveProgress(journal);
  // Recheck deployment on resume; a journal entry is not proof of live success.
  if (c.frontend) journal.vercel = await io.waitVercel();
  await io.revalidate();
  await io.verifyPublished();
  if (c.worker) await io.updateWorker();
  await io.revalidate();
  await io.verifyPublished();
  await io.complete({ commit: target, deployedAt: new Date().toISOString(), deployment: journal.vercel ?? null });
  await io.clearProgress();
}
