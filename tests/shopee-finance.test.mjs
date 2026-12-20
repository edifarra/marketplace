import {test} from 'node:test';
import assert from 'node:assert/strict';
import {moneyCents,itemTotalCents,parseInvoiceValues,captureShopeeOrderFinance,shopeeFinanceProjection,shopeeSaleFinancialColumns,reconcileShopeeSettlement,attachShopeeSettlement,mayReuseShopeeEscrowDetail,planShopeeSaleWrite} from '../lib/shopee-finance.mjs';

const inv={original_price:100,seller_discount:10,voucher_from_seller:5,pix_discount_seller:2,shopee_discount:8,voucher_from_shopee:6,pix_discount_shopee:4,commision_fee:12,service_fee:3,buyer_paid_shipping_fee:10,buyer_transaction_fee:3,buyer_total_amount:72.5,invoice_expected_value:81};
const order={order_sn:'ORDER1',order_status:'READY_TO_SHIP',update_time:1797610000,pay_time:1797609900,total_amount:72.5,actual_shipping_fee_confirmed:true,item_list:[{model_discounted_price:80,model_quantity_purchased:1}]};
const release={id:'releaseId',account_id:'A',source:'shopee_escrow',external_id:'ORDER1:1797610100',occurred_at:'2026-12-18T12:00:00Z',collected_at:'2026-12-19T12:00:00Z',signed_amount:'50.00',original_payload:{order_sn:'ORDER1',escrow_release_time:'1797610100',payout_amount:'50.00'}};
const detail={id:'detailId',account_id:'A',source:'shopee_escrow_detail',external_id:'ORDER1',occurred_at:'2026-12-18T12:00:00+00:00',collected_at:'2026-12-19T12:00:00Z',amount:'50.00',original_payload:{order_sn:'ORDER1',order_income:{escrow_amount:'50.00',escrow_amount_after_adjustment:'50.00',net_commission_fee:'8.00',net_service_fee:'5.00',buyer_paid_shipping_fee:'10.00',original_price:'100.00'}}};
// Date matches the release's true unix timestamp.
release.occurred_at=new Date(Number(release.original_payload.escrow_release_time)*1000).toISOString();
detail.occurred_at=release.occurred_at.replace('Z','+00:00');
const capture=(o=order,prev=null)=>captureShopeeOrderFinance('A','ORDER1',o,prev);

