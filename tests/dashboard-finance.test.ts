import assert from "node:assert/strict";
import test from "node:test";
import {dashboardSaleFinance,dashboardFinanceBySale} from "../lib/dashboard-finance";
import {dashboardMetrics,type DashboardSale} from "../lib/dashboard-metrics";
import type {LinkedPaymentFinance} from "../lib/sales-data";
const now=new Date("2026-12-20T23:00:00Z");
function ml(id:string):DashboardSale{return {id,order_id:id,marketplace:"mercado_livre",status_original:"delivered",valor_produtos:100,data_venda:"2026-12-19T10:00:00Z",created_at:"2026-12-19T10:00:00Z",shipment_id:id,raw_data:{marketplace_account_id:"a",payload:{order:{status:"paid",payments:[{id:"p"+id}]},shipment:{logistic:{type:"self_service"}}}}};}
function payment(id:string,patch:Partial<LinkedPaymentFinance>={}):LinkedPaymentFinance{return {sale_id:id,account_id:"a",order_id_official:id,payment_id:"p"+id,currency:"BRL",status:"approved",approved_at:"2026-12-19T10:00:00Z",effective_release_at:null,transaction_amount:110.99,transaction_amount_refunded:0,net_received_amount:91,shipping_amount:12,charges:[],...patch};}
test("dashboard uses exact linked payment commercial gross and net, not legacy captured amounts",()=>{
  const row=ml("1"),finance=dashboardSaleFinance(row,[payment("1")]);
  assert.deepEqual(finance,{gross:110.99,net:91,forecast:false,grossBasis:"payments"});
  const result=dashboardMetrics([{...row,finance}],[],[],now);
  assert.equal(result.month.gross,110.99);
  assert.equal(result.net,91);
  assert.equal(result.netMissing,0);
  assert.equal(result.history[2].gross,110.99);
});
test("mediation provides product gross without inventing released or settled net; rejected identity never becomes a confirmed net",()=>{
  const row=ml("1");
  const inMediation=dashboardSaleFinance(row,[payment("1",{status:"in_mediation"})]);
  assert.equal(inMediation.gross,110.99);assert.equal(inMediation.net,null);
  const mismatch=dashboardSaleFinance(row,[payment("1",{account_id:"other"})]);
  assert.equal(mismatch.net,null);assert.equal(mismatch.grossBasis,"order");
  const other=ml("2"),mapped=dashboardFinanceBySale([row,other],[payment("1",{status:"in_mediation"}),payment("2")]);
  const result=dashboardMetrics([{...row,finance:mapped.get("1")},{...other,finance:mapped.get("2")}],[],[],now);
  assert.equal(result.month.gross,221.98);
  assert.equal(result.net,null);assert.equal(result.netObserved,91);assert.equal(result.netMissing,1);
});
test("returned and cancelled Shopee orders are not merged with effective sales",()=>{
  const row=ml("1");
  const returned={...row,id:"return",order_id:"return",marketplace:"shopee",status_original:"TO_RETURN",finance:{gross:40,net:null,forecast:false,grossBasis:"shopee" as const}};
  const result=dashboardMetrics([{...row,finance:dashboardSaleFinance(row,[payment("1")])},returned],[],[],now);
  assert.equal(result.month.count,1);assert.equal(result.netMissing,0);
});
