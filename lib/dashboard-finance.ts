import { confirmedSaleFinance,financialCents,observedShopeeSaleFinance } from "./mercado-livre-sale-finance";
import { linkedSalePaymentFinance,type LinkedPaymentFinance } from "./sales-data";
import { extractSaleShipping } from "./sales-fulfillment";
import { missingCollectorShipping,parseShipmentProof,shipmentLogistics } from "./mercado-livre-shipping-cost";
import type { DashboardSale } from "./dashboard-metrics";

export type DashboardFinance = {gross:number|null;net:number|null;forecast:boolean;grossBasis:"payments"|"order"|"shopee"|"unknown"};
const validMoney=(v:unknown)=>{const cents=financialCents(v);return cents===null?null:cents/100;};

/** Gross remains the product sale, never buyer freight or a failed payment attempt. */
function linkedProducts(sale:DashboardSale,payments:LinkedPaymentFinance[]) {
  const raw=sale.raw_data as Record<string,any>|null;
  const order=raw?.payload?.order,account=raw?.marketplace_account_id;
  if(!account||order?.status!=="paid"||!Array.isArray(order.payments)||!order.payments.length)return null;
  const expected=new Set<string>(order.payments.map((p:Record<string,unknown>)=>String(p.id??"")));
  if(expected.has("")||expected.size!==payments.length)return null;
  let cents=0,paid=0;
  for(const p of payments){
    if(p.sale_id!==sale.id||p.account_id!==account||p.order_id_official!==sale.order_id||p.currency!=="BRL"||!expected.delete(p.payment_id))return null;
    const amount=financialCents(p.transaction_amount),refunded=financialCents(p.transaction_amount_refunded),received=financialCents(p.net_received_amount);
    if(!["approved","in_mediation"].includes(p.status)){
      if(!["rejected","cancelled"].includes(p.status)||received!==0||refunded!==0||p.approved_at||p.effective_release_at)return null;
      continue;
    }
    if(amount===null||amount<0||refunded!==0)return null;
    cents+=amount;paid++;
  }
  return paid&&Number.isSafeInteger(cents)?cents/100:null;
}
export function dashboardSaleFinance(sale:DashboardSale,payments:LinkedPaymentFinance[]=[],group?:Array<{sale:DashboardSale;payments:LinkedPaymentFinance[]}>):DashboardFinance{
  if(sale.marketplace==="shopee"){
    const p=observedShopeeSaleFinance(sale);
    return {gross:p?.products??null,net:p?.net??p?.expectedNet??null,forecast:p?.net==null&&p?.expectedNet!=null,grossBasis:p?.products==null?"unknown":"shopee"};
  }
  const raw=sale.raw_data||{},shipping=extractSaleShipping(raw);
  const linked=linkedSalePaymentFinance(sale,shipping.logistic?.type??shipping.logistic_type,payments,group);
  const products=linked?.products??linkedProducts(sale,payments);
  const fallback=validMoney(sale.valor_produtos);
  // An existing cost proof must not silently disappear if its attribution is incomplete.
  const proof=parseShipmentProof(payments[0]?.shipment_cost_proof);
  const pendingCost=shipmentLogistics(sale)==="xd_drop_off"&&!!proof&&proof.costCents>0&&missingCollectorShipping(payments)&&linked?.complementaryShippingCost!==proof.costCents/100;
  const capture=confirmedSaleFinance(raw.financial_capture);
  const net=pendingCost?null:linked?.net??(payments.length===0&&capture?validMoney(capture.commercial_net):null);
  return {gross:products??fallback,net,forecast:false,grossBasis:products!==null?"payments":fallback!==null?"order":"unknown"};
}
export function dashboardFinanceBySale(rows:DashboardSale[],payments:LinkedPaymentFinance[]){
  const byId=new Map<string,LinkedPaymentFinance[]>();
  for(const p of payments){const group=byId.get(p.sale_id)??[];group.push(p);byId.set(p.sale_id,group);}
  const groups=new Map<string,Array<{sale:DashboardSale;payments:LinkedPaymentFinance[]}>>();
  const key=(s:DashboardSale)=>s.marketplace==="mercado_livre"&&s.shipment_id&&s.raw_data?.marketplace_account_id?JSON.stringify([s.raw_data.marketplace_account_id,s.shipment_id]):null;
  for(const s of rows){const k=key(s);if(k){const g=groups.get(k)??[];g.push({sale:s,payments:byId.get(s.id)??[]});groups.set(k,g);}}
  return new Map(rows.map(s=>{const k=key(s);return [s.id,dashboardSaleFinance(s,byId.get(s.id)??[],k?groups.get(k):undefined)];}));
}
