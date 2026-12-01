import fs from 'node:fs';
import { acquireSmartLock, assertControlRoot } from './smart-coordination.mjs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { deploymentMode, assertToolingOnly } from './smart-execution-policy.mjs';
import { spawnCommand, formatSpawnError } from './smart-command-runner.mjs';
import { git, assertDeploymentRepository } from './smart-git.mjs';
import { updateWorker } from './smart-worker-update.mjs';
import { findRelatedTests } from './smart-change-classifier.mjs';
import { executeDeployment } from './smart-deploy-flow.mjs';
import { readLinkedHistory, assertProductionMigrationProject } from './smart-migration-confirmation.mjs';
import { deriveMigrationAuthorization, assertMigrationWorkspace } from './smart-migration-authorization.mjs';
import { createMigrationController } from './smart-migration-controller.mjs';
import { IGNORE_COMMAND, classifyRange, assertDeploymentMetadata, atomicJson, readJson, migrationVersions, migrationStatus } from './smart-deploy-support.mjs';
import { waitForVercel, assertVercelProject } from './smart-vercel.mjs';
import { createVercelReader, assertLinkedVercelProject } from './smart-vercel-auth.mjs';

const root = process.cwd();
const args = new Set(process.argv.slice(2));
const mode = deploymentMode({ execute: args.has('--execute'), dryRun: args.has('--dry-run') });
const statePath = path.join(root, '.smart-deploy-state.json');
const progressPath = path.join(root, '.smart-deploy-progress.json');
let releaseLock;
const run = (command, argv, capture = false) => {
  const result = spawnCommand(command, argv, { cwd: root, stdio: capture ? 'pipe' : 'inherit', encoding: 'utf8', timeout: 1_200_000 });
  if (result.error) throw new Error(`${command}: ${formatSpawnError(result.error)}`);
  if (result.status !== 0) throw new Error(`${command} failed (${result.signal ?? result.status}); remaining steps stopped.`);
  return result.stdout ?? '';
};
try {
  const historyPath = process.argv.find(a => a.startsWith('--migration-history='))?.slice(20);
  if (historyPath !== undefined && (mode !== 'dry-run' || !historyPath))
    throw new Error('A migration history snapshot is supported only in dry-run mode with a nonempty path.');
  // Freeze before resolving or classifying any range.
  const target = git(['rev-parse', 'HEAD^{commit}']);
  const selectedBase = process.argv.find(a => a.startsWith('--base='))?.slice(7) || process.env.SMART_DEPLOY_BASE || readJson(statePath)?.commit;
  if (!selectedBase) throw new Error('No baseline. Use --base=<commit>.');
  const base = git(['rev-parse', `${selectedBase}^{commit}`]);
  git(['merge-base', '--is-ancestor', base, target]);
  const classification = classifyRange(root, base, target);
  const toolingOnly = args.has('--tooling-only');

  if (toolingOnly) {
    assertToolingOnly(classification);
  }
  console.log(JSON.stringify({ mode, base, target, toolingOnly, ...classification }, null, 2));
  assertDeploymentMetadata(root, target, base);
  if (mode !== 'execute') {
    if (mode === 'dry-run') console.log('DRY RUN: no network connection or production change was made.');
    console.log('Remote status is not verified in planning/dry-run mode.');
    if (historyPath) {
      const status = migrationStatus(fs.readFileSync(historyPath, 'utf8'), migrationVersions(root));
      console.log(JSON.stringify({ migrationHistorySnapshot: historyPath, ...status, pendingCount: status.pending.length }, null, 2));
      console.log('Migration status above comes from the supplied read-only snapshot; execution always queries the linked database again.');
    }
  } else {
    assertDeploymentRepository({ cwd: root, target });
    const active = toolingOnly || classification.frontend || classification.migration || classification.worker;
    if (active) {
      assertControlRoot(root);
      releaseLock = acquireSmartLock(root);
      if (readJson(statePath)?.commit !== base) throw new Error('Execute requires unchanged authentic confirmed baseline; --base cannot bootstrap it.');
    }
    let project;
    let request;
    let linkedProject;
    let migrationController;
    const assertLinkedProject = () => {
      if (fs.readFileSync('supabase/.temp/project-ref', 'utf8').trim() !== linkedProject) throw new Error('Supabase linked project changed during deployment.');
    };
    const originUrl = active ? git(['remote', 'get-url', '--all', 'origin']) : null;
    const assertOrigin = () => {
      if (!originUrl || originUrl.includes('\n') || git(['remote', 'get-url', '--all', 'origin']) !== originUrl ||
          git(['remote', 'get-url', '--push', '--all', 'origin']) !== originUrl)
        throw new Error('origin fetch/push must use one unchanged repository URL.');
    };
    const baselineBytes = fs.readFileSync(statePath, 'utf8');
    const assertLocal = () => {
      if (fs.readFileSync(statePath, 'utf8') !== baselineBytes) throw new Error('Baseline changed during deploy.');
      assertDeploymentRepository({ cwd: root, target });
    };
    const remoteHead = () => git(['rev-parse', 'refs/remotes/origin/main']);
    const refresh = () => {
      assertLocal();
      if (project) assertLinkedVercelProject(readJson(path.join(root, '.vercel/project.json')));
      assertOrigin();
      run('git', ['fetch', '--no-tags', 'origin', 'refs/heads/main:refs/remotes/origin/main']);
      assertDeploymentRepository({ cwd: root, target, remote: true });
      git(['merge-base', '--is-ancestor', base, remoteHead()]);
      // No force, merge or rebase. A normal push remains the final race guard.
    };
    const authorization = classification.migration
      ? deriveMigrationAuthorization({ root, base, target })
      : null;

    const versions = authorization
      ? authorization.inventory.map(entry => entry.version)
      : [];
    const supersedeArg = process.argv.find(a => a.startsWith('--supersede-frontend='))?.slice(21);
    const supersedeFrontend = supersedeArg ? git(['rev-parse', `${supersedeArg}^{commit}`]) : null;
    await executeDeployment({ mode, target, base, classification, supersedeFrontend, toolingOnly }, {
      preflight: async () => {
        assertLocal();
        assertDeploymentMetadata(root, target, base);
        if (JSON.parse(fs.readFileSync('vercel.json', 'utf8')).ignoreCommand !== IGNORE_COMMAND) throw new Error('Shared Vercel ignore command required.');
        refresh();
        if (classification.migration) {
          if (git(['diff', '--name-only', '--diff-filter=MDRT', base, target, '--', 'supabase/migrations/'])) throw new Error('Existing migrations cannot be edited, removed or renamed; add a new migration.');
          if (!process.env.SMART_SUPABASE_BIN || !path.isAbsolute(process.env.SMART_SUPABASE_BIN)) throw new Error('Absolute SMART_SUPABASE_BIN required.');
          const pushHelp = run(
            process.env.SMART_SUPABASE_BIN,
            ['db', 'push', '--help'],
            true
          );

          for (const flag of [
            '--remote',
            '--include-all',
            '--skip-vault',
            '--dry-run',
            '--yes'
          ]) {
            if (!pushHelp.includes(flag)) {
              throw new Error(
                `Required Supabase CLI capability missing: ${flag}`
              );
            }
          }

          assertMigrationWorkspace(root, authorization);
          run(process.env.SMART_SUPABASE_BIN, ['migration', 'list', '--help'], true);
          if (!fs.existsSync('supabase/.temp/project-ref')) throw new Error('Supabase linked project required.');
          linkedProject = fs.readFileSync('supabase/.temp/project-ref', 'utf8').trim();
          if (!linkedProject) throw new Error('Empty Supabase linked project.');
          assertProductionMigrationProject(linkedProject);
          console.log(`Supabase linked project: ${linkedProject}`);

          const binary = process.env.SMART_SUPABASE_BIN;

          const migrationEnv = {
            ...process.env,
            SUPABASE_TELEMETRY_DISABLED: '1',
            DO_NOT_TRACK: '1'
          };

          for (const key of Object.keys(migrationEnv)) {
            if (/^SUPABASE_(?:DB_URL|POSTGRES_URL|WORKDIR|PROFILE|API_URL|PROJECT_HOST|REMOTES_.+)$/i.test(key) &&
                migrationEnv[key]) {
              throw new Error(
                'Supabase connection override present.'
              );
            }

            if (/^SUPABASE_YES$/i.test(key)) {
              delete migrationEnv[key];
            }
          }

          const assertMigrationContext = () => {
            assertLocal();
            assertLinkedProject();

            if (process.env.SMART_SUPABASE_BIN !== binary) {
              throw new Error('Supabase CLI binary changed.');
            }

            assertMigrationWorkspace(root, authorization);
          };

          migrationController = createMigrationController({
            authorization,
            linkedProject,
            assertProject: assertLinkedProject,
            assertWorkspace: assertMigrationContext,

            readHistory: () => readLinkedHistory(versions, {
              cwd: root,
              projectRef: linkedProject,
              binary
            }),

            dryRun: () => spawnCommand(
              binary,
              [
                'db', 'push', '--remote',
                '--include-all', '--skip-vault', '--dry-run'
              ],
              {
                cwd: root,
                env: migrationEnv,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
                timeout: 120_000,
                maxBuffer: 8 * 1024 * 1024
              }
            ),

            apply: approvedArgs => {
              assertMigrationContext();

              const result = spawnCommand(
                binary,
                approvedArgs,
                {
                  cwd: root,
                  env: migrationEnv,
                  encoding: 'utf8',
                  stdio: ['ignore', 'pipe', 'pipe'],
                  timeout: 1_200_000,
                  maxBuffer: 8 * 1024 * 1024
                }
              );

              if (result.error ||
                  result.signal ||
                  result.status !== 0) {
                throw new Error(
                  'Supabase migration execution failed; raw output withheld. Revalidate history before recovery.'
                );
              }

              console.log('SUPABASE_MIGRATION_EXECUTED');
            }
          });
        }
        if (classification.frontend) {
          project = readJson(path.join(root, '.vercel/project.json'));
          assertLinkedVercelProject(project);
          request = createVercelReader({ project, cwd: root });
          console.log(`Vercel project: ${project.projectId}`);
          const info = await request(`/v9/projects/${project.projectId}`);
          assertVercelProject(info);
        }
      },
      validate: async () => {
        const tests = findRelatedTests(root, classification.files);
        if (toolingOnly) {
          run('npm', ['run', 'test:smart-change-classifier']);
        } else if (tests.length) {
          run(process.execPath, ['scripts/smart-test-runner.mjs', ...tests]);
        }
        if (toolingOnly || classification.typecheck) {
          run('npm', ['run', 'typecheck']);
        }
        if (classification.frontend || classification.build) run('npm', ['run', 'build']);
      },
      confirm: async () => {
        const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
        try { return await prompt.question('Type DEPLOY to execute this exact plan: '); }
        finally { prompt.close(); }
      },
      revalidate: refresh,
      loadProgress: () => {
        const progress = readJson(progressPath);
        if (progress && readJson(statePath)?.commit === progress.target) throw new Error('Completed reconciliation journal must be recovered through its receipt, never resumed.');
        return progress;
      },
      canSupersede: progress => {
        try {
          git(['merge-base', '--is-ancestor', progress.target, target]);
          const previous = classifyRange(root, progress.base, progress.target);
          return previous.frontend && !previous.migration && !previous.worker;
        }
        catch { return false; }
      },
      saveProgress: progress => atomicJson(progressPath, progress),
      prepareMigrations: () => {
        const plan = migrationController.prepare();

        console.log('===== AUTHORIZED MIGRATION PLAN =====');
        console.log(JSON.stringify(plan, null, 2));
      },

      revalidateMigrations: () =>
        migrationController.revalidate(),

      migrate: () =>
        migrationController.execute(),

      confirmMigrations: () =>
        migrationController.confirmApplied(),

      isPublished: () => remoteHead() === target,
      push: () => run('git', ['push', 'origin', `${target}:refs/heads/main`]),
      verifyPublished: () => {
        const line = run('git', ['ls-remote', '--exit-code', 'origin', 'refs/heads/main'], true).trim();
        if (line.split(/\s+/)[0] !== target) throw new Error('origin/main is not the exact target SHA.');
      },
      waitVercel: () => waitForVercel({ target, projectId: project.projectId, request }),
      updateWorker: () => updateWorker(target, classification.dependencies, { cwd: root }),
      complete: state => atomicJson(statePath, state),
      clearProgress: () => { if (fs.existsSync(progressPath)) fs.unlinkSync(progressPath); }
    });
    console.log(toolingOnly
      ? 'Tooling publication completed; production baseline preserved.'
      : active
        ? 'Deployment completed; baseline updated.'
        : 'Nothing needs production deployment.');
  }
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (releaseLock) releaseLock();
}
