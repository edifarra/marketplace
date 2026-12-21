import assert from "node:assert/strict";
import test from "node:test";
import {dashboardDispatchCalendar,dispatchEligible} from "../lib/dashboard-dispatch";
import {dashboardMetrics,type DashboardSale} from "../lib/dashboard-metrics";

const now=new Date("2026-12-20T23:00:00Z");
function ml(id:string,patch:Partial<DashboardSale>={},ship:Record<string,unknown>={status:"ready_to_ship",substatus:"ready_to_print"},sla:Record<string,unknown>={}):DashboardSale{
  return {id,order_id:id,marketplace:"mercado_livre",status_original:"ready_to_ship",valor_produtos:"100.00",data_venda:"2026-12-17T12:00:00Z",created_at:"2026-12-17T12:00:00Z",raw_data:{marketplace_account_id:"ml",payload:{order:{status:"paid"},shipment:ship,shipmentSla:sla}},...patch};
}
test("16:00 BRT moves to next business day without losing older dispatch",()=>{
  for(const [stamp,target] of [
    ["2026-12-18T18:59:59Z","2026-12-18"],
    ["2026-12-18T19:00:00Z","2026-12-21"],
    ["2026-12-19T12:00:00Z","2026-12-21"],
    ["2026-12-20T23:00:00Z","2026-12-21"],
    ["2026-12-21T18:59:59Z","2026-12-21"],
    ["2026-12-21T19:00:00Z","2026-12-22"],
    ["2026-12-24T19:00:00Z","2026-12-28"],
    ["2026-12-31T19:00:00Z","2027-01-04"],
    ["2026-12-07T19:00:00Z","2026-12-09"],
    ["2026-07-08T19:00:00Z","2026-07-10"],
    ["2026-04-02T19:00:00Z","2026-04-06"],
    ["2026-06-03T19:00:00Z","2026-06-05"]
  ])assert.equal(dashboardDispatchCalendar(new Date(stamp)).key,target,stamp);
  assert.equal(dashboardDispatchCalendar(now).nextTransitionAt,"2026-12-21T19:00:00.000Z");
  assert.equal(dashboardDispatchCalendar(now,new Set(["2026-12-21"])).key,"2026-12-22");
});
test("accumulated unposted shipment includes printed labels and excludes future buffers and actual posts",()=>{
  const cal=dashboardDispatchCalendar(now);
  const queued=ml("old");
  const printed=ml("printed",{}, {status:"ready_to_ship",substatus:"printed"});
  const nextMonday=ml("monday",{status_original:"pending"},{status:"pending",substatus:"buffered",lead_time:{buffering:{date:"2026-12-21T00:00:00Z"}}},{expected_date:"2026-12-21T23:59:59-03:00"});
  const future=ml("future",{status_original:"pending"},{status:"pending",substatus:"buffered",lead_time:{buffering:{date:"2026-12-22T00:00:00Z"}}},{expected_date:"2026-12-22T23:59:59-03:00"});
  const shipped=ml("shipped",{status_original:"shipped"},{status:"shipped"});
  const posted=ml("posted",{raw_data:{marketplace_account_id:"ml",marketplace_posted_at:"2026-12-18T12:00:00Z",payload:{order:{status:"paid"},shipment:{status:"ready_to_ship"}}}});
  const cancelled=ml("cancelled",{status_original:"cancelled"});
  assert.deepEqual([queued,printed,nextMonday,future,shipped,posted,cancelled].map(s=>dispatchEligible(s,cal,now)),[true,true,true,false,false,false,false]);
  assert.equal(dispatchEligible(future,dashboardDispatchCalendar(new Date("2026-12-21T19:00:00Z")),new Date("2026-12-21T19:00:00Z")),true);
});
test("dispatch amounts and platform counts use exactly the same unique commercial orders, not label statuses",()=>{
  const a=ml("a",{finance:{gross:90,net:70,forecast:false,grossBasis:"payments"}});
  const b=ml("b",{finance:{gross:120,net:90,forecast:false,grossBasis:"payments"}},{status:"ready_to_ship",substatus:"printed"});
  const sp=ml("sp",{marketplace:"shopee",status_original:"READY_TO_SHIP",raw_data:{marketplace_account_id:"sp",payload:{order:{order_status:"READY_TO_SHIP",ship_by_date:1797994799}}},finance:{gross:55,net:20,forecast:true,grossBasis:"shopee"}});
  const future=ml("future",{status_original:"pending"},{status:"pending",substatus:"buffered",lead_time:{buffering:{date:"2026-12-30T00:00:00Z"}}});
  const result=dashboardMetrics([a,b,sp,future],[],[a,a,b,sp,future],now);
  assert.deepEqual(result.dispatch.total,{count:3,gross:265});
  assert.deepEqual(result.dispatch.ml,{count:2,gross:210});
  assert.deepEqual(result.dispatch.sp,{count:1,gross:55});
  assert.equal(result.month.count,4); // paid buffered ML is a sale, though not this dispatch
  assert.equal(result.netObserved,180);
  assert.equal(result.netMissing,1);
  assert.equal(result.netForecasts,1);
});

test("unknown local holiday keeps today's unposted backlog before 16h and carries it into tomorrow after cutoff",()=>{
  const before=new Date("2026-12-21T18:59:59Z"),after=new Date("2026-12-21T19:00:00Z");
  const older=ml("older"),today=ml("today",{data_venda:"2026-12-21T16:00:00Z"});
  const tomorrow=ml("tomorrow",{status_original:"pending"},{status:"pending",substatus:"buffered",lead_time:{buffering:{date:"2026-12-22T00:00:00Z"}}});
  const postedWithStaleShipment=ml("stale",{status_original:"shipped"});
  const rows=[older,today,tomorrow,postedWithStaleShipment];
  assert.equal(dashboardMetrics(rows,[],rows,before).dispatch.total.count,2);
  assert.equal(dashboardMetrics(rows,[],rows,after).dispatch.total.count,3);
});
