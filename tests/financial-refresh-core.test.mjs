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
