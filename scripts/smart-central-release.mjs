// V2 control plane. Pure transitions; production adapters must independently
// verify every receipt and the operator's authenticated approval before writing.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { git } from './smart-git.mjs';
import { assertCandidate } from './smart-candidate.mjs';
import { assertDeploymentMetadata, classifyRange } from './smart-deploy-support.mjs';
import { deriveMigrationAuthorization } from './smart-migration-authorization.mjs';
import { PLAN_FILE, normalizePlan, planDigest, verifyPlanMessage } from './smart-deploy-metadata.mjs';

export const REPOSITORY = 'edifarra/marketplace';
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
const exactKeys = (value, keys) => value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const require = (condition, message) => { if (!condition) throw new Error(message); };
const canonical = value => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const impacts = c => ({ frontend:c.frontend, worker:c.worker, migration:c.migration, dependencies:c.dependencies });
const criteria = ['frontend','worker','migration','dependencies'];

function assertRange(root,{base,main,target}){
  require([base,main,target].every(sha),'Full commit SHAs required.');
  require(git(['rev-parse','HEAD'],{cwd:root})===target&&!git(['status','--porcelain'],{cwd:root}),
    'Planning requires the clean, exact target checkout.');
  for(const ref of [base,main,target]) require(git(['rev-parse',`${ref}^{commit}`],{cwd:root})===ref,'Expected exact commit object.');
  git(['merge-base','--is-ancestor',base,main],{cwd:root});
  git(['merge-base','--is-ancestor',main,target],{cwd:root});
  require(main!==target,'Target must contain changes beyond observed main.');
}

// Development planning is independent of the publication ledger. This is not
// an approval nor an executable release plan; its base can be origin/main.
export function previewCandidate(root,{base,main,target}){
  assertRange(root,{base,main,target});
  assertCandidate(root,target);
  const c=classifyRange(root,base,target);
  require(!c.files.includes(PLAN_FILE),'A candidate cannot edit the release plan.');
  const migration=deriveMigrationAuthorization({root,base,target});
  return {mode:'candidate-preview',repository:REPOSITORY,base,main,target,
    tree:git(['rev-parse',`${target}^{tree}`],{cwd:root}),files:c.files,impacts:impacts(c),
    migrations:migration.authorized.map(({version,blob})=>({version,blob}))};
}

// A publication approval must bind the final envelope commit, not the source
// candidate or the latest branch. The existing Vercel ignore contract remains.
export function createReleasePlan(root,{base,main,target}){
  assertRange(root,{base,main,target});
  const parent=git(['rev-parse',`${target}^`],{cwd:root});
  assertCandidate(root,parent);
  require(git(['diff','--name-only',parent,target],{cwd:root})===PLAN_FILE,'Release envelope may change only deployment metadata.');
  assertDeploymentMetadata(root,target,base);
  const c=classifyRange(root,base,target);
  const migration=deriveMigrationAuthorization({root,base,target});
  return validatePlan({schemaVersion:2,repository:REPOSITORY,base,main,target,
    tree:git(['rev-parse',`${target}^{tree}`],{cwd:root}),files:c.files,impacts:impacts(c),
    migrations:migration.authorized.map(({version,blob})=>({version,blob}))});
}

export function validatePlan(plan){
  require(exactKeys(plan,['schemaVersion','repository','base','main','target','tree','files','impacts','migrations'])&&
    plan.schemaVersion===2&&plan.repository===REPOSITORY&&[plan.base,plan.main,plan.target,plan.tree].every(sha)&&plan.main!==plan.target,
    'Invalid release plan identity.');
  require(Array.isArray(plan.files)&&plan.files.length>0&&plan.files.every(f=>typeof f==='string'&&f.length&&
    !f.startsWith('/')&&!f.includes('\\')&&!f.split('/').includes('..')&&!/[\r\n\0]/.test(f))&&
    JSON.stringify(plan.files)===JSON.stringify([...new Set(plan.files)].sort())&&plan.files.includes(PLAN_FILE),'Invalid release file inventory.');
  require(exactKeys(plan.impacts,criteria)&&criteria.every(k=>typeof plan.impacts[k]==='boolean'),'Invalid release impacts.');
  require(Array.isArray(plan.migrations)&&plan.migrations.every(m=>exactKeys(m,['version','blob'])&&/^\d+$/.test(m.version)&&sha(m.blob))&&
    new Set(plan.migrations.map(m=>m.version)).size===plan.migrations.length&&plan.impacts.migration===(plan.migrations.length>0),
    'Invalid migration inventory.');
  return structuredClone(plan);
}
export const releaseDigest = plan => digest(validatePlan(plan));
export const releaseSteps = p => [...(p.impacts.migration?['migrations']:[]),'main',...(p.impacts.frontend?['vercel']:[]),...(p.impacts.worker?['worker']:[])];
const stepsFor=releaseSteps;

