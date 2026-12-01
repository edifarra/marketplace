import test, { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { confirmLinkedMigrations as actualConfirm, cliHistoryArgs } from '../scripts/smart-migration-confirmation.mjs';
import { executeDeployment } from '../scripts/smart-deploy-flow.mjs';

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-cli-'));
fs.mkdirSync(path.join(fixtureRoot,'supabase/.temp'),{recursive:true});
const projectRef='abcdefghijklmnopqrst';
fs.writeFileSync(path.join(fixtureRoot,'supabase/.temp/project-ref'),projectRef);
after(()=>fs.rmSync(fixtureRoot,{recursive:true,force:true}));
const help='--linked --project-ref --output-format';
function confirmLinkedMigrations(versions, {spawn}) {
  return actualConfirm(versions,{cwd:fixtureRoot,binary:process.execPath,projectRef,spawn:(command,args,options)=>{
    if(args[0]==='--version')return {status:0,stdout:'2.121.0'};
    if(args.includes('--help'))return {status:0,stdout:help};
    return spawn(command,args,options);
  }});
}
const versions = Array.from({ length: 101 }, (_, i) => String(i + 1).padStart(3, '0'));
const history = (pending = false) => JSON.stringify({ migrations: versions.map((local, i) => ({ local, remote: pending && i === 100 ? '' : local, time: local })), message: 'Migrations listed' });
const capture = stdout => ({ status: 0, stdout, stderr: 'Initialising login role...\nConnecting to remote database...\n' });
function fixture(outputs) {
  const calls = [];
  let published = false;
  const io = {
    preflight: async () => {}, validate: async () => {}, confirm: async () => 'DEPLOY', revalidate: async () => {},
    loadProgress: async () => null, saveProgress: async () => {}, isPublished: async () => published,
    confirmMigrations: () => confirmLinkedMigrations(versions, { spawn: (command, args, options) => {
      calls.push('history');
      assert.equal(command, process.execPath);
      assert.deepEqual(args, ['migration', 'list', '--linked', '--project-ref='+projectRef, '--output-format', 'text']);
      assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
      assert.equal(options.encoding, 'utf8'); assert.equal(options.env.SUPABASE_TELEMETRY_DISABLED, '1');
      return capture(outputs.shift());
    } }),
    migrate: async () => { calls.push('db push'); },
    push: async () => { calls.push('git push'); published = true; },
    verifyPublished: async () => {}, complete: async () => {}, clearProgress: async () => {}
  };
  return { calls, io, plan: { mode: 'execute', target: 'target', base: 'base', classification: { migration: true } } };
}

for (const next of ['', 'not-json', '{invalid']) test(`previous valid capture never authorizes deployment when fresh capture is ${JSON.stringify(next)}`, async () => {
  // Prior independent read/dry-run is valid; execute must still require its fresh read.
  assert.equal(confirmLinkedMigrations(versions, { spawn: () => capture(history()) }), true);
  const f = fixture([next]);
  await assert.rejects(executeDeployment(f.plan, f.io), /Unrecognized/);
  assert.deepEqual(f.calls, ['history']); // no db push or publication
});

test('normal 101/101 needs one fresh query and no db push', async () => {
  const f = fixture([history()]); await executeDeployment(f.plan, f.io);
  assert.deepEqual(f.calls, ['history', 'git push']);
});

test('divergent history blocks every write', async () => {
  const f = fixture([history().replace('"remote":"101"', '"remote":"999"')]);
  await assert.rejects(executeDeployment(f.plan, f.io), /diverges/);
  assert.deepEqual(f.calls, ['history']);
});

test('proven pending migration requires a fresh post-migration confirmation', async () => {
  const f = fixture([history(true), history()]); await executeDeployment(f.plan, f.io);
  assert.deepEqual(f.calls, ['history', 'db push', 'history', 'git push']);
});

for (const next of ['', 'invalid']) test(`pending migration followed by ${next || 'empty'} history blocks publication without repeating db push`, async () => {
  const f = fixture([history(true), next]);
  await assert.rejects(executeDeployment(f.plan, f.io), /Unrecognized/);
  assert.deepEqual(f.calls, ['history', 'db push', 'history']);
});

test('capture error/nonzero exit cannot authorize writes even with valid JSON', () => {
  for (const result of [{ ...capture(history()), status: 1 }, { ...capture(history()), error: new Error('buffer exceeded') }]) {
    assert.throws(() => confirmLinkedMigrations(versions, { spawn: () => result }), /failed/);
  }
});

test('installed-version capability gate rejects unknown version/help and malformed refs',()=>{
  assert.deepEqual(cliHistoryArgs('2.121.0',help,projectRef),['migration','list','--linked','--project-ref='+projectRef,'--output-format','text']);
  assert.throws(()=>cliHistoryArgs('2.99.0',help,projectRef),/Unvalidated/);
  assert.throws(()=>cliHistoryArgs('2.121.0','--output',projectRef),/Unvalidated/);
  assert.throws(()=>cliHistoryArgs('2.121.0',help,'bad'),/ref required/);
});

test('Supabase CLI 3.2.0 uses validated remote history arguments', () => {
  const ref = 'abcdefghijklmnopqrst';

  assert.deepEqual(
    cliHistoryArgs('3.2.0', '--remote --output-format', ref),
    ['migration', 'list', '--remote', '--output-format', 'text']
  );

  assert.throws(
    () => cliHistoryArgs('3.2.0', '--remote', ref),
    /Unvalidated/
  );

  assert.throws(
    () => cliHistoryArgs('3.3.0', '--remote --output-format', ref),
    /Unvalidated/
  );

  assert.throws(
    () => cliHistoryArgs('3.2.0', '--remote --output-format', 'invalid'),
    /ref required/
  );
});

test('Windows resolves configured Supabase CLI without shell', async () => {
  const { resolveCommand } = await import('../scripts/smart-command-runner.mjs');

  const cli = path.join(
    fixtureRoot, 'node_modules', '.bin', 'supabase.cmd'
  );

  const entry = path.join(
    fixtureRoot, 'node_modules', 'supabase',
    'dist', 'supabase.js'
  );

  const resolved = resolveCommand(cli, ['--version'], {
    platform: 'win32',
    nodePath: process.execPath,
    env: { SMART_SUPABASE_BIN: cli },
    existsSync: p => p === entry
  });

  assert.equal(resolved.file, process.execPath);
  assert.deepEqual(resolved.args, [entry, '--version']);
  assert.equal(resolved.shell, false);
});

test('out-of-order migration plan validates CLI 3.2.0 output and rejects unexpected changes', async () => {
  const { validateOutOfOrderMigrationPlan: validate } =
    await import('../scripts/smart-migration-confirmation.mjs');

  const projectRef = 'abcdefghijklmnopqrst';
  const filename = '20261201100000_reconcile_unlinked_mercado_livre_payments.sql';

  const history = {
    projectRef,
    cliVersion: '3.2.0',
    pending: ['20261201100000']
  };

  const result = {
    status: 0,
    signal: null,
    stdout: 'Finished supabase db push.\n',
    stderr: [
      `Target: project teste (${projectRef}) \u00b7 production`,
      'Initialising login role...',
      'DRY RUN: migrations will *not* be pushed to the database.',
      'Would push these migrations:',
      ` \u2022 ${filename}`
    ].join('\n')
  };

  assert.deepEqual(
    validate(history, result),
    ['db', 'push', '--remote', '--include-all', '--yes']
  );

  for (const changed of [
    { status: 1 },
    { stdout: 'Unexpected output' },
    { stderr: result.stderr + '\nUnexpected migration' },
    { stderr: result.stderr.replace(projectRef, 'zyxwvutsrqponmlkjihg') },
    { stderr: result.stderr.replace(filename, '20261123000000_outra.sql') }
  ]) {
    assert.throws(() => validate(history, { ...result, ...changed }));
  }

  assert.throws(
    () => validate(
      { ...history, pending: ['20261123170000'] },
      result
    ),
    /not explicitly authorized/
  );
});

test('validated migration executes only after successful dry-run', async () => {
  const { executeValidatedMigration } =
    await import('../scripts/smart-migration-confirmation.mjs');

  const projectRef = 'abcdefghijklmnopqrst';
  const filename = '20261201100000_reconcile_unlinked_mercado_livre_payments.sql';
  const calls = [];

  const history = {
    projectRef,
    cliVersion: '3.2.0',
    pending: ['20261201100000']
  };

  const result = {
    status: 0,
    signal: null,
    stdout: 'Finished supabase db push.\n',
    stderr: [
      `Target: project teste (${projectRef}) \u00b7 production`,
      'Initialising login role...',
      'DRY RUN: migrations will *not* be pushed to the database.',
      'Would push these migrations:',
      `\u2022 ${filename}`
    ].join('\n')
  };

  const config = {
    linkedProject: projectRef,
    assertProject: () => calls.push('project'),
    readHistory: () => {
      calls.push('history');
      return history;
    },
    dryRun: () => {
      calls.push('dry-run');
      return result;
    },
    apply: args => {
      calls.push('apply');
      assert.deepEqual(args, [
        'db', 'push', '--remote', '--include-all', '--yes'
      ]);
    }
  };

  executeValidatedMigration(config);

  assert.deepEqual(calls, [
    'project', 'history', 'dry-run',
    'project', 'project', 'apply'
  ]);
});

test('validated migration blocks writes on unsafe inputs', async () => {
  const { executeValidatedMigration } =
    await import('../scripts/smart-migration-confirmation.mjs');

  const projectRef = 'abcdefghijklmnopqrst';
  let writes = 0;

  const base = {
    linkedProject: projectRef,
    assertProject: () => {},
    readHistory: () => ({
      projectRef,
      cliVersion: '3.2.0',
      pending: ['20261201100000']
    }),
    dryRun: () => ({
      status: 1,
      stdout: '',
      stderr: 'Failure'
    }),
    apply: () => { writes++; }
  };

  assert.throws(
    () => executeValidatedMigration(base),
    /dry-run failed/
  );

  assert.throws(
    () => executeValidatedMigration({
      ...base,
      readHistory: () => ({
        projectRef,
        cliVersion: '3.2.0',
        pending: ['20261201100000', '20261123000000']
      })
    }),
    /Unexpected pending migrations/
  );

  assert.throws(
    () => executeValidatedMigration({
      ...base,
      readHistory: () => ({
        projectRef: 'zyxwvutsrqponmlkjihg',
        cliVersion: '3.2.0',
        pending: ['20261201100000']
      })
    }),
    /project mismatch/
  );

  assert.equal(writes, 0);
});

test('Reconciliation refuses previously applied GMUD1 and GMUD2 migrations alone or mixed', async () => {
 const {executeValidatedMigration}=await import('../scripts/smart-migration-confirmation.mjs');
 for(const pending of [['20261123170000'],['20261123190000'],['20261201100000','20261123170000'],['20261201100000','20261123190000']]) {
  let writes=0;
  assert.throws(()=>executeValidatedMigration({linkedProject:'abcdefghijklmnopqrst',assertProject(){},
   readHistory:()=>({projectRef:'abcdefghijklmnopqrst',cliVersion:'3.2.0',pending}),
   dryRun(){throw new Error('must not reach dry run');},apply(){writes++;}}),/Unexpected pending migrations/);
  assert.equal(writes,0);
 }
});

test('CLI structured dry-run validates the exact reconciliation project, migration and empty seed/role plan', async () => {
 const {validateOutOfOrderMigrationPlan}=await import('../scripts/smart-migration-confirmation.mjs');
 const projectRef='abcdefghijklmnopqrst';
 const filename='20261201100000_reconcile_unlinked_mercado_livre_payments.sql';
 const history={projectRef,cliVersion:'3.2.0',pending:['20261201100000']};
 const output={upToDate:false,dryRun:true,migrations:[filename],seeds:[],roles:[],message:'Finished supabase db push.',
  target:{kind:'linked',project_ref:projectRef,project_name:'test',environment:'production'}};
 const result={status:0,stdout:JSON.stringify(output),stderr:`Target: project test (${projectRef}) · production\nInitialising login role...\nDRY RUN: migrations will *not* be pushed to the database.\nWould push these migrations:\n • ${filename}`};
 assert.deepEqual(validateOutOfOrderMigrationPlan(history,result),['db','push','--remote','--include-all','--yes']);
 for(const changed of [{...output,seeds:['seed.sql']},{...output,migrations:[filename,'20261123170000_create_sale_financial_identifiers.sql']},
  {...output,target:{...output.target,project_ref:'zyxwvutsrqponmlkjihg'}},{...output,unexpected:true}]){
  assert.throws(()=>validateOutOfOrderMigrationPlan(history,{...result,stdout:JSON.stringify(changed)}),/differs/);
 }
});


test('official CLI update notice is accepted without weakening migration validation', async () => {
  const { validateOutOfOrderMigrationPlan: validate } =
    await import('../scripts/smart-migration-confirmation.mjs');

  const projectRef = 'abcdefghijklmnopqrst';
  const filename = '20261201100000_reconcile_unlinked_mercado_livre_payments.sql';
  const history = {
    projectRef,
    cliVersion: '3.2.0',
    pending: ['20261201100000']
  };

  const notice = 'A new version of Supabase CLI is available: v3.4.0 (currently installed v3.2.0)';
  const help = 'We recommend updating regularly for new features and bug fixes: https://supabase.com/docs/guides/cli/getting-started#updating-the-supabase-cli';

  const result = {
    status: 0,
    signal: null,
    stdout: 'Finished supabase db push.',
    stderr: [
      `Target: project teste (${projectRef}) \u00b7 production`,
      'Initialising login role...',
      'DRY RUN: migrations will *not* be pushed to the database.',
      'Would push these migrations:',
      ` \u2022 ${filename}`,
      notice,
      help
    ].join('\n')
  };

  assert.deepEqual(validate(history, result),
    ['db', 'push', '--remote', '--include-all', '--yes']);

  for (const stderr of [
    result.stderr + '\nUnexpected message',
    result.stderr.replace(filename, '20261123190000_separate_sale_and_payment_finance.sql'),
    result.stderr.replace(projectRef, 'zyxwvutsrqponmlkjihg'),
    result.stderr.replace('currently installed v3.2.0', 'currently installed v3.3.0'),
    result.stderr.replace(help, 'Unknown warning'),
    result.stderr.replace('\n' + help, '')
  ]) {
    assert.throws(() => validate(history, { ...result, stderr }));
  }
});
