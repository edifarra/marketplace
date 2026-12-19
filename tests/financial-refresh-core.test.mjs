import test from 'node:test';
import assert from 'node:assert/strict';
import { refreshPeriod,refreshRows,movement,reportMatches,planRefresh } from '../scripts/financial-refresh-core.mjs';
const w={start:'2026-12-01T03:00:00.000Z',end:'2026-12-06T19:00:00.000Z'};
const p={SOURCE_ID:'190410138533',TRANSACTION_TYPE:'SETTLEMENT',SETTLEMENT_DATE_SHORT:'2026-12-01',REAL_AMOUNT:'78.29'};
test('period is explicit, max 31 days and no future',()=>{assert.deepEqual(refreshPeriod(w.start,w.end,Date.parse(w.end)),w);assert.throws(()=>refreshPeriod(w.start,'2027-01-04T03:00:00Z',Date.parse('2027-01-05')));assert.throws(()=>refreshPeriod(w.start,w.end,Date.parse(w.start)));assert.throws(()=>refreshPeriod('2026-12-01T04:00:00Z',w.end));});
test('short dates use explicit storage anchor, original preserved',()=>{assert.equal(movement(p).date,'2026-12-01T03:00:00.000Z');assert.match(movement(p).dateBasis,/NOT an observed timestamp/);assert.throws(()=>movement({...p,SETTLEMENT_DATE_SHORT:'2026-02-30'}));});
test('CSV validates required columns and width',()=>{assert.equal(refreshRows('SOURCE_ID,TRANSACTION_TYPE,SETTLEMENT_DATE_SHORT,REAL_AMOUNT\\n190410138533,SETTLEMENT,2026-12-01,78.29'.replace('\\n','\n'),',')[0].payload.SOURCE_ID,p.SOURCE_ID);assert.throws(()=>refreshRows('SOURCE_ID,REAL_AMOUNT\n1,2',','));});
test('report must cover cutoff and have been generated after cutoff',()=>{const r={begin_date:w.start,end_date:'2026-12-07T02:59:59Z',date_created:'2026-12-06T19:01:00Z'};assert.ok(reportMatches(r,w));assert.ok(!reportMatches({...r,date_created:'2026-12-06T18:00:00Z'},w));});
test('identity retains duplicate occurrences and replays exact rows',()=>{const r={payload:p,raw:'a'};const rows=planRefresh([r,r],[],w);assert.notEqual(rows[0].externalId,rows[1].externalId);const prior=rows.map((x,i)=>({id:String(i),original_payload:x.payload,original_line:x.raw}));assert.deepEqual(planRefresh([r,r],prior,w).map(x=>x.reuseId),['0','1']);});
test('mixed precision creates an immutable alternative observation, not a guessed timestamp',()=>{
 const exact={...p,SETTLEMENT_DATE:'2026-12-01T00:00:00-03:00'};delete exact.SETTLEMENT_DATE_SHORT;
 const old={id:'exact',source:'mp_settlement_report',original_payload:exact,original_line:'same'};
 const row={payload:p,raw:'same'};
 const before=JSON.stringify(old);
 const [planned]=planRefresh([row],[old],w);
 assert.equal(planned.reuseId,null);
 assert.equal(planned.date,new Date(movement(exact).date).toISOString());
 assert.match(planned.externalId,/:date:2026-12-01:1$/);
 assert.match(planned.dateBasis,/NOT an observed timestamp/);
 assert.equal(JSON.stringify(old),before);
 const daily={id:'day',source:'mp_settlement_report',original_payload:planned.payload,original_line:planned.raw,external_id:planned.externalId};
 const replay=planRefresh([row],[old,daily],w);
 assert.equal(replay[0].reuseId,'day');
 assert.deepEqual(importCore.selectStatementSnapshot([old,daily],replay.map(r=>r.reuseId)),[daily]);
 const [refined]=planRefresh([{payload:exact,raw:'same'}],[daily],w);
 assert.equal(refined.reuseId,null);
 assert.match(refined.externalId,/:2026-12-01T03:00:00\.000Z:1$/);
 assert.equal(planRefresh([{payload:exact,raw:'same'}],[daily,old],w)[0].reuseId,'exact');
});
test('same day multiplicity, different amounts and same-source timestamps are preserved',()=>{
 const daily=[{payload:p,raw:'row'},{payload:p,raw:'row'},{payload:{...p,REAL_AMOUNT:'99.99'},raw:'changed'}];
 const precise=['10:00:00','11:00:00'].map(time=>({payload:{...p,SETTLEMENT_DATE:`2026-12-01T${time}-03:00`,SETTLEMENT_DATE_SHORT:''},raw:time}));
 const prior=planRefresh(precise,[],w).map((r,i)=>({id:'precise-'+i,original_payload:r.payload,original_line:r.raw,external_id:r.externalId}));
 const first=planRefresh(daily,prior,w);
 assert.equal(first.length,3);
 assert.equal(new Set(first.map(r=>r.externalId)).size,3);
 assert.ok(first.every(r=>!r.reuseId));
 const saved=first.map((r,i)=>({id:'day-'+i,original_payload:r.payload,original_line:r.raw,external_id:r.externalId}));
 const replay=planRefresh([...daily].reverse(),[...prior,...saved],w);
 assert.equal(new Set(replay.map(r=>r.reuseId)).size,3);
 assert.ok(replay.every(r=>r.reuseId.startsWith('day-')));
 assert.deepEqual(replay.map(r=>r.externalId),first.map(r=>r.externalId));
 assert.equal(planRefresh(precise,[...prior,...saved],w).filter(r=>r.reuseId?.startsWith('precise-')).length,2);
});
test('identical raw text never reuses different monetary values or changed schema',()=>{
 const previous=[{id:'prior',original_payload:p,original_line:'same'}];
 assert.equal(planRefresh([{payload:{...p,REAL_AMOUNT:'0.01'},raw:'same'}],previous,w)[0].reuseId,null);
 assert.equal(planRefresh([{payload:{...p,FEE_AMOUNT:'0.01'},raw:'same'}],previous,w)[0].reuseId,null);
 const old={...p,METADATA:'[{fixture:value}]'},current={...p,METADATA:'[{"fixture":"value"}]'};
 assert.equal(planRefresh([{payload:current,raw:'same'}],[{id:'legacy',original_payload:old,original_line:'same'}],w)[0].reuseId,'legacy');
});