// Local release-envelope preparation for the future authenticated controller.
// This helper is intentionally not wired into a production CLI yet. The
// controller must read the protected ledger and independently fetch main.
// No .smart-deploy-state.json is created or read.
export function prepareReleaseEnvelope(root,{state,observedMain,message}){
  const s=validateState(state);
  require(s.active===null&&observedMain===s.confirmed.commit,'A confirmed idle central baseline matching main is required.');
  require(typeof message==='string'&&message.trim()&&!/Smart-Deploy-/i.test(message),'Invalid release commit message.');
  const run=args=>git(args,{cwd:root});
  require(/^gmud\/.+/.test(run(['branch','--show-current'])),'Prepare release on an isolated GMUD branch.');
  const candidate=run(['rev-parse','HEAD']),base=s.confirmed.commit;
  previewCandidate(root,{base,main:observedMain,target:candidate});
  // Reuse the existing cumulative plan generator and Vercel contract.
  execFileSync(process.execPath,[fileURLToPath(new URL('./smart-deploy-prepare.mjs',import.meta.url)),`--base=${base}`],
    {cwd:root,stdio:'pipe',encoding:'utf8'});
  require(run(['diff','--cached','--name-only'])===PLAN_FILE&&run(['rev-parse','HEAD'])===candidate,
    'Release envelope must not change candidate source files.');
  const plan=normalizePlan(JSON.parse(run(['show',`:${PLAN_FILE}`])));
  const text=`${message.trim()}\n\nSmart-Deploy-Base: ${base}\nSmart-Deploy-Plan: ${planDigest(plan)}`;
  verifyPlanMessage(plan,text);
  const tree=run(['write-tree']);
  run(['commit','-m',text]);
  const target=run(['rev-parse','HEAD']);
  require(run(['rev-parse','HEAD^'])===candidate&&run(['rev-parse','HEAD^{tree}'])===tree,'Release envelope changed while committing.');
  const release=createReleasePlan(root,{base,main:observedMain,target});
  return {candidate,release,digest:releaseDigest(release)};
}

function validateReceipt(step,value,target){
  require(exactKeys(value,['commit','proof'])&&value.commit===target&&id(value.proof),'Invalid checkpoint receipt.');
  if(step==='main')require(value.proof===target,'main proof must be the exact verified SHA.');
  if(step==='vercel')require(/^dpl_[A-Za-z0-9]+$/.test(value.proof),'Vercel requires an exact deployment ID.');
  if(step==='migrations')require(hash(value.proof),'Migration receipt requires the verified history digest.');
  return structuredClone(value);
}

export function validateState(state){
  require(exactKeys(state,['schemaVersion','repository','confirmed','active'])&&state.schemaVersion===1&&state.repository===REPOSITORY,
    'Invalid central ledger schema.');
  const c=state.confirmed;
  require(exactKeys(c,['commit','verifiedAt','components'])&&sha(c.commit)&&iso(c.verifiedAt)&&
    exactKeys(c.components,['migrations','main','vercel','worker']),'Missing confirmed baseline evidence.');
  for(const step of ['migrations','main','vercel','worker']){
    const receipt=c.components[step];
    require(sha(receipt?.commit),'Invalid component baseline.');
    validateReceipt(step,receipt,receipt.commit);
  }
  require(c.components.main.commit===c.commit,'Main and confirmed baseline must agree.');
  if(state.active!==null){
    const a=state.active;
    require(exactKeys(a,['plan','digest','runId','approvalId','checkpoints'])&&id(a.runId)&&id(a.approvalId)&&
      a.digest===releaseDigest(a.plan)&&a.plan.base===c.commit,'Invalid or divergent active release.');
    const steps=stepsFor(a.plan);
    require(a.checkpoints&&typeof a.checkpoints==='object'&&!Array.isArray(a.checkpoints),'Invalid checkpoints.');
    const keys=Object.keys(a.checkpoints);
    require(keys.length<=steps.length&&steps.slice(0,keys.length).every(k=>keys.includes(k)),'Checkpoints must be a verified prefix of release steps.');
    for(const step of keys)validateReceipt(step,a.checkpoints[step],a.plan.target);
  }
  return structuredClone(state);
}

// Only the trusted controller may supply approvalId after independently
// authenticating an approval for the exact digest. An arbitrary CLI string is
// not authorization. Nothing here calls a provider.
export function claimRelease(state,plan,{digest:approvedDigest,runId,approvalId}){
  const s=validateState(state), p=validatePlan(plan);
  require(s.active===null,'Another release is active; verify and resume it, never replace it.');
  require(p.base===s.confirmed.commit&&p.main===s.confirmed.components.main.commit,'Release baseline or observed main changed.');
  require(approvedDigest===releaseDigest(p)&&id(runId)&&id(approvalId),'Approval must bind the exact release plan.');
  s.active={plan:p,digest:approvedDigest,runId,approvalId,checkpoints:{}};
  return validateState(s);
}

export function addCheckpoint(state,{runId,step,receipt}){
  const s=validateState(state), a=s.active;
  require(a&&a.runId===runId,'Active run ownership changed.');
  const next=stepsFor(a.plan)[Object.keys(a.checkpoints).length];
  require(step===next,'Checkpoint is out of order or already confirmed.');
  a.checkpoints[step]=validateReceipt(step,receipt,a.plan.target);
  return validateState(s);
}
export function resumeRelease(state,{oldRunId,newRunId,approvalId,digest:approvedDigest,previousRunTerminal}){
  const s=validateState(state), a=s.active;
  require(a&&a.runId===oldRunId&&newRunId!==oldRunId&&id(newRunId)&&id(approvalId)&&
    a.digest===approvedDigest&&previousRunTerminal===true,'Recovery requires the same plan, verified terminal prior execution and fresh approval.');
  a.runId=newRunId;a.approvalId=approvalId;
  return validateState(s);
}
// Confirmation is atomic with clearing the active plan. Unchanged components
// keep their previously observed SHAs and receipts; never equate them to main.
export function completeRelease(state,{runId,verifiedAt}){
  const s=validateState(state),a=s.active;
  require(a&&a.runId===runId&&iso(verifiedAt)&&verifiedAt>=s.confirmed.verifiedAt&&stepsFor(a.plan).every(k=>a.checkpoints[k]),'Cannot confirm an incomplete or unowned release.');
  s.confirmed={commit:a.plan.target,verifiedAt,components:{...s.confirmed.components,...a.checkpoints}};
  s.active=null;
  return validateState(s);
}
