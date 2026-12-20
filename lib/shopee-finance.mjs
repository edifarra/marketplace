// Shopee financial observations: buyer, tax, seller income and wallet are distinct.
// All monetary arithmetic uses integer BRL cents. Missing values are never zero.
export const SHOPEE_FINANCE_VERSION = 1;
const record = value => value && typeof value === "object" && !Array.isArray(value) ? value : null;

export function moneyCents(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const m = /^(-?)(\d+)(?:\.(\d{1,2})0*)?$/.exec(String(value).trim());
  if (!m) return null;
  const result = (Number(m[2]) * 100 + Number((m[3] || "").padEnd(2,"0"))) * (m[1] ? -1 : 1);
  return Number.isSafeInteger(result) ? result : null;
}
const nonnegative = value => { const n=moneyCents(value); return n!==null && n>=0 ? n : null; };
const safeSum = list => {
  if (!list.length || list.some(n=>!Number.isSafeInteger(n))) return null;
  const sum=list.reduce((a,b)=>a+b,0);
  return Number.isSafeInteger(sum)?sum:null;
};
const reais = cents => cents === null || !Number.isSafeInteger(cents) ? null : cents / 100;

function readAliased(obj, ...names) {
  const values = Object.entries(obj).filter(([k])=>names.includes(k.toLowerCase())).map(([,v])=>nonnegative(v));
  return values.length && values.every(v=>v!==null&&v===values[0]) ? values[0] : null;
}
export function itemTotalCents(order) {
  const items=order?.item_list ?? order?.items;
  if (!Array.isArray(items)||!items.length) return null;
  // Never substitute original price for an explicitly zero discounted price.
  return safeSum(items.map(i=>{
    const price=nonnegative(i.model_discounted_price ?? i.discounted_price);
    const quantity=Number(i.model_quantity_purchased ?? i.quantity_purchased ?? i.quantity);
    return price===null||!Number.isSafeInteger(quantity)||quantity<=0||!Number.isSafeInteger(price*quantity)
      ? null : price*quantity;
  }));
}
export function parseInvoiceValues(value) {
  // The announcement shows an object/array. Multiple objects require documented allocation.
  const obj=record(Array.isArray(value)&&value.length===1?value[0]:value);
  if(!obj)return {status:value==null?"missing":"unsupported_shape",values:null};
  const read=(...names)=>readAliased(obj,...names);
  const fields={
    originalPriceCents:read("original_price"),
    sellerDiscountCents:read("seller_discount"),
    sellerVoucherCents:read("voucher_from_seller"),
    sellerPixCents:read("pix_discount_seller"),
    shopeeDiscountCents:read("shopee_discount"),
    shopeeVoucherCents:read("voucher_from_shopee"),
    shopeePixCents:read("pix_discount_shopee"),
    buyerShippingCents:read("buyer_paid_shipping_fee"),
    buyerTransactionFeeCents:read("buyer_transaction_fee"),
    buyerServiceFeeCents:read("buyer_service_fee"),
    insuranceCents:read("insurance_premium"),
    bulkyHandlingCents:read("bulky_handling_fee"),
    coinsCents:read("coins"),
    paymentPromotionCents:read("payment_promotion"),
    buyerTotalCents:read("buyer_total_amount"),
    commissionCents:read("commission_fee","commision_fee"),
    serviceFeeCents:read("service_fee"),
    combinedFeeCents:read("commission_service_fee","comission_service_fee"),
    installationCents:read("installation_price"),
    invoiceExpectedCents:read("invoice_expected_value"),
  };
  const sellerDiscountTotalCents=safeSum([fields.sellerDiscountCents,fields.sellerVoucherCents,fields.sellerPixCents]);
  const platformDiscountTotalCents=safeSum([fields.shopeeDiscountCents,fields.shopeeVoucherCents,fields.shopeePixCents]);
  const individualFees=safeSum([fields.commissionCents,fields.serviceFeeCents]);
  const feesConflict=individualFees!==null&&fields.combinedFeeCents!==null&&individualFees!==fields.combinedFeeCents;
  const nominalFeesCents=feesConflict?null:individualFees??fields.combinedFeeCents;
  const inputs=[fields.originalPriceCents,sellerDiscountTotalCents,platformDiscountTotalCents,nominalFeesCents,fields.buyerShippingCents,fields.buyerTransactionFeeCents];
  const calculatedCents=inputs.every(Number.isSafeInteger)
    ? safeSum([fields.originalPriceCents,-sellerDiscountTotalCents,-Math.min(platformDiscountTotalCents,nominalFeesCents),fields.buyerShippingCents,fields.buyerTransactionFeeCents]) : null;
  const status=calculatedCents===null||fields.invoiceExpectedCents===null?"incomplete":
    calculatedCents===fields.invoiceExpectedCents&&calculatedCents>=0?"verified_formula":"formula_mismatch";
  return {status,values:{...fields,sellerDiscountTotalCents,platformDiscountTotalCents,nominalFeesCents,calculatedCents}};
}
function seconds(v) {
  if(typeof v!=="number"&&typeof v!=="string") return null;
  const n=Number(v);
  return Number.isSafeInteger(n)&&n>0&&n<10000000000?n:null;
}
const paidStatuses = new Set(["READY_TO_SHIP","PROCESSED","SHIPPED","TO_CONFIRM_RECEIVE","COMPLETED"]);
export function captureShopeeOrderFinance(accountId, orderSn, order, previous=null) {
  if(!accountId||!orderSn||String(order?.order_sn??order?.ordersn??"")!==String(orderSn))throw Error("Shopee order/account identity mismatch");
  const old=record(previous);
  if(old&&(old.version!==SHOPEE_FINANCE_VERSION||old.accountId!==accountId||old.orderSn!==orderSn))
    throw Error("Shopee finance identity/version mismatch");
  const orderUpdateTime=seconds(order.update_time);
  if(old?.order?.updateTime&&(!orderUpdateTime||old.order.updateTime>orderUpdateTime)) return old;
  const status=String(order.order_status??order.status??"");
  // A partial paid-order event may omit optional fields. Preserve an observed
  // payment time, but never infer payment for an unpaid/cancelled status.
  const paidAt=seconds(order.pay_time)??(paidStatuses.has(status.toUpperCase())&&order.pay_time===undefined?old?.order?.paidAt??null:null);
  const sameUpdate=orderUpdateTime!==null&&orderUpdateTime===old?.order?.updateTime;
  const itemCents=itemTotalCents(order)??(sameUpdate&&order.item_list===undefined&&order.items===undefined?old?.order?.itemCents??null:null);
  const buyerTotalCents=nonnegative(order.total_amount)??(sameUpdate&&order.total_amount===undefined?old?.order?.buyerTotalCents??null:null);
  const nextInvoice=parseInvoiceValues(order.invoice_values);
  const sameVersion=!!old?.order&&orderUpdateTime!==null&&old.order.updateTime===orderUpdateTime&&old.order.itemCents===itemCents&&old.order.buyerTotalCents===buyerTotalCents;
  const preserve=sameVersion&&old.invoice?.status==="verified_formula"&&nextInvoice.status!=="verified_formula";
  const invoice=preserve?old.invoice:{...nextInvoice, updateTime:orderUpdateTime};
  const olderVerifiedInvoice=old?.invoice?.status==="verified_formula"&&!preserve&&nextInvoice.status!=="verified_formula"?old.invoice:old?.olderVerifiedInvoice??null;
  return {version:SHOPEE_FINANCE_VERSION,accountId,orderSn,
    order:{updateTime:orderUpdateTime,status,itemCents,buyerTotalCents,paidAt,actualShippingCents:nonnegative(order.actual_shipping_fee),
      actualShippingConfirmed:typeof order.actual_shipping_fee_confirmed==="boolean"?order.actual_shipping_fee_confirmed:null},
    invoice,olderVerifiedInvoice,preview:old?.preview??null,settlement:old?.settlement??null};
}

