import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createCandidateCommit } from '../scripts/smart-candidate.mjs';
import { REPOSITORY, previewCandidate, prepareReleaseEnvelope, createReleasePlan, releaseDigest,
  validateState,claimRelease,addCheckpoint,resumeRelease,completeRelease } from '../scripts/smart-central-release.mjs';
import { centralGitStore } from '../scripts/smart-central-git-store.mjs';
import { runCentralRelease } from '../scripts/smart-central-controller.mjs';

const date='2026-01-01T00:00:00.000Z';
const receipt=(commit,proof)=>({commit,proof});
const confirmed=commit=>({schemaVersion:1,repository:REPOSITORY,confirmed:{commit,verifiedAt:date,components:{
  main:receipt(commit,commit),migrations:receipt(commit,'a'.repeat(64)),vercel:receipt(commit,'dpl_fixture'),worker:receipt(commit,'fixture-worker')
}},active:null});
const git=(cwd,args,input)=>execFileSync('git',args,{cwd,encoding:'utf8',input,stdio:[input===undefined?'ignore':'pipe','pipe','pipe']}).trim();
function repo(context,prefix){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),prefix));
  context.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const run=args=>git(root,args);
  run(['init','--initial-branch=main']);run(['config','user.name','Fixture']);run(['config','user.email','fixture@example.invalid']);run(['config','commit.gpgsign','false']);
  return {root,run};
}
function write(root,name,value){const p=path.join(root,name);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,value);}
function appFixture(context,{migration=true,frontend=true,worker=true}={}){
  const {root,run}=repo(context,'smart-v2-app-');
  write(root,'README.md','base');write(root,'supabase/migrations/100_base.sql','select 1;');
  write(root,'scripts/marketplace-worker.ts','// baseline worker');
  run(['add','.']);run(['commit','-m','fixture baseline']);const base=run(['rev-parse','HEAD']);
  run(['switch','-c','gmud/test']);
  if(frontend)write(root,'app/page.tsx','export default function Page(){return null}');
  if(worker)write(root,'scripts/marketplace-worker.ts','// change worker');
  if(migration)write(root,'supabase/migrations/101_new.sql','select 2;');
  write(root,'README.md','candidate');
  run(['add','.']);const target=createCandidateCommit(root,'fixture candidate');
  return {root,run,base,target,state:confirmed(base)};
}

test('candidate preview and controlled envelope do not require local deploy state; final plan binds exact release SHA and migration blob',context=>{
  const f=appFixture(context);
  const preview=previewCandidate(f.root,{base:f.base,main:f.base,target:f.target});
  assert.equal(preview.mode,'candidate-preview');assert.equal(preview.migrations[0].version,'101');
  assert.deepEqual(preview.impacts,{frontend:true,worker:true,migration:true,dependencies:false});
  const result=prepareReleaseEnvelope(f.root,{state:f.state,observedMain:f.base,message:'release fixture'});
  assert.equal(result.candidate,f.target);assert.notEqual(result.release.target,f.target);
  assert.equal(result.digest,releaseDigest(result.release));
  assert.equal(f.run(['rev-parse','main']),f.base);
  assert.equal(f.run(['diff','--name-only',f.target,result.release.target]),'.smart-deploy-plan.json');
  assert.equal(fs.existsSync(path.join(f.root,'.smart-deploy-state.json')),false);
  assert.deepEqual(createReleasePlan(f.root,{base:f.base,main:f.base,target:result.release.target}),result.release);
  assert.throws(()=>createReleasePlan(f.root,{base:f.base,main:f.base,target:f.target}),/exact target checkout/);
});

