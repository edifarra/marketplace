// Append-only state transport for a separate private operational repository.
// The trusted controller configures the remote; never accept a remote URL from
// candidate code or expose its credentials. No bootstrap/force push/delete path.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { validateState } from './smart-central-release.mjs';

const REF='refs/heads/smart-deploy-state';
const SHA=/^[a-f0-9]{40}$/;

export function centralGitStore({cwd,remote='origin'}){
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote))throw new Error('Use a configured control repository remote name.');
  const run=(args,input)=>{
    try{return execFileSync('git',args,{cwd,encoding:'utf8',input,stdio:[input===undefined?'ignore':'pipe','pipe','pipe'],timeout:60000,maxBuffer:2*1024*1024,
      env:{...process.env,GIT_TERMINAL_PROMPT:'0'}}).trim();}
    catch{throw new Error(`Central ledger Git operation failed (${args[0]}).`);}
  };
  // Capture a single immutable fetch/push destination without exposing URLs.
  const fetchUrl=run(['remote','get-url','--all',remote]);
  const pushUrl=run(['remote','get-url','--push','--all',remote]);
  if(!fetchUrl||fetchUrl.includes('\n')||fetchUrl!==pushUrl)throw new Error('Central ledger requires a single matching fetch/push remote.');
  const assertRemote=()=>{
    if(run(['remote','get-url','--all',remote])!==fetchUrl||run(['remote','get-url','--push','--all',remote])!==pushUrl)
      throw new Error('Control repository remote changed.');
  };
  function remoteRevision(){
    assertRemote();
    const line=run(['ls-remote','--exit-code','--refs',remote,REF]);
    const [sha,ref,...extra]=line.split(/\s+/);
    if(!SHA.test(sha)||ref!==REF||extra.length)throw new Error('Confirmed central ledger ref is unavailable.');
    return sha;
  }
  function read(){
    const revision=remoteRevision();
    const local=`refs/smart-control/read/${randomUUID()}`;
    try {
      assertRemote();
      run(['fetch','--no-tags','--no-write-fetch-head',remote,`${REF}:${local}`]);
      if(run(['rev-parse',local])!==revision)throw new Error('Central ledger moved while reading; retry read.');
      if(run(['ls-tree','--name-only',revision])!=='state.json')throw new Error('Unexpected central ledger tree.');
      return {revision,state:validateState(JSON.parse(run(['show',`${revision}:state.json`])))};
    } finally {
      // Delete only this temporary LOCAL fetch ref, never the authoritative ref.
      try {run(['update-ref','-d',local]);}catch{/* A failed cleanup cannot change remote state. */}
    }
  }
  function compareAndAppend(expectedRevision,nextState){
    if(!SHA.test(expectedRevision))throw new Error('Full expected ledger revision required.');
    const next=validateState(nextState);
    const current=read();
    if(current.revision!==expectedRevision)throw new Error('Stale central ledger revision; no write performed.');
    const blob=run(['hash-object','-w','--stdin'],JSON.stringify(next,null,2)+'\n');
    const tree=run(['mktree'],`100644 blob ${blob}\tstate.json\n`);
    const commit=run(['commit-tree',tree,'-p',expectedRevision,'-m','Smart Deploy operational checkpoint']);
    if(remoteRevision()!==expectedRevision)throw new Error('Central ledger changed before append; no write performed.');
    assertRemote();
    // A normal non-force fast-forward push is the final concurrent-write guard.
    // Production provisioning must prohibit deletion/force updates of this ref.
    run(['push','--porcelain',remote,`${commit}:${REF}`]);
    if(remoteRevision()!==commit)throw new Error('Ledger append outcome requires reread; do not retry side effects.');
    return {revision:commit,state:next};
  }
  return {read,compareAndAppend};
}