import { reportState, failureKind } from '../scripts/financial-refresh-core.mjs';
const october={start:'2026-10-01T03:00:00.000Z',end:'2026-11-01T03:00:00.000Z'};
// Captured response metadata: ED/GI first tasks, processed by the second attempt.
const evidence=[
 {id:'104665552',status:'processed',begin_date:october.start,end_date:'2026-11-02T02:59:59Z',date_created:'2026-12-13T22:34:29.404335Z',file_name:'ed.csv'},
 {id:'104665553',status:'processed',begin_date:october.start,end_date:'2026-11-02T02:59:59Z',date_created:'2026-12-13T22:34:35.365779Z',file_name:'gi.csv'}
];
test('real midnight BRT expansion reuses ED/GI processed reports',()=>{
 for(const r of evidence)assert.equal(reportState([r],october),'ready');
 assert.equal(reportState([{...evidence[0],status:'pending',file_name:''}],october),'waiting');
 assert.equal(reportState([{...evidence[0],status:'failed'}],october),'failed');
 assert.equal(reportState([],october),'missing');
 for(const change of [{begin_date:'2026-10-02T03:00:00Z'},{end_date:'2026-11-03T02:59:59Z'},{end_date:'2026-10-31T03:00:00Z'},{date_created:'2026-10-30T03:00:00Z'}])assert.equal(reportMatches({...evidence[0],...change},october),false);
});
test('original exclusive window filters normalized report and preserves prior identities',()=>{
 const rows=['2026-10-31','2026-11-01'].map(day=>({raw:day,payload:{...p,SETTLEMENT_DATE_SHORT:day}}));
 const before=JSON.stringify(rows);
 const plan=planRefresh(rows,[],october);assert.equal(plan.length,1);
 const prior=[{id:'historical',original_line:plan[0].raw,original_payload:plan[0].payload,external_id:'legacy'}];
 const old=JSON.stringify(prior);
 assert.equal(planRefresh(rows,prior,october)[0].reuseId,'historical');
 assert.equal(JSON.stringify(prior),old);assert.equal(JSON.stringify(rows),before);
});
test('intraday cutoff never treats a day-only anchor as an observed timestamp',()=>{
 const rows=[{raw:'day',payload:{...p,SETTLEMENT_DATE_SHORT:'2026-12-06'}},{raw:'before',payload:{...p,SETTLEMENT_DATE_SHORT:undefined,SETTLEMENT_DATE:'2026-12-06T18:59:59Z'}},{raw:'at',payload:{...p,SETTLEMENT_DATE_SHORT:undefined,SETTLEMENT_DATE:w.end}}];
 assert.deepEqual(planRefresh(rows,[],w).map(r=>r.raw),['before']);
});
test('waiting and definitive API failures remain distinct',()=>{
 assert.equal(failureKind({waiting:true}),'waiting');
 for(const httpStatus of [429,500,503])assert.equal(failureKind({httpStatus}),'retryable');
 for(const httpStatus of [400,401,403,404])assert.equal(failureKind({httpStatus}),'definitive');
});