test('execution checkpoints are strictly ordered, survive recovery, and update only impacted component baselines',context=>{
  const f=appFixture(context,{migration:false,frontend:false,worker:true});
  const {release,digest}=prepareReleaseEnvelope(f.root,{state:f.state,observedMain:f.base,message:'worker release'});
  assert.throws(()=>claimRelease(f.state,release,{digest:'0'.repeat(64),runId:'one',approvalId:'a'}),/Approval/);
  let s=claimRelease(f.state,release,{digest,runId:'one',approvalId:'a'});
  assert.throws(()=>claimRelease(s,release,{digest,runId:'two',approvalId:'b'}),/active/);
  assert.throws(()=>addCheckpoint(s,{runId:'one',step:'worker',receipt:receipt(release.target,'worker-receipt')}),/out of order/);
  assert.throws(()=>completeRelease(s,{runId:'one',verifiedAt:date}),/incomplete/);
  s=addCheckpoint(s,{runId:'one',step:'main',receipt:receipt(release.target,release.target)});
  assert.throws(()=>resumeRelease(s,{oldRunId:'one',newRunId:'two',approvalId:'b',digest,previousRunTerminal:false}),/Recovery/);
  s=resumeRelease(s,{oldRunId:'one',newRunId:'two',approvalId:'b',digest,previousRunTerminal:true});
  assert.throws(()=>addCheckpoint(s,{runId:'one',step:'worker',receipt:receipt(release.target,'worker-receipt')}),/ownership/);
  s=addCheckpoint(s,{runId:'two',step:'worker',receipt:receipt(release.target,'worker-receipt')});
  const done=completeRelease(s,{runId:'two',verifiedAt:date});
  assert.equal(done.active,null);assert.equal(done.confirmed.commit,release.target);
  assert.equal(done.confirmed.components.worker.commit,release.target);
  assert.equal(done.confirmed.components.vercel.commit,f.base);
  assert.equal(done.confirmed.components.migrations.commit,f.base);
  assert.deepEqual(f.state,confirmed(f.base));
});

test('migrations precede main and all impacted components require evidence before completion',context=>{
  const f=appFixture(context);
  const {release,digest}=prepareReleaseEnvelope(f.root,{state:f.state,observedMain:f.base,message:'full release'});
  let s=claimRelease(f.state,release,{digest,runId:'run',approvalId:'owner-approval'});
  const add=(step,proof)=>s=addCheckpoint(s,{runId:'run',step,receipt:receipt(release.target,proof)});
  assert.throws(()=>add('main',release.target),/order/);
  assert.throws(()=>add('migrations','invalid'),/digest/);
  add('migrations','c'.repeat(64));add('main',release.target);
  assert.throws(()=>add('worker','worker-receipt'),/order/);
  add('vercel','dpl_exact');
  assert.throws(()=>completeRelease(s,{runId:'run',verifiedAt:date}),/incomplete/);
  add('worker','worker-receipt');assert.equal(completeRelease(s,{runId:'run',verifiedAt:date}).confirmed.commit,release.target);
});

test('state schema rejects extra fields, false main proofs and premature checkpoint ordering',context=>{
  const f=appFixture(context);
  const bad=structuredClone(f.state);bad.confirmed.components.main.proof='bad';
  assert.throws(()=>validateState(bad),/exact verified SHA/);
  assert.throws(()=>validateState({...f.state,secret:'not allowed'}),/schema/);
  const {release,digest}=prepareReleaseEnvelope(f.root,{state:f.state,observedMain:f.base,message:'fixture release'});
  const s=claimRelease(f.state,release,{digest,runId:'r',approvalId:'a'});
  s.active.checkpoints.worker=receipt(release.target,'receipt');
  assert.throws(()=>validateState(s),/prefix/);
});

test('central Git ledger uses append-only CAS across independent clones; missing state never bootstraps',context=>{
  const f=appFixture(context,{migration:false,frontend:false});
  const {release,digest}=prepareReleaseEnvelope(f.root,{state:f.state,observedMain:f.base,message:'fixture release'});
  const {root:control,run}=repo(context,'smart-v2-ledger-');
  const remote=fs.mkdtempSync(path.join(os.tmpdir(),'smart-v2-remote-'));
  context.after(()=>fs.rmSync(remote,{recursive:true,force:true}));
  git(remote,['init','--bare']);run(['remote','add','origin',remote]);
  const first=centralGitStore({cwd:control});
  assert.throws(()=>first.read(),/ledger Git operation failed/);
  // Fixture-only seed. Production bootstrap requires separate reviewed provider evidence.
  write(control,'state.json',JSON.stringify(f.state));run(['add','.']);run(['commit','-m','fixture confirmed baseline']);
  run(['push','origin','HEAD:refs/heads/smart-deploy-state']);
  const {root:other}=repo(context,'smart-v2-other-');
  git(other,['remote','add','origin',remote]);
  const second=centralGitStore({cwd:other});
  const a=first.read(),b=second.read();
  assert.equal(a.revision,b.revision);
  const claimed=claimRelease(a.state,release,{digest,runId:'one',approvalId:'owner'});
  const wrote=first.compareAndAppend(a.revision,claimed);
  assert.equal(git(remote,['rev-parse','refs/heads/smart-deploy-state']),wrote.revision);
  assert.equal(git(remote,['rev-parse',`${wrote.revision}^`]),a.revision);
  assert.throws(()=>second.compareAndAppend(b.revision,claimed),/Stale/);
  assert.equal(second.read().state.active.runId,'one');
  const checkpoint=addCheckpoint(second.read().state,{runId:'one',step:'main',receipt:receipt(release.target,release.target)});
  const advanced=second.compareAndAppend(wrote.revision,checkpoint);
  assert.equal(first.read().revision,advanced.revision);
  assert.equal(first.read().state.active.checkpoints.main.commit,release.target);
});

