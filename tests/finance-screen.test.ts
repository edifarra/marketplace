import assert from 'node:assert/strict';
import test from 'node:test';
import {installmentPlan,financialWindow,nextDue} from '../lib/finance-screen';
test('split preserves exact cents and clamps month-end without drift',()=>{const rows=installmentPlan(10001,3,true,'2027-01-31');assert.deepEqual(rows.map(x=>x.amount_cents),[3334,3334,3333]);assert.deepEqual(rows.map(x=>x.due_date),['2027-01-31','2027-02-28','2027-03-31']);});
test('repeat mode preserves each full amount and max 12 installments',()=>{assert.equal(installmentPlan(100,12,false,'2027-01-01').reduce((s,r)=>s+r.amount_cents,0),1200);assert.throws(()=>installmentPlan(100,13,false,'2027-01-01'));});
test('default due date and periods are based on São Paulo calendar',()=>{const now=new Date('2026-12-28T13:00:00Z');assert.equal(nextDue(now),'2027-01-01');assert.equal(financialWindow('7',now).start,'2026-12-22T03:00:00.000Z');assert.equal(financialWindow('month',now).start,'2026-12-01T03:00:00.000Z');assert.equal(financialWindow('30',now).start,'2026-11-29T03:00:00.000Z');});
import {statementWindow,accountRefreshStatus,refreshActive,refreshSucceeded,financialReadsBlocked,movementDescription,type RefreshStatus} from '../lib/finance-screen';
test('statement pages are bounded, disjoint, and clipped to selected month',()=>{
 const now=new Date('2026-12-28T15:00:00Z');
 const a=statementWindow('2026-12',0,now),b=statementWindow('2026-12',10,now),c=statementWindow('2026-12',20,now);
 assert.deepEqual(a,{start:'2026-12-19T03:00:00.000Z',end:'2026-12-29T03:00:00.000Z',hasMore:true});
 assert.equal(b.end,a.start);assert.equal(c.end,b.start);assert.equal(c.start,'2026-12-01T03:00:00.000Z');assert.equal(c.hasMore,false);
 assert.equal(statementWindow('2027-01',0,now).hasMore,false);assert.throws(()=>statementWindow('2026-12',11,now));
});
test('worker state does not equate a completed source to a completed request',()=>{
 const status:RefreshStatus={id:'r',status:'processing',result:null,processedAt:null,accounts:['ML-MEI','SP-ED'],work:[{account:'ML-MEI',source:'mp_settlement_report',status:'complete',failureKind:null,warning:'coverage'},{account:'SP-ED',source:'shopee_wallet',status:null,failureKind:null,warning:null}]};
 assert.equal(refreshActive(status),true);assert.equal(refreshSucceeded(status),false);
 assert.equal(accountRefreshStatus(status,'ML MEI'),'Atualizado com ressalvas');assert.equal(accountRefreshStatus(status,'SP-ED'),'Em processamento');
 status.status='error';assert.equal(refreshSucceeded(status),false);assert.equal(accountRefreshStatus(status,'SP-ED'),'Falha');
 status.status='processed';status.work[1].status='complete';assert.equal(refreshSucceeded(status),true);
 assert.equal(movementDescription({group_kind:'sale',movement_type:'ESCROW_VERIFIED_ADD'}),'Recebimento de venda');
 assert.equal(movementDescription({group_kind:'yield',movement_type:'SETTLEMENT'}),'Rendimento financeiro');
});
test('waiting reports and future retries remain active without permitting financial reload',()=>{
 const status:RefreshStatus={id:'retry',status:'retry',result:null,processedAt:null,nextAttemptAt:'2026-12-28T16:30:00Z',checkedAt:'2026-12-28T16:25:00Z',accounts:['ML-ED','SP-GI'],work:[{account:'ML-ED',source:'mp_settlement_report',status:'waiting',failureKind:'waiting',warning:null},{account:'SP-GI',source:'shopee_wallet',status:'complete',failureKind:null,warning:null}]};
 assert.equal(refreshActive(status),true);assert.equal(refreshSucceeded(status),false);
 assert.equal(accountRefreshStatus(status,'ML-ED'),'Aguardando relatório');
 assert.equal(accountRefreshStatus(status,'SP-GI'),'Atualizado');
 status.work[0].failureKind='retryable';assert.equal(accountRefreshStatus(status,'ML-ED'),'Aguardando retentativa');
 status.status='processing';assert.equal(accountRefreshStatus(status,'ML-ED'),'Em processamento');
});

test('unknown status blocks financial reads until a successful status response',()=>{
 assert.equal(financialReadsBlocked(null,false,true),true);
 assert.equal(financialReadsBlocked(null,false,false),false);
 const pending:RefreshStatus={id:'retry',status:'retry',result:null,processedAt:null,accounts:['ML-ED'],work:[]};
 assert.equal(financialReadsBlocked(pending,true,false),true);
 const done:RefreshStatus={...pending,status:'processed',result:'complete',work:[{account:'ML-ED',source:'mp_settlement_report',status:'complete',warning:null,failureKind:null}]};
 assert.equal(financialReadsBlocked(done,true,false),false);
 assert.equal(financialReadsBlocked(done,true,true),true);
});
