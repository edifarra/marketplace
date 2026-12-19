import { releaseDigest, releaseSteps, validatePlan, claimRelease, resumeRelease,
  addCheckpoint, completeRelease } from './smart-central-release.mjs';

// No provider, credential or production CLI is wired here. The controller
// contract is deliberately injected and exercised with isolated fixtures.
// Production activation needs trusted adapters for authenticated approval,
// exact live-provider evidence and existing migration/Vercel/worker commands.
export async function runCentralRelease({store,plan,runId,approvalReference,resume=false,io}){
  const expected=validatePlan(plan);
  const digest=releaseDigest(expected);
  let current=await store.read();
  const recomputed=await io.recomputePlan(expected,current.state);
  if(releaseDigest(recomputed)!==digest)throw new Error('Actual centrally recomputed release plan differs.');
  const approval=await io.verifyApproval({reference:approvalReference,digest,target:expected.target,runId,resume});
  if(!approval||approval.digest!==digest||approval.target!==expected.target||typeof approval.id!=='string')
    throw new Error('Authenticated, exact release approval is required.');
  await io.preflight(expected,current.state); // read-only and fail-closed

  let next;
  if(resume){
    const old=current.state.active;
    if(!old||old.digest!==digest)throw new Error('Only the interrupted exact release can resume.');
    const terminal=await io.verifyPriorRunTerminal(old.runId);
    next=resumeRelease(current.state,{oldRunId:old.runId,newRunId:runId,approvalId:approval.id,digest,previousRunTerminal:terminal});
  }else{
    next=claimRelease(current.state,expected,{digest,runId,approvalId:approval.id});
  }
  // Claim is persisted remotely BEFORE any provider mutation. A concurrent or
  // ambiguous append aborts. There is no automatic lock expiration/takeover.
  current=await store.compareAndAppend(current.revision,next);
  async function assertOwnership(){
    const observed=await store.read();
    if(observed.revision!==current.revision||observed.state.active?.runId!==runId||observed.state.active.digest!==digest)
      throw new Error('Central release ownership changed.');
  }
  async function recheck(step,receipt){
    const observed=await io.observe(step,expected);
    if(observed?.kind!=='confirmed'||observed.receipt?.commit!==receipt.commit||observed.receipt?.proof!==receipt.proof)
      throw new Error(`Previously confirmed ${step} no longer matches live evidence.`);
  }
  for(const step of releaseSteps(expected)){
    await assertOwnership();
    const prior=current.state.active.checkpoints[step];
    if(prior){ await recheck(step,prior); continue; }
    let observed=await io.observe(step,expected);
    if(observed?.kind==='pending'){
      // Pending is a positive, provider-specific observation of a safe retry;
      // absence of evidence, timeouts or response ambiguity are NOT pending.
      await assertOwnership();
      await io.apply(step,expected);
      observed=await io.observe(step,expected);
    }
    if(observed?.kind!=='confirmed')throw new Error(`${step} outcome unconfirmed; preserve journal and recover by observation.`);
    next=addCheckpoint(current.state,{runId,step,receipt:observed.receipt});
    current=await store.compareAndAppend(current.revision,next);
  }
  // Preexisting receipts are evidence, not permission to skip live verification.
  for(const step of releaseSteps(expected)){
    await assertOwnership();
    await recheck(step,current.state.active.checkpoints[step]);
  }
  await io.finalCheck(expected,current.state);
  current=await store.compareAndAppend(current.revision,completeRelease(current.state,{runId,verifiedAt:io.now()}));
  return current;
}