import * as importCore from '../scripts/financial-import-core.mjs';
import * as refreshCore from '../scripts/financial-refresh-core.mjs';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

async function simulatedImporter(state, {accepted=false,previous=[],csv}={}) {
 const calls=[],logs=[],stored=[];
 const report={id:'104665552',status:state,begin_date:october.start,end_date:'2026-11-02T02:59:59Z',date_created:'2026-12-13T22:34:29.404335Z',file_name:state==='processed'?'ed.csv':''};
 const account={id:'ed',name:'ML-ED',marketplace:'mercado_livre',access_token:'test-only',token_expires_at:'2099-01-01T00:00:00Z'};
 const db={from(table){let op='read',rows;const q={select(){return q},eq(){return q},contains(){return q},limit(){return q},order(){return q},range(){return q},insert(v){op='insert';rows=v;return q},update(v){op='update';rows=v;return q},upsert(v){op='upsert';rows=v;return q},then(resolve,reject){
  let data=[];
  if(table==='config_marketplace_accounts')data=[account];
  else if(table==='financial_api_responses'&&op==='read')data=accepted?[{id:'accepted-post'}]:[];
  else if(table==='financial_statement_entries'&&op==='read')data=previous;
  else if(table==='financial_statement_entries'&&op==='upsert'){stored.push(...rows);data=rows;}
  return Promise.resolve({data,error:null}).then(resolve,reject);
 }};return q;}};
 const process={argv:['node','importer','--write','--generate-reports','--accounts=ML-ED','--sources=mp_settlement_report',`--start=${october.start}`,`--end=${october.end}`],cwd:()=>'.',env:{NEXT_PUBLIC_SUPABASE_URL:'https://ukfefrdaivqzxeeknmqr.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'test-only'}};
 const fetch=async(url,options)=>{
  calls.push({path:new URL(url).pathname,method:options.method});
  assert.equal(options.method,'GET','existing compatible report must never cause a POST');
  if(String(url).endsWith('/config'))return new Response(JSON.stringify({include_withdraw:true,separator:','}));
  if(String(url).endsWith('/list'))return new Response(JSON.stringify(state==='invisible'?[]:[report]));
  if(String(url).endsWith('/ed.csv'))return new Response(csv??'SOURCE_ID,TRANSACTION_TYPE,SETTLEMENT_DATE,REAL_AMOUNT\n1,SETTLEMENT,2026-10-31T23:59:59-03:00,10\n2,SETTLEMENT,2026-11-01T00:00:00-03:00,20');
  throw new Error('Unexpected simulated API path');
 };
 const source=readFileSync('scripts/import-financial-refresh.mjs','utf8').replace(/^import .*;\r?\n/gm,'');
 const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
 const bindings={...importCore,...refreshCore,nextEnv:{loadEnvConfig(){}},createClient:()=>db,randomUUID,writeFileSync(){throw new Error('Unexpected output file')},process,console:{log:value=>logs.push(value)},fetch};
 await new AsyncFunction(...Object.keys(bindings),source)(...Object.values(bindings));
 return {calls,stored,summary:JSON.parse(logs.at(-1))};
}
test('actual importer reuses a compatible pending report without generation or download',async()=>{
 const result=await simulatedImporter('pending');
 assert.deepEqual(result.calls.map(c=>c.path.split('/').at(-1)),['config','list']);
 assert.equal(result.summary.accounts[0].sources[0].failureKind,'waiting');assert.equal(result.stored.length,0);
});
test('actual importer downloads processed report once and excludes the original exclusive end',async()=>{
 const result=await simulatedImporter('processed');
 assert.equal(result.calls.filter(c=>c.path.endsWith('/ed.csv')).length,1);
 assert.equal(result.summary.accounts[0].sources[0].selectedReport.id,'104665552');
 assert.equal(result.stored.length,1);assert.equal(result.stored[0].original_payload.SOURCE_ID,'1');
 assert.deepEqual(result.summary.window,october);
});
test('actual importer preserves previous precision, selects only the current snapshot and replays without writes',async()=>{
 const previous=[{id:'old',source:'mp_settlement_report',original_payload:{SOURCE_ID:'1',TRANSACTION_TYPE:'SETTLEMENT',SETTLEMENT_DATE:'2026-10-31T23:59:59-03:00',REAL_AMOUNT:'10'},original_line:'old'}];
 const csv='SOURCE_ID,TRANSACTION_TYPE,SETTLEMENT_DATE_SHORT,REAL_AMOUNT\n1,SETTLEMENT,2026-10-31,10\n1,SETTLEMENT,2026-10-31,10\n2,SETTLEMENT,2026-11-01,20';
 const frozen=JSON.stringify(previous);
 const first=await simulatedImporter('processed',{previous,csv});
 const result=first.summary.accounts[0].sources[0];
 assert.equal(result.status,'complete');
 assert.equal(first.stored.length,2);
 assert.equal(result.selectedEntryIds.length,2);
 assert.ok(!result.selectedEntryIds.includes('old'));
 assert.equal(result.excluded,1);
 assert.equal(JSON.stringify(previous),frozen);
 assert.ok(first.stored.every(r=>r.occurred_at==='2026-10-31T03:00:00.000Z'&&r.date_basis.includes('NOT an observed timestamp')));
 const replay=await simulatedImporter('processed',{previous:[...previous,...first.stored],csv});
 assert.equal(replay.stored.length,0);
 assert.equal(replay.summary.accounts[0].sources[0].replayed,2);
 assert.deepEqual(new Set(replay.summary.accounts[0].sources[0].selectedEntryIds),new Set(result.selectedEntryIds));
 assert.deepEqual(first.calls.map(c=>c.method),['GET','GET','GET']);
 assert.deepEqual(replay.calls.map(c=>c.method),['GET','GET','GET']);
});
test('accepted task absent from list is awaited without a replacement POST',async()=>{
 const result=await simulatedImporter('invisible',{accepted:true});
 assert.equal(result.summary.accounts[0].sources[0].failureKind,'waiting');assert.equal(result.calls.length,2);
});

test('same settlement rule classifies remuneration plus withholding apart from sales for all Mercado Livre accounts',async()=>{
  const {classifySettlementReconciliation}=await import('../scripts/financial-refresh-core.mjs');
  const common={SOURCE_ID:'1754904750980',TRANSACTION_TYPE:'SETTLEMENT',SETTLEMENT_DATE_SHORT:'2026-12-18',ORDER_ID:'',PACK_ID:'',SHIPPING_ID:'',EXTERNAL_REFERENCE:'',PAYMENT_METHOD_TYPE:'',SALE_DETAIL:''};
  const row=payload=>({payload,date:'2026-12-18T03:00:00.000Z'});
  for(const account of ['ML-ED','ML-GI','ML-MEI']){
    const plan=[row({...common,REAL_AMOUNT:'1.19'}),row({...common,REAL_AMOUNT:'-0.27'}),row({...common,SOURCE_ID:'195573234790',ORDER_ID:'2000020254714154',SHIPPING_ID:'48851319101',REAL_AMOUNT:'-8.99'})];
    if(account==="ML-GI")for(const r of plan){delete r.payload.SALE_DETAIL;r.payload.DESCRIPTION="";}
    const result=classifySettlementReconciliation(plan);
    assert.equal(result.income.occurrences,1,account);
    assert.equal(result.income.creditCents,119);assert.equal(result.income.withholdingCents,27);assert.equal(result.income.netCents,92);
    assert.equal(result.income.saleReconciliation,false);assert.deepEqual(result.commercialSourceIds,['195573234790']);
    assert.deepEqual(result.unclassifiedSourceIds,[]);
  }
  const partial=classifySettlementReconciliation([row({...common,REAL_AMOUNT:'1.19'})]);
  assert.equal(partial.income.occurrences,0);assert.deepEqual(partial.commercialSourceIds,[]);assert.deepEqual(partial.unclassifiedSourceIds,[common.SOURCE_ID]);
  const missingSchema=classifySettlementReconciliation([row({SOURCE_ID:common.SOURCE_ID,TRANSACTION_TYPE:'SETTLEMENT',REAL_AMOUNT:'1.19'})]);
  assert.deepEqual(missingSchema.commercialSourceIds,[]);assert.equal(missingSchema.income.occurrences,0);
});
