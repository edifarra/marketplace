import assert from 'node:assert/strict';
import { it } from 'node:test';
import { processFinancialRefreshActivity } from '../lib/financial-refresh-queue';

function fixture() {
 const history:any[]=[];const runs:any[]=[];const updates:any[]=[];const calls:any[]=[];const outcomes:any[]=[];
 const db:any={from(table:string){let stage:string|undefined;return {
  select(){return this},eq(k:string,v:any){if(k==='stage')stage=v;return this},order(){return this},limit(){return this},range(){return this},
  update(p:any){updates.push({table,...p});return this},
  async throwOnError(){return {data:table==='financial_import_runs'?runs:table==='marketplace_activity_history'?history.filter(h=>h.stage===stage):[]}}
 }}};
 const deps:any={db,history:async(id:string,stage:string,status:string,details:any)=>{history.push({stage,status,details})},
 complete:async(...args:any[])=>outcomes.push(['complete',...args]),fail:async(...args:any[])=>outcomes.push(['fail',...args]),
 execute:async(_exe:string,args:string[])=>{
  const get=(name:string)=>args.find(a=>a.startsWith(name+'='))!.slice(name.length+1);
  const account=get('--accounts'),source=get('--sources'),runId=get('--run-id');calls.push({account,source,start:get('--start')});
  const waiting=source==='mp_settlement_report'&&account==='ML-GI';
  const blocked=source==='mp_settlement_report'&&account==='ML MEI';
  const result={runId,status:waiting||blocked?'partial':'complete',accounts:[{account,sources:[{source,status:waiting?'waiting':blocked?'blocked':'complete',failureKind:waiting?'waiting':blocked?'definitive':undefined,coverage:{start:get('--start'),end:get('--end')}}]}]};
  runs.push({id:runId,status:result.status,summary:result});
  const stdout='log\n'+JSON.stringify(result);
  if(result.status==='partial')throw {code:1,stdout};
  return {stdout,stderr:''};
 }};
 return {deps,history,runs,updates,calls,outcomes};
}
it('pending GI and definitive MEI do not stop ED or any payments; retry reuses finished chunks',async()=>{
 const f=fixture();
 const activity={id:'request',attempt_count:5,raw_payload:{accounts:['ML-ED','ML-GI','ML-MEI'],start:'2026-10-01T03:00:00Z',end:'2026-12-01T03:00:00Z'}};
 await processFinancialRefreshActivity(activity,f.deps);
 assert.equal(f.calls.filter(c=>c.account==='ML-ED').length,4);
 assert.equal(f.calls.filter(c=>c.source==='mp_payments').length,6);
 assert.equal(f.calls.filter(c=>c.account==='ML-GI'&&c.source==='mp_settlement_report').length,1);
 assert.equal(f.updates[0].status,'retry');assert.equal(f.updates[0].attempt_count,4);assert.equal(f.outcomes.length,0);
 f.calls.length=0;
 await processFinancialRefreshActivity(activity,f.deps);
 assert.deepEqual(f.calls.map(c=>[c.account,c.source]),[['ML-GI','mp_settlement_report']]);
});
it('definitive failures are surfaced after independent sources finish',async()=>{
 const f=fixture();
 await processFinancialRefreshActivity({id:'r',attempt_count:1,raw_payload:{accounts:['ML-ED','ML-MEI'],start:'2026-10-01T03:00:00Z',end:'2026-11-01T03:00:00Z'}},f.deps);
 assert.equal(f.calls.length,4);assert.equal(f.outcomes[0][0],'fail');assert.equal(f.updates.length,0);
});