test('monetary parser rejects booleans, missing, non-cent precision and unsafe numbers',()=>{
  for(const v of [null,undefined,true,false,'',{},'10.001',Number.MAX_SAFE_INTEGER,Infinity])assert.equal(moneyCents(v),null);
  assert.equal(moneyCents('0.00'),0);assert.equal(moneyCents('-12.30'),-1230);assert.equal(moneyCents('10.1200'),1012);
});
test('commercial base is item price times quantity; zero is real and buyer total is separate',()=>{
  assert.equal(itemTotalCents({...order,item_list:[{model_discounted_price:0,model_original_price:20,model_quantity_purchased:1},{model_discounted_price:12.34,model_quantity_purchased:2}]}),2468);
  assert.equal(itemTotalCents({...order,item_list:[{model_original_price:100,model_quantity_purchased:1}]}),null);
  const p=shopeeFinanceProjection(capture());assert.equal(p.products,80);assert.equal(p.buyerTotal,72.5);
});
test('boolean actual_shipping_fee_confirmed never converts into a monetary freight or net',()=>{
  for(const confirmed of [true,false]){
    const c=capture({...order,actual_shipping_fee_confirmed:confirmed,actual_shipping_fee:39.9});
    assert.equal(c.order.actualShippingCents,3990);assert.equal(shopeeFinanceProjection(c).buyerShipping,null);
    assert.equal(shopeeSaleFinancialColumns(c).valor_frete,0);assert.equal(shopeeSaleFinancialColumns(c).valor_liquido,null);
  }
});
test('official invoice example yields 81, not seller income or buyer total',()=>{
  const parsed=parseInvoiceValues(inv);assert.equal(parsed.status,'verified_formula');assert.equal(parsed.values.calculatedCents,8100);
  const p=shopeeFinanceProjection(capture({...order,invoice_values:[inv]}));
  assert.equal(p.products,100);assert.equal(p.buyerShipping,10);assert.equal(p.fees,15);assert.equal(p.sellerDiscounts,17);assert.equal(p.invoiceValue,81);assert.equal(p.buyerTotal,72.5);assert.equal(p.net,null);assert.equal(p.confirmed,false);
});
test('case-insensitive documented aliases are accepted, conflicting aliases rejected',()=>{
  assert.equal(parseInvoiceValues({...inv,commision_fee:undefined,commission_fee:12}).status,'incomplete');
  const {commision_fee,...rest}=inv;assert.equal(parseInvoiceValues({...rest,Commission_fee:12}).status,'verified_formula');
  assert.equal(parseInvoiceValues({...inv,commission_fee:20}).status,'incomplete');
});
test('missing, ambiguous or inconsistent invoice is never accepted',()=>{
  assert.equal(parseInvoiceValues(null).status,'missing');assert.equal(parseInvoiceValues([inv,inv]).status,'unsupported_shape');
  assert.equal(parseInvoiceValues({...inv,invoice_expected_value:80}).status,'formula_mismatch');
  assert.equal(parseInvoiceValues({...inv,pix_discount_seller:null}).status,'incomplete');
});
test('same-version incomplete observation preserves verified invoice; newer missing invoice is retained as prior evidence',()=>{
  const prev=capture({...order,invoice_values:inv});
  assert.equal(capture(order,prev).invoice.status,'verified_formula');
  const next=capture({...order,update_time:order.update_time+1},prev);
  assert.equal(next.invoice.status,'missing');assert.equal(next.olderVerifiedInvoice.status,'verified_formula');assert.equal(shopeeFinanceProjection(next).invoiceValue,null);
  assert.equal(capture({...order,update_time:order.update_time-1},prev),prev);
});
test('cross-account/order observations are rejected',()=>{
  assert.throws(()=>capture({...order,order_sn:'OTHER'}),/identity/);
  assert.throws(()=>capture(order,{...capture(),accountId:'B'}),/identity/);
  assert.throws(()=>reconcileShopeeSettlement('B','ORDER1',release,detail),/identity/);
  assert.throws(()=>reconcileShopeeSettlement('A','ORDER1',release,{...detail,external_id:'OTHER'}),/identity/);
});
test('release alone is observed but not a definitive detail-based net',()=>{
  const s=reconcileShopeeSettlement('A','ORDER1',release,null);assert.equal(s.state,'released_pending_detail');assert.equal(s.payoutCents,5000);assert.equal(s.netCents,null);
});
test('exact release and detail confirm net commission/service and net amount',()=>{
  const s=reconcileShopeeSettlement('A','ORDER1',release,detail);assert.equal(s.state,'confirmed');assert.equal(s.netCents,5000);
  const c=attachShopeeSettlement(capture({...order,invoice_values:inv}),s),p=shopeeFinanceProjection(c);
  assert.equal(p.net,50);assert.equal(p.fees,13);assert.equal(p.released,50);assert.equal(p.invoiceValue,81);assert.equal(p.feeBasis,'net_commission_service');
  assert.equal(shopeeFinanceProjection(capture({...order,update_time:order.update_time+1},c)).net,50);
});
test('adjustment explained explicitly reconciles final net without adding payout twice',()=>{
  const d={...detail,amount:'40.00',original_payload:{...detail.original_payload,order_income:{...detail.original_payload.order_income,escrow_amount_after_adjustment:'40.00',total_adjustment_amount:'-10.00'}}};
  const s=reconcileShopeeSettlement('A','ORDER1',release,d);assert.equal(s.state,'confirmed_adjusted');assert.equal(s.netCents,4000);assert.equal(s.payoutCents,5000);
  d.original_payload.order_income.total_adjustment_amount='-5.00';
  assert.equal(reconcileShopeeSettlement('A','ORDER1',release,d).state,'detail_conflict');
});
test('cache reuse requires complete verified same-order evidence and no newer wallet event',()=>{
  assert.equal(mayReuseShopeeEscrowDetail('A','ORDER1',release,detail),true);
  assert.equal(mayReuseShopeeEscrowDetail('A','ORDER1',release,detail,[{account_id:'A',occurred_at:'2026-12-20T00:00:00Z',original_payload:{order_sn:'ORDER1'}}]),false);
  assert.equal(mayReuseShopeeEscrowDetail('A','ORDER1',release,detail,[{account_id:'B',occurred_at:'2026-12-20T00:00:00Z',original_payload:{order_sn:'ORDER1'}}]),true);
  const d={...detail,original_payload:{...detail.original_payload,order_income:{...detail.original_payload.order_income,net_service_fee:null}}};
  assert.equal(mayReuseShopeeEscrowDetail('A','ORDER1',release,d),false);
});
test('an older or incomplete release cannot overwrite confirmed net',()=>{
  const confirmed=attachShopeeSettlement(capture(),reconcileShopeeSettlement('A','ORDER1',release,detail));
  assert.equal(attachShopeeSettlement(confirmed,reconcileShopeeSettlement('A','ORDER1',release,null)),confirmed);
  assert.throws(()=>attachShopeeSettlement(confirmed,{releaseTime:1}),/Older/);
});
test('known legacy fake calculation can be corrected, undocumented legacy values are archived and protected',()=>{
  const previous={valor_produtos:72.5,valor_liquido:73.5,valor_frete:1,valor_taxas:0,valor_descontos:0,raw_data:{payload:{order}}};
  const p=planShopeeSaleWrite(capture(),previous);assert.equal(p.protectedLegacy,false);assert.equal(p.columns.valor_frete,0);assert.equal(p.columns.valor_liquido,null);assert.equal(p.legacy.columns.valor_liquido,73.5);
  const protectedPlan=planShopeeSaleWrite(capture(),{...previous,valor_liquido:50});assert.equal(protectedPlan.protectedLegacy,true);assert.deepEqual(protectedPlan.columns,{});
  const c=attachShopeeSettlement(capture(),reconcileShopeeSettlement('A','ORDER1',release,detail));
  assert.equal(planShopeeSaleWrite(c,{...previous,valor_liquido:50}).columns.valor_liquido,50);
});

