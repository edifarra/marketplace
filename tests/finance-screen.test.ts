import assert from 'node:assert/strict';
import test from 'node:test';
import {installmentPlan,financialWindow,nextDue} from '../lib/finance-screen';
test('split preserves exact cents and clamps month-end without drift',()=>{const rows=installmentPlan(10001,3,true,'2027-01-31');assert.deepEqual(rows.map(x=>x.amount_cents),[3334,3334,3333]);assert.deepEqual(rows.map(x=>x.due_date),['2027-01-31','2027-02-28','2027-03-31']);});
test('repeat mode preserves each full amount and max 12 installments',()=>{assert.equal(installmentPlan(100,12,false,'2027-01-01').reduce((s,r)=>s+r.amount_cents,0),1200);assert.throws(()=>installmentPlan(100,13,false,'2027-01-01'));});
test('default due date and periods are based on São Paulo calendar',()=>{const now=new Date('2026-12-28T13:00:00Z');assert.equal(nextDue(now),'2027-01-01');assert.equal(financialWindow('7',now).start,'2026-12-22T03:00:00.000Z');assert.equal(financialWindow('month',now).start,'2026-12-01T03:00:00.000Z');assert.equal(financialWindow('30',now).start,'2026-11-29T03:00:00.000Z');});