function simulatedController(initial,release,{crashOn,unknownOn,approve=true}={}){
  let revision=0,state=structuredClone(initial),crashed=false;
  const actions=[],live={};
  const store={
    read:()=>({revision,state:structuredClone(state)}),
    compareAndAppend:(expected,next)=>{
      assert.equal(expected,revision);revision++;state=structuredClone(next);
      return {revision,state:structuredClone(state)};
    }
  };
  const proof={migrations:'c'.repeat(64),main:release.target,vercel:'dpl_simulated',worker:'runtime-proof'};
  const io={
    recomputePlan:()=>release,verifyApproval:({digest,target,runId})=>approve?{id:`approval-${runId}`,digest,target}:null,
    preflight:()=>{},verifyPriorRunTerminal:()=>true,finalCheck:()=>{},now:()=>date,
    observe:step=>unknownOn===step?{kind:'unknown'}:live[step]?{kind:'confirmed',receipt:live[step]}:{kind:'pending'},
    apply:step=>{
      assert.ok(state.active,'Provider mutation requires durable claim');
      actions.push(step);live[step]=receipt(release.target,proof[step]);
      if(step===crashOn&&!crashed){crashed=true;throw new Error('simulated loss after provider applied');}
    }
  };
  return {store,io,actions,live};
}

test('controller resumes after acknowledgement loss without repeating provider actions',async context=>{
  const f=appFixture(context);const {release}=prepareReleaseEnvelope(f.root,{state:f.state,observedMain:f.base,message:'controller fixture'});
  const {store,io,actions}=simulatedController(f.state,release,{crashOn:'main'});
  await assert.rejects(runCentralRelease({store,plan:release,runId:'one',approvalReference:'fixture',io}),/simulated loss/);
  assert.deepEqual(actions,['migrations','main']);
  assert.ok(store.read().state.active.checkpoints.migrations);
  assert.equal(store.read().state.active.checkpoints.main,undefined);
  assert.equal(store.read().state.confirmed.commit,f.base);
  const done=await runCentralRelease({store,plan:release,runId:'two',approvalReference:'fresh fixture',resume:true,io});
  assert.deepEqual(actions,['migrations','main','vercel','worker']);
  assert.equal(done.state.active,null);
  assert.equal(done.state.confirmed.commit,release.target);
});
test('controller blocks unauthorized and ambiguous execution without any provider mutation',async context=>{
  const f=appFixture(context);const {release}=prepareReleaseEnvelope(f.root,{state:f.state,observedMain:f.base,message:'controller fixture'});
  const denied=simulatedController(f.state,release,{approve:false});
  await assert.rejects(runCentralRelease({store:denied.store,plan:release,runId:'one',approvalReference:'fixture',io:denied.io}),/approval/);
  assert.equal(denied.store.read().revision,0);assert.deepEqual(denied.actions,[]);
  const unknown=simulatedController(f.state,release,{unknownOn:'migrations'});
  await assert.rejects(runCentralRelease({store:unknown.store,plan:release,runId:'one',approvalReference:'fixture',io:unknown.io}),/unconfirmed/);
  assert.deepEqual(unknown.actions,[]);
  assert.equal(unknown.store.read().state.active.runId,'one');
  unknown.io.verifyPriorRunTerminal=()=>false;
  await assert.rejects(runCentralRelease({store:unknown.store,plan:release,runId:'two',approvalReference:'fixture',resume:true,io:unknown.io}),/Recovery/);
  assert.deepEqual(unknown.actions,[]);
});
