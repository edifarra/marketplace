import {test} from 'node:test';
import assert from 'node:assert/strict';
import {historicalPaymentExpected,needsHistoricalOrderDetail,validateHistoricalOrderDetails,historicPaymentEvidence} from '../scripts/shopee-historical-payments.mjs';
import {captureShopeeOrderFinance,shouldFetchShopeePreview,makeShopeePreview,attachShopeePreview,shopeeFinanceProjection} from '../lib/shopee-finance.mjs';
const sn='ORDER1',account='SP-ED';
const legacy={order_sn:sn,order_status:'READY_TO_SHIP',update_time:1797723674,total_amount:122.04,item_list:[{model_discounted_price:110,model_quantity_purchased:1}]};
const sale=(order,capture)=>({order_id:sn,raw_data:{payload:{order},shopee_finance:capture}});
test('request authoritative pay_time with invoice rollout disabled, not for cancelled without positive release',()=>{
  assert.equal(needsHistoricalOrderDetail(sale(legacy),false,false),true);
  assert.equal(needsHistoricalOrderDetail(sale({...legacy,order_status:'CANCELLED'}),false,false),false);
  assert.equal(needsHistoricalOrderDetail(sale({...legacy,order_status:'CANCELLED'}),true,false),true);
  assert.equal(needsHistoricalOrderDetail(sale({...legacy,order_status:'TO_RETURN'}),false,false),true);
  assert.equal(historicalPaymentExpected('UNPAID',false),false);
  assert.equal(historicalPaymentExpected('COMPLETED',false),true);
});
test('recover the real paid time and exact official preview; reuse on future runs',()=>{
  const first=captureShopeeOrderFinance(account,sn,legacy);
  assert.equal(shouldFetchShopeePreview(first),false);
  const observed={...legacy,pay_time:1797723681,update_time:1797723681};
  const validated=validateHistoricalOrderDetails([sn],{order_list:[observed]});
  assert.equal(validated.missing.length,0);
  const next=captureShopeeOrderFinance(account,sn,validated.orders.get(sn),first);
  assert.equal(next.order.paidAt,1797723681);
  assert.equal(shouldFetchShopeePreview(next),true);
  const preview=makeShopeePreview(next,{order_sn:sn,order_income:{escrow_amount:74.6,net_commission_fee:13.86,net_service_fee:21.54,buyer_paid_shipping_fee:12.04,final_shipping_fee:-12.04}},'2026-12-20T01:00:00Z');
  const captured=attachShopeePreview(next,preview);
  assert.equal(shopeeFinanceProjection(captured).expectedNet,74.6);
  assert.equal(needsHistoricalOrderDetail(sale(legacy,captured),false,false),false);
  assert.equal(shouldFetchShopeePreview(captured),false);
  assert.equal(historicPaymentEvidence(captured,observed,{evidenceId:'e',observedAt:'2026-12-20T01:00:00Z'}).payTime,1797723681);
});
test('reject duplicate/unrequested identities and missing observation versions; count omitted orders',()=>{
  assert.throws(()=>validateHistoricalOrderDetails([sn],{order_list:[{...legacy,order_sn:'OTHER'}]}),/identity/);
  assert.throws(()=>validateHistoricalOrderDetails([sn],{order_list:[legacy,legacy]}),/identity/);
  assert.throws(()=>validateHistoricalOrderDetails([sn],{order_list:[{order_sn:sn}]}),/version/);
  assert.deepEqual(validateHistoricalOrderDetails([sn],{order_list:[]}).missing,[sn]);
  assert.throws(()=>validateHistoricalOrderDetails(Array.from({length:51},(_,i)=>String(i)),{order_list:[]}),/batch/);
});
test('payment evidence must be from the authoritative matching time, never status or release',()=>{
  const captured=captureShopeeOrderFinance(account,sn,{...legacy,pay_time:1797723681});
  for(const value of [undefined,null,0,1797723682]){
    assert.equal(historicPaymentEvidence(captured,{...legacy,pay_time:value},{evidenceId:'e'}),null);
  }
  assert.equal(historicPaymentEvidence(captured,{...legacy,pay_time:1797723681},{}),null);
});
