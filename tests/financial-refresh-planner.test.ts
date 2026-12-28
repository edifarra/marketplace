import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { importerAccountName, planFinancialRefresh } from "../lib/financial-refresh-planner";

const base = Date.parse("2026-10-01T03:00:00.000Z");
const now = Date.parse("2026-12-13T20:00:00.000Z");

function run(account: string, source: string, start: string, end: string, status = "complete", warning?: string) {
  return {
    status: "complete",
    summary: { accounts: [{ account, sources: [{ source, status, coverage: { start, end }, coverageWarning: warning }] }] }
  };
}

describe("financial refresh planning", () => {
  it("maps the public ML-MEI label to the importer's configured account name", () => {
    assert.equal(importerAccountName("ML-MEI"), "ML MEI");
    assert.equal(importerAccountName("SP-ED"), "SP-ED");
    assert.throws(() => importerAccountName("unknown"));
  });

  it("validates individual and combined Mercado Livre account selections", () => {
    for (const accounts of [["ML-ED"], ["ML-GI"], ["ML-MEI"], ["ML-ED", "ML-GI", "ML-MEI"]]) {
      assert.deepEqual(planFinancialRefresh({ accounts, start: null, end: null, runs: [], now }).accounts, accounts);
    }
    assert.throws(() => planFinancialRefresh({ accounts: ["SP-ED"], start: null, end: null, runs: [], now }));
  });

  it("falls back to the minimum historical anchor when existing coverage is partial", () => {
    const runs = [run("ML-ED", "mp_settlement_report", "2026-10-01T03:00:00.000Z", "2026-12-01T03:00:00.000Z", "complete", "withdrawals excluded")];
    const plan = planFinancialRefresh({ accounts: ["ML-ED"], start: null, end: null, runs, now });
    assert.equal(plan.periods[0].start, "2026-10-01T03:00:00.000Z");
    assert.ok(plan.periods.every(period => Date.parse(period.end) - Date.parse(period.start) <= 31 * 86400000));
  });

  it("uses only contiguous complete coverage, the weakest source, and a seven day overlap", () => {
    const runs = [
      run("ML-ED", "mp_settlement_report", "2026-10-01T03:00:00.000Z", "2026-12-10T03:00:00.000Z"),
      run("ML-ED", "mp_payments", "2026-10-01T03:00:00.000Z", "2026-12-09T03:00:00.000Z"),
      run("ML-GI", "mp_settlement_report", "2026-10-01T03:00:00.000Z", "2026-12-10T03:00:00.000Z"),
      run("ML-GI", "mp_payments", "2026-10-01T03:00:00.000Z", "2026-11-20T03:00:00.000Z"),
      run("ML-GI", "mp_payments", "2026-11-21T03:00:00.000Z", "2026-12-12T03:00:00.000Z")
    ];
    const plan = planFinancialRefresh({ accounts: ["ML-ED", "ML-GI"], start: null, end: null, runs, now });
    assert.equal(plan.periods[0].start, "2026-11-13T03:00:00.000Z");
  });

  it("accepts an explicit period and rejects invalid windows", () => {
    const plan = planFinancialRefresh({ accounts: ["ML-MEI"], start: "2026-12-01T03:00:00.000Z", end: "2026-12-13T20:00:00.000Z", runs: [], now });
    assert.equal(plan.mode, "period");
    assert.equal(plan.periods.length, 1);
    assert.throws(() => planFinancialRefresh({ accounts: ["ML-ED"], start: "2026-12-01T04:00:00.000Z", end: "2026-12-13T20:00:00.000Z", runs: [], now }));
    assert.doesNotThrow(() => planFinancialRefresh({ accounts: ["ML-ED"], start: "2026-10-01T03:00:00.000Z", end: "2026-12-13T20:00:00.000Z", runs: [], now }));
  });
});

import { planFinancialRefreshWork, financialRetryPatch } from '../lib/financial-refresh-planner';
it('isolates accounts and sources and accepts successful sources in partial runs',()=>{
 const runs=[run('ML-GI','mp_payments','2026-10-01T03:00:00Z','2026-12-01T03:00:00Z')];runs[0].status='partial';
 const work=planFinancialRefreshWork({accounts:['ML-GI','ML-MEI'],start:null,end:null,runs,now});
 assert.equal(work.find(w=>w.account==='ML-GI'&&w.source==='mp_payments')?.period.start,'2026-11-24T03:00:00.000Z');
 assert.equal(work.find(w=>w.account==='ML-GI'&&w.source==='mp_settlement_report')?.period.start,'2026-10-01T03:00:00.000Z');
 assert.equal(work.find(w=>w.account==='ML-MEI')?.period.start,'2026-10-01T03:00:00.000Z');
});
it('does not consume failure attempts during report waits, even at the limit',()=>{
 for(const count of [1,3,5]){const patch=financialRetryPatch(count,now);assert.equal(patch.attempt_count,count-1);assert.equal(patch.status,'retry');assert.equal(Date.parse(patch.next_attempt_at),now+300000);assert.equal(patch.locked_at,null);}
});
it('does not bridge even a subsecond historical gap',()=>{
 const runs=[run('ML-GI','mp_payments','2026-10-01T03:00:00Z','2026-11-01T03:00:00Z'),run('ML-GI','mp_payments','2026-11-01T03:00:00.500Z','2026-12-10T03:00:00Z')];
 const work=planFinancialRefreshWork({accounts:['ML-GI'],start:null,end:null,runs,now});
 assert.equal(work.find(w=>w.source==='mp_payments')?.period.start,'2026-10-25T03:00:00.000Z');
});

it('five accounts use six existing ML sources and wallet-only SP sources within the fixed window',()=>{
 const start='2026-12-01T03:00:00.000Z',end='2026-12-13T19:20:00.321Z';
 const work=planFinancialRefreshWork({accounts:['ML-ED','ML-GI','ML-MEI','SP-ED','SP-GI'],start,end,runs:[],now});
 assert.equal(work.length,8);
 assert.deepEqual(work.filter(w=>w.account.startsWith('SP-')).map(w=>w.source),['shopee_wallet','shopee_wallet']);
 assert.ok(work.every(w=>w.period.start===start&&w.period.end===end));
 assert.throws(()=>planFinancialRefreshWork({accounts:['SP-ED'],start:null,end:null,runs:[],now}));
});