import {shouldFetchShopeePreview,makeShopeePreview,attachShopeePreview,reconcileShopeePreviewRelease} from '../lib/shopee-finance.mjs';
const previewAt='2026-12-18T12:00:00Z';
const livePreview=(net,commission,service)=>({order_sn:'ORDER1',order_income:{escrow_amount:net,escrow_amount_after_adjustment:net,net_commission_fee:commission,net_service_fee:service,buyer_user_name:'not financial evidence'}});
test('live SP-GI ready-to-ship sample confirms preview, not released net',()=>{
  const c=attachShopeePreview(capture({...order,total_amount:29}),makeShopeePreview(capture({...order,total_amount:29}),livePreview(18.7,5.39,4.91),previewAt));
  const p=shopeeFinanceProjection(c);assert.equal(p.expectedNet,18.7);assert.equal(p.fees,10.30);assert.equal(p.net,null);assert.equal(p.confirmed,false);assert.equal(p.invoiceValue,null);assert.equal(p.feeBasis,'preview_net_commission_service');
  assert.equal(shopeeSaleFinancialColumns(c).valor_liquido,null);assert.equal(shopeeSaleFinancialColumns(c).data_liberacao,undefined);
  assert.equal(c.preview.financialFields.buyer_user_name,undefined);
});
test('live SP-ED ready-to-ship sample uses official 74.60 and not buyer minus two fees',()=>{
  const initial=capture({...order,total_amount:122.04});
  const c=attachShopeePreview(initial,makeShopeePreview(initial,livePreview(74.6,13.86,21.54),previewAt));
  const p=shopeeFinanceProjection(c);assert.equal(p.expectedNet,74.60);assert.equal(p.fees,35.40);assert.notEqual(p.expectedNet,122.04-35.4);
});
test('paid order preview persists across routine status events without API reads',()=>{
  const initial=capture();assert.equal(shouldFetchShopeePreview(initial),true);
  const verified=attachShopeePreview(initial,makeShopeePreview(initial,livePreview(18.7,5.39,4.91),previewAt));
  for(const status of ['PROCESSED','SHIPPED','TO_CONFIRM_RECEIVE','COMPLETED']){
    const next=capture({...order,order_status:status,update_time:order.update_time+5},verified);
    assert.equal(shouldFetchShopeePreview(next),false);assert.equal(shopeeFinanceProjection(next).expectedNet,18.7);
  }
  const changed=capture({...order,total_amount:90,update_time:order.update_time+6},verified);
  assert.equal(shouldFetchShopeePreview(changed),true);assert.equal(shopeeFinanceProjection(changed).expectedNet,null);
});
test('unpaid and canceled orders are excluded; previous paid forecast not represented as revenue',()=>{
  const paid=capture();const verified=attachShopeePreview(paid,makeShopeePreview(paid,livePreview(18.7,5.39,4.91),previewAt));
  const unpaid=capture({...order,pay_time:null,order_status:'UNPAID'});
  const cancelled=capture({...order,order_status:'CANCELLED',update_time:order.update_time+1},verified);
  assert.equal(shouldFetchShopeePreview(unpaid),false);assert.equal(shouldFetchShopeePreview(cancelled),false);
  assert.equal(shopeeFinanceProjection(cancelled).expectedNet,null);assert.throws(()=>makeShopeePreview(unpaid,livePreview(0,0,0),previewAt),/Ineligible/);
});
test('financial endpoint failure is stored as unavailable and retries only on later eligible event',()=>{
  const c=capture();const unavailable=attachShopeePreview(c,makeShopeePreview(c,null,previewAt));
  assert.equal(shouldFetchShopeePreview(unavailable,Date.parse(previewAt)+3599999),false);
  assert.equal(shouldFetchShopeePreview(unavailable,Date.parse(previewAt)+3600000),true);
  assert.equal(shopeeFinanceProjection(unavailable).expectedNet,null);
});
test('reject another order, incomplete fees and stale preview writes',()=>{
  const c=capture();
  assert.throws(()=>makeShopeePreview(c,{order_sn:'OTHER',order_income:{escrow_amount:1}},previewAt),/identity/);
  const p=makeShopeePreview(c,livePreview(18.7,5.39,null),previewAt);
  assert.equal(p.state,'incomplete');assert.equal(shopeeFinanceProjection(attachShopeePreview(c,p)).expectedNet,null);
  const next=capture({...order,total_amount:90,update_time:order.update_time+1},c);
  assert.equal(attachShopeePreview(next,makeShopeePreview(c,livePreview(18.7,5.39,4.91),previewAt)),next);
});
test('exact release+wallet credit confirms preview amount without a second detail; fees stay forecast',()=>{
  const c=capture();const before=new Date(Date.parse(release.occurred_at)-1000).toISOString();
  const verified=attachShopeePreview(c,makeShopeePreview(c,livePreview(50,8,5),before));
  const wallet={id:'W',account_id:'A',source:'shopee_wallet',occurred_at:release.occurred_at,signed_amount:'50',original_payload:{order_sn:'ORDER1',transaction_type:'ESCROW_VERIFIED_ADD',money_flow:'MONEY_IN',amount:'50'}};
  const coverage={start:new Date(Date.parse(release.occurred_at)-60000).toISOString(),end:new Date(Date.parse(release.occurred_at)+60000).toISOString()};
  const result=reconcileShopeePreviewRelease(verified,release,[wallet],coverage);
  assert.equal(result.state,'confirmed_by_release');assert.equal(result.netCents,5000);
  const final=attachShopeeSettlement(verified,result),p=shopeeFinanceProjection(final);
  assert.equal(p.net,50);assert.equal(p.confirmed,true);assert.equal(p.expectedNet,null);assert.equal(p.feeBasis,'preview_net_commission_service');assert.equal(shouldFetchShopeePreview(final),false);
  assert.equal(reconcileShopeePreviewRelease(verified,release,[],coverage),null);
  assert.equal(reconcileShopeePreviewRelease(verified,release,[wallet,{...wallet,id:'W2'}],coverage),null);
  assert.equal(reconcileShopeePreviewRelease(verified,release,[{...wallet,account_id:'B'}],coverage),null);
  assert.equal(reconcileShopeePreviewRelease(verified,release,[{...wallet,signed_amount:'49'}],coverage),null);
  assert.equal(reconcileShopeePreviewRelease(verified,release,[wallet],{...coverage,start:coverage.end}),null);
  assert.equal(reconcileShopeePreviewRelease(verified,{...release,signed_amount:'49',original_payload:{...release.original_payload,payout_amount:'49'}},[wallet],coverage),null);
  const detailed=attachShopeeSettlement(final,reconcileShopeeSettlement('A','ORDER1',release,detail));
  assert.equal(shopeeFinanceProjection(detailed).feeBasis,'net_commission_service');
  assert.equal(attachShopeeSettlement(detailed,result),detailed);
});

