// Historical Shopee sales predate request of pay_time. Only the official
// order detail can supply it; a fulfillment status or release is not a date.
const expectedPaid = new Set(["READY_TO_SHIP","PROCESSED","SHIPPED","TO_CONFIRM_RECEIVE","COMPLETED","TO_RETURN"]);
const seconds = value => {
  if(typeof value!=="number"&&typeof value!=="string")return null;
  const n=Number(value);
  return Number.isSafeInteger(n)&&n>0&&n<10000000000?n:null;
};
export function historicalPaymentExpected(status,hasRelease=false) {
  return Boolean(hasRelease)||expectedPaid.has(String(status??"").toUpperCase());
}
export function needsHistoricalOrderDetail(sale,hasRelease=false,invoiceEnabled=false) {
  const raw=sale.raw_data??{},order=raw.payload?.order,capture=raw.shopee_finance;
  if(invoiceEnabled&&capture?.invoice?.status!=="verified_formula")return true;
  const status=capture?.order?.status??order?.order_status??order?.status;
  return historicalPaymentExpected(status,hasRelease)&&
    seconds(capture?.order?.paidAt)===null&&seconds(order?.pay_time)===null;
}
export function validateHistoricalOrderDetails(refs,response) {
  const allowed=new Set(refs),result=new Map();
  if(allowed.size!==refs.length||!refs.length||refs.length>50||!Array.isArray(response?.order_list))
    throw Error("Invalid historical detail batch");
  for(const order of response.order_list){
    const sn=String(order?.order_sn??"");
    if(!allowed.has(sn)||result.has(sn))throw Error("Historical order detail identity mismatch");
    // The finance capture requires an explicit version; never create a
    // timestamp or refresh a commercial observation from an incomplete row.
    if(seconds(order.update_time)===null)throw Error("Missing historical order version");
    result.set(sn,order);
  }
  return {orders:result,missing:refs.filter(sn=>!result.has(sn))};
}
export function historicPaymentEvidence(finance,order,reference) {
  const t=seconds(order?.pay_time);
  if(t===null||finance?.order?.paidAt!==t||!reference?.evidenceId)return null;
  return {orderSn:finance.orderSn,accountId:finance.accountId,payTime:t,source:"shopee_order_finance",responseId:reference.evidenceId,observedAt:reference.observedAt};
}
