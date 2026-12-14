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
test('mixed day and timestamp precision is blocked',()=>{const exact={...p,SETTLEMENT_DATE:'2026-12-01T10:00:00-03:00'};delete exact.SETTLEMENT_DATE_SHORT;assert.throws(()=>planRefresh([{payload:p,raw:'new'}],[{id:'1',original_payload:exact,original_line:'old'}],w),/Mixed date precision/);});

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

async function simulatedImporter(state, {accepted=false}={}) {
 const calls=[],logs=[],stored=[];
 const report={id:'104665552',status:state,begin_date:october.start,end_date:'2026-11-02T02:59:59Z',date_created:'2026-12-13T22:34:29.404335Z',file_name:state==='processed'?'ed.csv':''};
 const account={id:'ed',name:'ML-ED',marketplace:'mercado_livre',access_token:'test-only',token_expires_at:'2099-01-01T00:00:00Z'};
 const db={from(table){let op='read',rows;const q={select(){return q},eq(){return q},contains(){return q},limit(){return q},order(){return q},range(){return q},insert(v){op='insert';rows=v;return q},update(v){op='update';rows=v;return q},upsert(v){op='upsert';rows=v;return q},then(resolve,reject){
  let data=[];
  if(table==='config_marketplace_accounts')data=[account];
  else if(table==='financial_api_responses'&&op==='read')data=accepted?[{id:'accepted-post'}]:[];
  else if(table==='financial_statement_entries'&&op==='upsert'){stored.push(...rows);data=rows;}
  return Promise.resolve({data,error:null}).then(resolve,reject);
 }};return q;}};
 const process={argv:['node','importer','--write','--generate-reports','--accounts=ML-ED','--sources=mp_settlement_report',`--start=${october.start}`,`--end=${october.end}`],cwd:()=>'.',env:{NEXT_PUBLIC_SUPABASE_URL:'https://ukfefrdaivqzxeeknmqr.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'test-only'}};
 const fetch=async(url,options)=>{
  calls.push({path:new URL(url).pathname,method:options.method});
  assert.equal(options.method,'GET','existing compatible report must never cause a POST');
  if(String(url).endsWith('/config'))return new Response(JSON.stringify({include_withdraw:true,separator:','}));
  if(String(url).endsWith('/list'))return new Response(JSON.stringify(state==='invisible'?[]:[report]));
  if(String(url).endsWith('/ed.csv'))return new Response('SOURCE_ID,TRANSACTION_TYPE,SETTLEMENT_DATE,REAL_AMOUNT\n1,SETTLEMENT,2026-10-31T23:59:59-03:00,10\n2,SETTLEMENT,2026-11-01T00:00:00-03:00,20');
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
test('accepted task absent from list is awaited without a replacement POST',async()=>{
 const result=await simulatedImporter('invisible',{accepted:true});
 assert.equal(result.summary.accounts[0].sources[0].failureKind,'waiting');assert.equal(result.calls.length,2);
});