test('optional payment timestamp omitted on a subsequent paid event does not erase the known forecast',()=>{
  const c=capture();
  const observed=attachShopeePreview(c,makeShopeePreview(c,livePreview(18.7,5.39,4.91),previewAt));
  const next=capture({...order,pay_time:undefined,order_status:'SHIPPED',update_time:order.update_time+1},observed);
  assert.equal(next.order.paidAt,order.pay_time);
  assert.equal(shopeeFinanceProjection(next).expectedNet,18.7);
  assert.equal(shouldFetchShopeePreview(next),false);
  const cancelled=capture({...order,pay_time:undefined,order_status:'CANCELLED',update_time:order.update_time+2},observed);
  assert.equal(cancelled.order.paidAt,null);
  assert.equal(shopeeFinanceProjection(cancelled).expectedNet,null);
});

test('real SP-ED paid order matches the Shopee portal exactly; buyer freight is offset by logistics',()=>{
  const c=capture({...order,total_amount:122.04,item_list:[{model_discounted_price:110,model_quantity_purchased:1}]});
  const response={order_sn:'ORDER1',order_income:{order_original_price:110,order_discounted_price:110,order_seller_discount:0,order_selling_price:110,
    original_price:110,actual_shipping_fee:12.04,estimated_shipping_fee:12.04,buyer_paid_shipping_fee:12.04,buyer_total_amount:122.04,
    final_shipping_fee:-12.04,shopee_shipping_rebate:0,net_commission_fee:13.86,net_service_fee:21.54,escrow_amount:74.6,escrow_amount_after_adjustment:74.6,
    seller_return_refund:0,total_adjustment_amount:0,campaign_fee:0,order_ams_commission_fee:0},
    buyer_payment_info:{shipping_fee:12.04,buyer_total_amount:122.04,buyer_username:'must not persist'}};
  const captured=attachShopeePreview(c,makeShopeePreview(c,response,previewAt)),p=shopeeFinanceProjection(captured);
  assert.equal(p.products,110);assert.equal(p.buyerTotal,122.04);assert.equal(p.buyerShipping,12.04);assert.equal(p.signedLogistics,-12.04);
  assert.equal(p.netShipping,0);assert.equal(p.sellerDiscounts,0);assert.equal(p.fees,35.4);assert.equal(p.expectedNet,74.6);assert.equal(p.componentDifference,0);
  assert.equal(p.net,null);assert.equal(shopeeSaleFinancialColumns(captured).valor_frete,0);
  assert.equal(captured.preview.buyerPaymentFields.shipping_fee,1204);assert.equal(captured.preview.buyerPaymentFields.buyer_username,undefined);
});

