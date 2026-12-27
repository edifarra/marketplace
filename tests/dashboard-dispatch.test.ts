import assert from "node:assert/strict";
import test from "node:test";
import {dashboardDispatchCalendar,dashboardDispatchSchedule,dispatchEligible} from "../lib/dashboard-dispatch";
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
  assert.deepEqual(result.dispatch.first?.total,{count:2,gross:210});
  assert.deepEqual(result.dispatch.first?.ml,{count:2,gross:210});
  assert.deepEqual(result.dispatch.first?.sp,{count:0,gross:0});
  assert.deepEqual(result.dispatch.first?.released.total,{count:1,gross:55});
  assert.deepEqual(result.dispatch.first?.released.sp,{count:1,gross:55});
  assert.deepEqual(result.dispatch.second?.total,{count:1,gross:55});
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
  assert.equal(dashboardMetrics(rows,[],rows,before).dispatch.first?.total.count,2);
  assert.equal(dashboardMetrics(rows,[],rows,after).dispatch.first?.total.count,3);
});

function shopee(id:string,deadline:unknown,patch:Partial<DashboardSale>={}):DashboardSale{
  return ml(id,{marketplace:"shopee",status_original:"READY_TO_SHIP",raw_data:{payload:{order:{order_status:"READY_TO_SHIP",ship_by_date:deadline,package_list:[{logistics_status:"LOGISTICS_READY"}]}}},finance:{gross:50,net:30,forecast:false,grossBasis:"shopee"},...patch});
}
function scheduledMl(id:string,date:string,buffered=true):DashboardSale{
  return ml(id,{status_original:buffered?"pending":"ready_to_ship"},
    {status:buffered?"pending":"ready_to_ship",substatus:buffered?"buffered":"ready_to_print",lead_time:{buffering:{date:buffered?date+"T00:00:00Z":null}}},
    {expected_date:date+"T23:59:59-03:00"});
}
test("Christmas simulation: skip days with no dispatch, classify official deadlines and separate released extras",()=>{
  const christmas=new Date("2026-12-25T15:00:00Z");
  const monday="2026-12-28",tuesday="2026-12-29";
  const spMonday=Date.parse(monday+"T23:59:59-03:00")/1000;
  const spTuesday=Date.parse(tuesday+"T23:59:59-03:00")/1000;
  const pending=[
    ml("already-late"),
    ...Array.from({length:5},(_,i)=>scheduledMl("monday"+i,monday)),
    ...Array.from({length:4},(_,i)=>shopee("s"+i,spMonday)),
    scheduledMl("tue",tuesday),shopee("sp-tue",String(spTuesday)),
    scheduledMl("wed","2026-12-30"),
    scheduledMl("far","2027-01-04")
  ];
  const result=dashboardMetrics(pending,[],pending,christmas).dispatch;
  assert.equal(result.first?.key,monday);
  assert.deepEqual(result.first?.total,{count:10,gross:800});
  assert.deepEqual(result.first?.ml,{count:6,gross:600});
  assert.deepEqual(result.first?.sp,{count:4,gross:200});
  assert.deepEqual(result.first?.released.sp,{count:1,gross:50});
  assert.deepEqual(result.first?.released.total,{count:1,gross:50});
  assert.equal(result.second?.key,tuesday);
  assert.deepEqual(result.second?.total,{count:2,gross:150});
  assert.deepEqual(result.second?.released.total,{count:0,gross:0});
  assert.equal(result.nextTransitionAt,"2026-12-26T03:00:00.000Z");
});
test("only distinct occupied dispatch days; skip an empty Tuesday",()=>{
  const now=new Date("2026-12-27T15:00:00Z");
  const scheduled=[scheduledMl("monday","2026-12-28"),scheduledMl("wed","2026-12-30")];
  const result=dashboardDispatchSchedule(scheduled,now);
  assert.deepEqual(result.buckets.map(x=>x.key),["2026-12-28","2026-12-30"]);
  assert.equal(dashboardMetrics([],[],[scheduled[1]],now).dispatch.first?.key,"2026-12-30");
  assert.equal(dashboardMetrics([],[],[scheduled[1]],now).dispatch.second,null);
  assert.deepEqual(dashboardMetrics([],[],[scheduledMl("unavailable","2027-01-04")],now).dispatch,{first:null,second:null,nextTransitionAt:"2026-12-28T03:00:00.000Z"});
});
test("released Mercado Livre and Shopee are shown only as extras before their own dates",()=>{
  const now=new Date("2026-12-27T15:00:00Z");
  const mlReady=scheduledMl("ready","2026-12-30",false);
  const spReady=shopee("sp-ready",Date.parse("2026-12-30T23:59:59-03:00"));
  const buffered=scheduledMl("buffered","2026-12-30");
  const sameDay=scheduledMl("base","2026-12-28");
  const posted=shopee("posted",1798513199,{raw_data:{payload:{order:{order_status:"READY_TO_SHIP",package_list:[{logistics_status:"LOGISTICS_PICKUP_DONE"}]}}}});
  const futureSale=ml("future-sale",{data_venda:"2026-12-28T15:00:00Z"});
  const cancelled=ml("cancelled",{status_original:"cancelled"});
  const rows=[mlReady,spReady,buffered,sameDay,posted,futureSale,cancelled,spReady];
  const dispatch=dashboardMetrics(rows,[],rows,now).dispatch;
  assert.deepEqual(dispatch.first?.total,{count:1,gross:100});
  assert.deepEqual(dispatch.first?.released.total,{count:2,gross:150});
  assert.deepEqual(dispatch.second?.total,{count:3,gross:250});
  assert.deepEqual(dispatch.second?.released.total,{count:0,gross:0});
  const unknownGross=shopee("missing",Date.parse("2026-12-30T23:59:59-03:00"),{finance:{gross:null,net:null,forecast:false,grossBasis:"shopee"}});
  const missing=dashboardMetrics([],[],[sameDay,unknownGross],now).dispatch;
  assert.deepEqual(missing.first?.released.total,{count:1,gross:null});
});
test("past deadlines roll forward at 16h BRT while real future deadlines retain their own date",()=>{
  const before=new Date("2026-12-28T18:59:59Z");
  const after=new Date("2026-12-28T19:00:00Z");
  const rows=[scheduledMl("old","2026-12-25",false),scheduledMl("today","2026-12-28",false),shopee("tomorrow","1798599599"),scheduledMl("later","2026-12-30")];
  const a=dashboardDispatchSchedule(rows,before),b=dashboardDispatchSchedule(rows,after);
  assert.equal(a.nextTransitionAt,"2026-12-28T19:00:00.000Z");
  assert.deepEqual(a.buckets.map(x=>[x.key,x.scheduled.length,x.released.length]),[["2026-12-28",2,1],["2026-12-29",1,0]]);
  assert.deepEqual(b.buckets.map(x=>[x.key,x.scheduled.length,x.released.length]),[["2026-12-29",3,0],["2026-12-30",1,0]]);
});
test("the horizon limits scheduled dates, not later orders already released for anticipation",()=>{
  const now=new Date("2026-12-27T15:00:00Z");
  const first=scheduledMl("next","2026-12-28");
  const beyond=scheduledMl("early","2027-01-05",false);
  const frozen=scheduledMl("not-released","2027-01-05",true);
  const buckets=dashboardDispatchSchedule([first,beyond,frozen],now).buckets;
  assert.deepEqual(buckets.map(b=>[b.key,b.scheduled.map(s=>s.id),b.released.map(s=>s.id)]),[["2026-12-28",["next"],["early"]]]);
  assert.equal(dashboardDispatchSchedule([beyond,frozen],now).buckets.length,0);
});