// A paid order can expose order_income before shipment. The observation is a
// forecast, not a release. Re-query only when the commercial basis changes,
// or on a later eligible event after a failed/incomplete attempt cools down.
function previewBasis(capture) {
  const o=capture?.order;
  if(!o?.paidAt||!paidStatuses.has(o.status.toUpperCase()))return null;
  return JSON.stringify([o.paidAt,o.itemCents,o.buyerTotalCents]);
}
function currentPreview(capture) {
  const p=capture?.preview, basis=previewBasis(capture);
  return basis!==null&&p?.accountId===capture.accountId&&p.orderSn===capture.orderSn&&p.basis===basis&&p.state==="observed"
    &&Number.isSafeInteger(p.netCents)&&Number.isSafeInteger(p.netFeesCents)?p:null;
}
export function shouldFetchShopeePreview(capture,now=Date.now()) {
  const basis=previewBasis(capture);
  if(!basis||["confirmed","confirmed_adjusted","confirmed_by_release"].includes(capture?.settlement?.state)||currentPreview(capture))return false;
  const p=capture.preview;
  if(p?.basis===basis&&p?.accountId===capture.accountId&&p?.orderSn===capture.orderSn&&Number.isFinite(Date.parse(p.attemptedAt))
    &&now-Date.parse(p.attemptedAt)<3600000)return false;
  return true;
}
// Explicit numeric fields observed in the Brazilian financial response.
// Store independent categories; never add alternate or overlapping fields.
const incomeFieldNames=[
  "actual_installation_fee","actual_shipping_fee","ads_escrow_top_up_fee_or_technical_support_fee","buyer_paid_shipping_fee","buyer_total_amount","buyer_transaction_fee","campaign_fee","commission_fee","credit_card_transaction_fee","cross_border_tax","delivery_seller_protection_fee_premium_amount","drc_adjustable_refund","escrow_amount","escrow_amount_after_adjustment","escrow_import_tax","escrow_tax","estimated_shipping_fee","fbs_fee","final_escrow_product_gst","final_escrow_shipping_gst","final_product_vat_tax","final_return_to_seller_shipping_fee","final_shipping_fee","final_shipping_vat_tax","fsf_seller_protection_fee_claim_amount","installation_fee_paid_by_buyer","lff_seller_protection_fee_amount","net_commission_fee","net_service_fee","order_ams_commission_fee","order_discounted_price","order_original_price","order_seller_discount","order_selling_price","original_price","original_shopee_discount","overseas_return_service_fee","pix_discount","prorated_pix_discount_offset_return_items","prorated_seller_voucher_offset_return_items","prorated_shopee_voucher_offset_return_items","remaining_voucher","return_handling_fee","return_to_seller_shipping_fee_sst","reverse_shipping_fee","reverse_shipping_fee_sst","rsf_seller_protection_fee_claim_amount","sales_tax_on_lvg","seller_discount","seller_lost_compensation","seller_order_processing_fee","seller_return_refund","seller_shipping_discount","seller_transaction_fee","service_fee","shipping_fee_discount_from_3pl","shipping_fee_sst","shipping_seller_protection_fee_amount","shopee_discount","shopee_shipping_rebate","sspl_fee","total_adjustment_amount","voucher_from_external_party","voucher_from_seller","voucher_from_shopee","withholding_cit_tax","withholding_pit_tax","withholding_tax","withholding_vat_tax","pix_discount_seller","pix_discount_shopee","affiliate_commission","ams_commission_fee"
];
const buyerPaymentFieldNames=[
  "ads_voucher_discount","bulky_handling_fee","buyer_instant_fee","buyer_paid_installation_fee","buyer_service_fee","buyer_tax_amount","buyer_total_amount","discount_pix","footwear_tax","icms_tax_amount","import_duty_and_excise_tax","import_tax_amount","initial_buyer_txn_fee","iof_tax_amount","lvg_sales_tax_adjustment","seller_borne_discount_pix","seller_voucher","shipping_fee","shipping_fee_sst_amount","shopee_borne_discount_pix","shopee_voucher","total_tax_and_fees_amount","trade_in_discount"
];
function monetaryFields(obj,names) {
  return record(obj)?Object.fromEntries(names.filter(k=>moneyCents(obj[k])!==null).map(k=>[k,moneyCents(obj[k])])):null;
}
function escrowComponents(response) {
  const income=record(response?.order_income);
  return {financialFields:monetaryFields(income,incomeFieldNames),buyerPaymentFields:monetaryFields(response?.buyer_payment_info,buyerPaymentFieldNames),
    buyerShippingCents:nonnegative(income?.buyer_paid_shipping_fee),finalShippingCents:moneyCents(income?.final_shipping_fee)};
}
export function makeShopeePreview(capture,response,attemptedAt=new Date().toISOString()) {
  const basis=previewBasis(capture);
  if(!basis||!Number.isFinite(Date.parse(attemptedAt)))throw Error("Ineligible Shopee preview");
  const base={accountId:capture.accountId,orderSn:capture.orderSn,basis,attemptedAt,state:"unavailable",netCents:null,netFeesCents:null,buyerShippingCents:null,finalShippingCents:null,financialFields:null,buyerPaymentFields:null};
  if(!response)return base;
  if(String(response.order_sn??"")!==capture.orderSn)throw Error("Shopee preview identity mismatch");
  const income=record(response.order_income);
  if(!income)return base;
  const netCents=moneyCents(income.escrow_amount_after_adjustment??income.escrow_amount);
  const netFeesCents=safeSum([nonnegative(income.net_commission_fee),nonnegative(income.net_service_fee)]);
  // Preserve exact signed financial components, without customer data.
  return {...base,state:netCents===null||netFeesCents===null?"incomplete":"observed",netCents,netFeesCents,
    ...escrowComponents(response)};
}
export function attachShopeePreview(capture,preview) {
  if(!preview)return capture;
  if(preview.accountId!==capture.accountId||preview.orderSn!==capture.orderSn)throw Error("Shopee preview identity mismatch");
  if(preview.basis!==previewBasis(capture)||!Number.isFinite(Date.parse(preview.attemptedAt)))return capture;
  const old=capture.preview;
  if(old&&Date.parse(old.attemptedAt)>Date.parse(preview.attemptedAt))return capture;
  if(currentPreview(capture)&&preview.state!=="observed")return capture;
  return {...capture,preview};
}
// The preview never becomes a statement movement. Only a fresh detail
// observed at/after release can finalize it; history is re-used on later
// refreshes if the account, order, release and wallet evidence still match.
// Real release and final order_income are compared, not added together.
// If the amount changed, require explicit adjustment arithmetic. Never infer final cash from buyer payment/NF-e.
export function reconcileShopeeSettlement(accountId,orderSn,release,detail) {
  if(!release||release.account_id!==accountId||release.source!=="shopee_escrow"||
    String(release.original_payload?.order_sn??"")!==orderSn||!release.id)
    throw Error("Invalid release identity");
  const releaseTime=seconds(release.original_payload.escrow_release_time);
  const payoutCents=moneyCents(release.original_payload.payout_amount);
  if(!releaseTime||Date.parse(release.occurred_at)!==releaseTime*1000||release.external_id!==orderSn+":"+releaseTime||payoutCents===null||payoutCents!==moneyCents(release.signed_amount))throw Error("Invalid release amount/time");
  const result={state:"released_pending_detail",releaseEntryId:String(release.id),releaseTime,payoutCents,detailEntryId:null,netCents:null,
    originalPriceCents:null,buyerShippingCents:null,netFeesCents:null,adjustmentCents:null,finalShippingCents:null};
  if(!detail)return result;
  if(detail.account_id!==accountId||detail.source!=="shopee_escrow_detail"||detail.external_id!==orderSn||
    String(detail.original_payload?.order_sn??"")!==orderSn||!detail.id||Date.parse(detail.occurred_at)!==Date.parse(release.occurred_at))
    throw Error("Invalid escrow detail identity");
  const income=record(detail.original_payload.order_income);
  if(!income)return {...result,state:"detail_conflict"};
  const before=moneyCents(income.escrow_amount),final=moneyCents(income.escrow_amount_after_adjustment??income.escrow_amount);
  const adjustment=moneyCents(income.total_adjustment_amount);
  const consistent=final!==null&&moneyCents(detail.amount)===final&&
    (payoutCents===final||(before===payoutCents&&adjustment!==null&&before+adjustment===final));
  return {...result,state:consistent?(payoutCents===final?"confirmed":"confirmed_adjusted"):"detail_conflict",
    detailEntryId:String(detail.id),detailObservedAt:detail.reobservedAt??detail.collected_at??null,detailResponseId:detail.reobservedResponseId??detail.response_id??null,netCents:consistent?final:null,
    originalPriceCents:nonnegative(income.original_price),
    ...escrowComponents(detail.original_payload),
    netFeesCents:safeSum([nonnegative(income.net_commission_fee),nonnegative(income.net_service_fee)]),
    adjustmentCents:adjustment};
}
// When net at payment equals the later official release AND the exact wallet
// credit, no second detail request is needed for the *amount*. Fee components
// remain the latest preview, not newly confirmed fees. Incomplete coverage,
// refunds, multiple credits or any conflicting cash movement force a fresh detail.
export function reconcileShopeePreviewRelease(capture,release,walletMovements,coverage) {
  if(!capture||!coverage||!Array.isArray(walletMovements))return null;
  const preview=currentPreview(capture);
  if(!preview)return null;
  try {
    const s=reconcileShopeeSettlement(capture.accountId,capture.orderSn,release,null);
    const releaseMs=s.releaseTime*1000;
    if(s.payoutCents<=0||s.payoutCents!==preview.netCents||Date.parse(preview.attemptedAt)>releaseMs||
      !(Date.parse(coverage.start)<=releaseMs&&Date.parse(coverage.end)>releaseMs))return null;
    const rows=walletMovements.filter(w=>w.account_id===capture.accountId&&w.original_payload?.order_sn===capture.orderSn);
    // Any movement bearing the same exact order reference that is not this
    // single verified credit makes the snapshot unsafe to shortcut.
    if(rows.length!==1)return null;
    const w=rows[0],payload=w.original_payload,at=Date.parse(w.occurred_at);
    if(!w.id||w.source!=="shopee_wallet"||payload.transaction_type!=="ESCROW_VERIFIED_ADD"||payload.money_flow!=="MONEY_IN"||
      moneyCents(w.signed_amount)!==s.payoutCents||moneyCents(payload.amount)!==s.payoutCents||
      !(at>=releaseMs&&at<Date.parse(coverage.end)))return null;
    return {...s,state:"confirmed_by_release",netCents:s.payoutCents,netFeesCents:preview.netFeesCents,
      buyerShippingCents:preview.buyerShippingCents,finalShippingCents:preview.finalShippingCents,financialFields:preview.financialFields,buyerPaymentFields:preview.buyerPaymentFields,previewObservedAt:preview.attemptedAt,walletEntryId:String(w.id)};
  }catch{return null;}
}
export function attachShopeeSettlement(capture, settlement) {
  if(capture?.version!==SHOPEE_FINANCE_VERSION)throw Error("Invalid Shopee finance capture");
  const old=capture.settlement;
  if(old?.releaseTime>settlement.releaseTime)throw Error("Older release cannot replace current evidence");
  if(old?.releaseTime===settlement.releaseTime&&old.netCents!==null&&settlement.state==="released_pending_detail")
    return capture;
  if(old?.releaseTime===settlement.releaseTime&&["confirmed","confirmed_adjusted"].includes(old.state)&&settlement.state==="confirmed_by_release")
    return capture;
  return {...capture,settlement};
}
export function shopeeFinanceProjection(capture) {
  const inv=capture?.invoice?.status==="verified_formula"?capture.invoice.values:null;
  const order=capture?.order;
  const esc=capture?.settlement;
  const confirmed=["confirmed","confirmed_adjusted","confirmed_by_release"].includes(esc?.state)&&Number.isSafeInteger(esc?.netCents);
  const preview=currentPreview(capture);
  const source=confirmed?esc:preview;
  const fields=source?.financialFields;
  // Gross fiscal/order items and explicit seller price discounts can be
  // paired only when the same observation proves the relationship and
  // there is no return/adjustment. A refund is not a commercial discount.
  const orderOriginal=fields?.order_original_price,orderDiscounted=fields?.order_discounted_price,orderSellerDiscount=fields?.order_seller_discount;
  const verifiedProduct=[orderOriginal,orderDiscounted,orderSellerDiscount].every(n=>Number.isSafeInteger(n)&&n>=0)
    &&orderOriginal-orderDiscounted===orderSellerDiscount&&fields?.seller_return_refund===0&&fields?.total_adjustment_amount===0;
  const products=inv?.originalPriceCents??(verifiedProduct?orderOriginal:null)??order?.itemCents??null;
  const buyerShipping=source?.buyerShippingCents??inv?.buyerShippingCents??null;
  const finalShipping=source?.finalShippingCents??null;
  // Match components from the SAME escrow observation, never mix an
  // invoice estimate with a settlement debit. The signed final_shipping_fee
  // already contains rebates; subtracting actual_shipping_fee again doubles
  // the debit. No freight income may be inferred from buyer postage alone.
  const sellerShipping=safeSum([source?.buyerShippingCents,source?.finalShippingCents]);
  const fees=confirmed?esc.netFeesCents:preview?.netFeesCents??inv?.nominalFeesCents??null;
  const discounts=inv?.sellerDiscountTotalCents??(verifiedProduct?orderSellerDiscount:null);
  const net=confirmed?esc.netCents:null;
  const observedNet=confirmed?net:preview?.netCents??null;
  const componentNet=[products,sellerShipping,fees,discounts].every(Number.isSafeInteger)?safeSum([products,sellerShipping,-fees,-discounts]):null;
  const componentDifference=componentNet!==null&&observedNet!==null?safeSum([observedNet,-componentNet]):null;
  return { products:reais(products),buyerShipping:reais(buyerShipping),netShipping:reais(sellerShipping),signedLogistics:reais(finalShipping),
    shippingRebate:reais(fields?.shopee_shipping_rebate??null),estimatedShipping:reais(fields?.estimated_shipping_fee??null),actualShipping:reais(fields?.actual_shipping_fee??null),
    componentDifference:reais(componentDifference),fees:reais(fees),sellerDiscounts:reais(discounts),
    buyerTotal:reais(order?.buyerTotalCents??fields?.buyer_total_amount??null),invoiceValue:reais(inv?.invoiceExpectedCents??null),
    released:reais(esc?.payoutCents??null),net:reais(net),confirmed,
    expectedNet:confirmed?null:reais(preview?.netCents??null),previewObservedAt:confirmed?null:preview?.attemptedAt??null,
    feeBasis:fees===null||fees===undefined?"unknown":confirmed?(esc.state==="confirmed_by_release"?"preview_net_commission_service":"net_commission_service"):preview?"preview_net_commission_service":"nominal_commission_service",
    releaseDate:esc?.releaseTime?new Date(esc.releaseTime*1000).toISOString():null,
    paidAt:order?.paidAt?new Date(order.paidAt*1000).toISOString():null };
}
export function shopeeSaleFinancialColumns(capture) {
  const p=shopeeFinanceProjection(capture);
  return {valor_produtos:p.products??0,valor_frete:p.netShipping??0,valor_taxas:p.fees??0,
    valor_descontos:p.sellerDiscounts??0,valor_liquido:p.net,...(p.paidAt?{data_pagamento:p.paidAt}:{}),...(p.releaseDate?{data_liberacao:p.releaseDate}:{})};
}