test('buyer freight alone cannot become seller revenue; settlement can confirm negative seller freight',()=>{
  const c=capture(),p=attachShopeePreview(c,makeShopeePreview(c,{...livePreview(50,8,5),order_income:{...livePreview(50,8,5).order_income,buyer_paid_shipping_fee:12.04}},previewAt));
  assert.equal(shopeeFinanceProjection(p).buyerShipping,12.04);assert.equal(shopeeFinanceProjection(p).netShipping,null);
  const d={...detail,original_payload:{...detail.original_payload,order_income:{...detail.original_payload.order_income,buyer_paid_shipping_fee:0,final_shipping_fee:-13.25,actual_shipping_fee:13.25,shopee_shipping_rebate:0}}};
  const settled=attachShopeeSettlement(p,reconcileShopeeSettlement('A','ORDER1',release,d));
  assert.equal(shopeeFinanceProjection(settled).netShipping,-13.25);assert.equal(shopeeSaleFinancialColumns(settled).valor_frete,-13.25);
  assert.equal(shopeeFinanceProjection(settled).net,50);
});

test('historical SP-ED/GI monetary-only snapshots (44 orders) preserve net freight and rebates',()=>{
  const samples=[[0,0,15.69,15.69],[15.69,-15.69,15.69,0],[0,0,26.3,26.3],[10.83,-10.83,10.83,0],[0,0,9.62,9.62],[0,-13.25,13.25,0],[0,0,12.04,12.04],[0,0,8.39,8.39],[0,0,10.6,10.6],[0,0,21.44,21.44],[2.65,-2.65,22.65,20],[7.7,-7.7,7.7,0],[0,0,9.62,9.62],[0,0,9.62,9.62],[0,0,10.83,10.83],[0,0,7.18,7.18],[0,0,12.04,12.04],[0,0,10.83,10.83],[0,0,10.83,10.83],[0,0,9.62,9.62],[0,0,0,0],[0,0,9.62,9.62],[0,0,10.83,10.83],[0,0,0,0],[0,0,7.18,7.18],[13.25,-13.25,13.25,0],[0,0,10.83,10.83],[0,-13.25,13.25,0],[0,0,7.18,7.18],[0,0,7.18,7.18],[9.06,-9.06,18.11,9.05],[0,0,10.83,10.83],[0,0,9.62,9.62],[8.39,-8.39,8.39,0],[0,0,14.48,14.48],[0,0,0,0],[0,0,0,0],[0,0,10.83,10.83],[0,0,14.48,14.48],[9.62,-9.62,9.62,0],[5.74,-5.74,5.74,0],[0,0,9.63,9.63],[0.06,-0.06,20.06,20],[0,0,8.39,8.39]];
  let zero=0,negative=0;
  for(const [buyer,final,actual,rebate] of samples){
    assert.equal(moneyCents(final),moneyCents(rebate)-moneyCents(actual));
    const c=capture(),response={...livePreview(50,8,5),order_income:{...livePreview(50,8,5).order_income,buyer_paid_shipping_fee:buyer,final_shipping_fee:final,actual_shipping_fee:actual,shopee_shipping_rebate:rebate}};
    const p=shopeeFinanceProjection(attachShopeePreview(c,makeShopeePreview(c,response,previewAt)));
    assert.equal(moneyCents(p.netShipping),moneyCents(buyer)+moneyCents(final));
    if(p.netShipping===0)zero++;if(p.netShipping<0)negative++;
  }
  assert.equal(samples.length,44);assert.equal(zero,42);assert.equal(negative,2);
});

test('returns are not price discounts, and unmatched components do not overwrite official escrow',()=>{
  const c=capture(),r={...livePreview(30,8,5),order_income:{...livePreview(30,8,5).order_income,order_original_price:100,order_discounted_price:0,order_seller_discount:100,seller_return_refund:-100,total_adjustment_amount:0,buyer_paid_shipping_fee:0,final_shipping_fee:-13.25}};
  const p=shopeeFinanceProjection(attachShopeePreview(c,makeShopeePreview(c,r,previewAt)));
  assert.equal(p.products,80);assert.equal(p.sellerDiscounts,null);assert.equal(p.expectedNet,30);
});
