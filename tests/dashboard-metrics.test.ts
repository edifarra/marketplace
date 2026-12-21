import test from "node:test";
import assert from "node:assert/strict";
import { dashboardPeriods,dashboardMetrics,dashboardStock,comparePeriod,pendingLabelCount,type DashboardSale } from "../lib/dashboard-metrics";
import { captureShopeeOrderFinance } from "../lib/shopee-finance.mjs";
import { infrastructureStatus,parseInfrastructureSnapshot } from "../lib/dashboard-infrastructure";

const now=new Date("2026-12-20T15:00:00Z");
function sale(id:string,date:string,patch:Partial<DashboardSale>={}):DashboardSale{
 return {id,order_id:id,marketplace:"mercado_livre",status_original:"paid",valor_produtos:100,data_venda:date,created_at:date,raw_data:{marketplace_account_id:"a",financial_capture:{state:"complete",commercial_net:75,errors:[]}},...patch};
}
test("three civil BRT periods and month-end comparison clamp",()=>{
 const cal=dashboardPeriods(new Date("2027-03-31T02:59:59Z"));
 assert.equal(cal.day,30);
 assert.equal(cal.today.start.toISOString(),"2027-03-30T03:00:00.000Z");
 assert.equal(cal.periods[1].cutoff.toISOString(),"2027-03-01T03:00:00.000Z");
 assert.equal(dashboardPeriods(new Date("2027-01-01T02:59:59Z")).periods[2].month,"Dez");
});
test("daily quantities and gross are sales-date based, with closed months and same-day comparisons",()=>{
 const rows=[sale("1","2026-10-20T23:00:00Z"),sale("2","2026-10-25T15:00:00Z"),sale("3","2026-11-20T23:20:00Z"),sale("4","2026-11-21T03:00:00Z"),sale("5","2026-12-20T02:59:59Z"),sale("6","2026-12-20T03:00:00Z"),sale("7","2026-12-20T10:00:00Z",{status_original:"cancelled"}),sale("8","2026-12-20T12:00:00Z",{status_original:"refunded"})];
 const result=dashboardMetrics(rows,[{id:"a",marketplace:"mercado_livre",nickname:"ML-ED"}],[],now);
 assert.equal(result.day.count,1);assert.equal(result.day.gross,100);
 assert.equal(result.month.count,2);assert.equal(result.net,150);assert.equal(result.countTrend,100);
 assert.deepEqual(result.history.map(p=>[p.count,p.comparable.count]),[[2,1],[2,1],[2,2]]);
 assert.equal(result.stores.find(s=>s.name==="ML ED")?.count,2);assert.equal(result.previous.gross,200);
});
test("Shopee products exclude buyer freight and technical zeros",()=>{
 const order={order_sn:"SP",order_status:"READY_TO_SHIP",update_time:1797770000,pay_time:1797769900,total_amount:122.04,item_list:[{model_discounted_price:110,model_quantity_purchased:1}]};
 const sp=sale("SP","2026-12-20T10:00:00Z",{marketplace:"shopee",status_original:"READY_TO_SHIP",valor_produtos:122.04,raw_data:{marketplace_account_id:"b",payload:{order},shopee_finance:captureShopeeOrderFinance("b","SP",order)}});
 const result=dashboardMetrics([sp],[{id:"b",marketplace:"shopee",nickname:"SP-GI"}],[],now);
 assert.equal(result.day.gross,110);assert.equal(result.net,null);assert.equal(result.stores.find(s=>s.name==="SP GI")?.gross,110);
 const missing=dashboardMetrics([{...sp,raw_data:null}],[],[],now);
 assert.equal(missing.day.gross,null);assert.equal(missing.stores.find(s=>s.name==="Não identificada")?.count,1);
 assert.equal(comparePeriod(5,0),null);assert.equal(comparePeriod(0,0),0);
});
test("queue excludes printed labels even if not posted and de-duplicates pack shipments",()=>{
 const shipping=(substatus:string)=>({marketplace_account_id:"a",payload:{shipment:{status:"ready_to_ship",substatus}}});
 const date="2026-12-19T10:00:00Z";
 const rows=[sale("1",date,{shipment_id:"same",raw_data:shipping("ready_to_print")}),sale("2",date,{shipment_id:"same",raw_data:shipping("ready_to_print")}),sale("3",date,{shipment_id:"printed",raw_data:shipping("printed")}),sale("4",date,{shipment_id:"printed",raw_data:shipping("ready_to_print")}),sale("5",date,{raw_data:{...shipping("ready_to_print"),marketplace_label_printed_at:date}}),sale("6",date,{raw_data:shipping("invoice_pending")}),sale("7",date,{status_original:"cancelled",raw_data:shipping("ready_to_print")}),sale("8",date,{raw_data:{marketplace_account_id:"a",payload:{shipment:{status:"shipped"}}}})];
 assert.equal(pendingLabelCount(rows,now),2);
 assert.equal(pendingLabelCount(rows.slice(2,5),now),0);
});
test("stock sums available units, not listings or product count",()=>{
 assert.deepEqual(dashboardStock([{stock:10,status:"draft"},{stock:2,status:"ready"},{stock:0,status:"published"},{stock:null},{stock:-1}],["draft","ready","publishing"]),{active:2,units:12,zeroStock:1,eligible:2});
});
test("telemetry only shows measured and fresh values, including overflow",()=>{
 const measured={version:1,metrics:{"Supabase.DB":{used:92,limit:100,unit:"MB",scope:"projeto",observedAt:now.toISOString()},"VPS.CPU":{used:120,limit:100,unit:"ms",scope:"host",observedAt:now.toISOString()}}};
 const snapshot=parseInfrastructureSnapshot(measured);
 assert.ok(snapshot);assert.equal(infrastructureStatus(snapshot,"Supabase","DB",now).color,"red");
 assert.equal(infrastructureStatus(snapshot,"VPS","CPU",now).percent,120);
 assert.equal(infrastructureStatus(snapshot,"VPS","CPU",new Date(+now+4*60*60_000)).percent,null);
 assert.equal(infrastructureStatus(snapshot,"Vercel","FN",now).percent,null);
 assert.equal(parseInfrastructureSnapshot({version:1,metrics:{"Supabase.DB":{...measured.metrics["Supabase.DB"],limit:0}}}),null);
});