// Reuse only a complete, account/order/release-identity matching detail.
// A wallet movement after the observation may mean returns/adjustments have changed.
export function mayReuseShopeeEscrowDetail(accountId,orderSn,release,detail,walletMovements=[]) {
  if(!detail)return false;
  try{
    const s=reconcileShopeeSettlement(accountId,orderSn,release,detail);
    if(!["confirmed","confirmed_adjusted"].includes(s.state)||s.netFeesCents===null)return false;
    const observed=Date.parse(detail.reobservedAt??detail.collected_at);
    if(!Number.isFinite(observed)||observed<s.releaseTime*1000)return false;
    return !walletMovements.some(w=>w.account_id===accountId&&w.original_payload?.order_sn===orderSn&&
      (Date.parse(w.occurred_at)>observed||(/ADJUSTMENT|REFUND|RETURN/i.test(w.original_payload?.transaction_type??"")&&Date.parse(w.collected_at)>observed)));
  }catch{return false;}
}

// Archive the first legacy observation and protect undocumented/manual numbers.
// A previous confirmed amount cannot disappear merely because a new order event omits invoice_values.
export function planShopeeSaleWrite(capture,previous=null) {
  const projection=shopeeFinanceProjection(capture);
  const columns=shopeeSaleFinancialColumns(capture);
  const raw=previous?.raw_data??{};
  let legacy=raw.shopee_finance_legacy??null;
  if(previous&&!raw.shopee_finance&&!legacy){
    const order=raw.payload?.order;
    const buyer=moneyCents(order?.total_amount);
    const shipping=typeof order?.actual_shipping_fee_confirmed==="boolean"
      ? Number(order.actual_shipping_fee_confirmed)*100 : moneyCents(order?.actual_shipping_fee)??0;
    const derived=buyer!==null&&moneyCents(previous.valor_liquido)===buyer+shipping
      &&moneyCents(previous.valor_frete)===shipping&&moneyCents(previous.valor_taxas)===0
      &&moneyCents(previous.valor_descontos)===0&&moneyCents(previous.valor_produtos)===buyer;
    legacy={protected:!derived,source:derived?"legacy_buyer_total_formula":"legacy_unverified",
      columns:Object.fromEntries(["valor_produtos","valor_frete","valor_taxas","valor_descontos","valor_liquido","data_pagamento","data_liberacao"].map(k=>[k,previous[k]??null]))};
  }
  // No financial source is erased; the UI shows the unverified value as pending.
  const protectedLegacy=!!legacy?.protected&&!projection.confirmed;
  return {columns:protectedLegacy?{}:columns,legacy,protectedLegacy};
}
