import { getMercadoLivrePack, getMercadoLivreShipmentItems, mlGet, type MarketplaceAccountConfig } from "./mercado-livre";
import { missingCollectorShipping, sellerShipmentCost, buyerShipmentCost, includedBuyerFreight, statementShippingCredits, shipmentLogistics, sameIds, statementShippingAllocation, parseShipmentProof, validateShipmentProof, type ShipmentCostProof } from "./mercado-livre-shipping-cost";
import type { supabaseAdmin } from "./supabase-admin";

type Row = Record<string, any>;
type DB = ReturnType<typeof supabaseAdmin>;
export type ShipmentCostDependencies = {
  shipmentItems: typeof getMercadoLivreShipmentItems;
  pack: typeof getMercadoLivrePack;
  costs: (shipmentId: string, token: string) => Promise<Row>;
};
const defaults: ShipmentCostDependencies = {
  shipmentItems: getMercadoLivreShipmentItems,
  pack: getMercadoLivrePack,
  costs: (id, token) => mlGet(`/shipments/${encodeURIComponent(id)}/costs`, token, {"x-format-new":"true"}, AbortSignal.timeout(8000)) as Promise<Row>
};

// Costs are a distinct official observation. Preserve every MP value and
// charge as returned; never overwrite net_received_amount or create a charge.
export async function captureMissingShipmentCost(db: DB, account: MarketplaceAccountConfig, order: Row,
  finance: Row, token: string, overrides: Partial<ShipmentCostDependencies> = {}): Promise<ShipmentCostProof | null> {
  const deps = {...defaults,...overrides};
  const shipmentId = String(order.shipping?.id ?? "");
  const orderId = String(order.id ?? "");
  const sellerId = String(account.seller_id || account.account_id || "");
  if (finance.state !== "complete" || finance.errors?.length || !/^\d+$/.test(shipmentId)
    || !sellerId || String(order.seller?.id??"")!==sellerId || order.status !== "paid" || order.currency_id !== "BRL"
    || !Array.isArray(order.payments) || !Array.isArray(finance.payments) || !missingCollectorShipping(finance.payments)
    || !sameIds(order.payments.map((p:Row)=>p.id),finance.payments.map((p:Row)=>p.id))) return null;
  const {data: sales} = await db.from("venda").select("id,order_id,shipment_id,raw_data")
    .eq("marketplace","mercado_livre").eq("shipment_id",shipmentId)
    .eq("raw_data->>marketplace_account_id",account.id).limit(51).throwOnError();
  if (!sales?.length || sales.length > 50) return null;
  const sale = sales.find(s=>String(s.order_id)===orderId);
  if (!sale || shipmentLogistics(sale)!=="xd_drop_off") return null;
  // No costs request on shipments with an associated shipping charge, or
  // when another order may already have absorbed the same shipment cost.
  if (sales.some(s=>shipmentLogistics(s)!=="xd_drop_off")) return null;
  const siblingIds = sales.filter(s=>s.id!==sale.id).map(s=>s.id);
  const siblingPayments = siblingIds.length ? (await db.from("marketplace_payment_finance")
    .select("sale_id,account_id,order_id_official,payment_id,currency,status,approved_at,effective_release_at,net_received_amount,shipping_amount,transaction_amount_refunded,charges:current_snapshot->charges")
    .eq("account_id",account.id).in("sale_id",siblingIds).limit(1001).throwOnError()).data || [] : [];
  if (siblingPayments.length>1000) return null;
  for (const other of sales.filter(s=>s.id!==sale.id)) {
    const rawOrder = other.raw_data?.payload?.order;
    const payments = siblingPayments.filter(p=>p.sale_id===other.id);
    if (rawOrder?.status!=="paid" || String(rawOrder?.seller?.id ?? "")!==sellerId
      || !Array.isArray(rawOrder.payments) || !sameIds(rawOrder.payments.map((p:Row)=>p.id),payments.map(p=>p.payment_id))
      || payments.some(p=>p.order_id_official!==other.order_id || p.currency!=="BRL") || !missingCollectorShipping(payments)) return null;
  }
  const memberIds = sales.map(s=>String(s.order_id)).sort();
  const packId = String(order.pack_id ?? order.pack?.id ?? "");
  if (!packId && memberIds.length!==1) return null;
  if (sales.some(s=>String(s.raw_data?.payload?.order?.pack_id??s.raw_data?.payload?.order?.pack?.id??"")!==packId)) return null;
  const includedBuyerFreightCents = includedBuyerFreight([...finance.payments,...siblingPayments]);
  if (includedBuyerFreightCents===null) return null;

  // The statement allocation is required for a shared shipment, and is
  // checked even for a single order if a statement is already available.
  const readAllocation = async (oid: string, payments: Row[]) => {
    const statementRows: Row[] = [];
    for (const p of payments.filter(p=>p.status==="approved")) {
      const id = String(p.id ?? p.payment_id);
      const {data} = await db.from("financial_statement_entries")
        .select("id,account_id,source,response_id,signed_amount,original_payload")
        .eq("account_id",account.id).eq("source","mp_settlement_report")
        .eq("original_payload->>SOURCE_ID",id).eq("original_payload->>TRANSACTION_TYPE","SETTLEMENT").limit(51).throwOnError();
      if ((data?.length ?? 0)>50) return {status:"ambiguous" as const};
      statementRows.push(...(data||[]));
    }
    return statementShippingAllocation(statementRows,{accountId:account.id,orderId:oid,shipmentId,
      payments:payments.map(p=>({...p,id:String(p.id??p.payment_id)}))});
  };
  const allocation = await readAllocation(orderId,finance.payments);
  if (allocation.status==="ambiguous" || allocation.status==="zero" || (memberIds.length>1 && allocation.status!=="allocated")) return null;
  if (memberIds.length>1) {
    for (const other of sales.filter(s=>s.id!==sale.id)) {
      const siblingAllocation=await readAllocation(String(other.order_id),siblingPayments.filter(p=>p.sale_id===other.id));
      if(siblingAllocation.status!=="zero") return null;
    }
  }
  const {data:creditRows} = await db.from("financial_statement_entries")
    .select("id,account_id,source,response_id,signed_amount,original_payload")
    .eq("account_id",account.id).eq("source","mp_settlement_report")
    .eq("original_payload->>TRANSACTION_TYPE","SETTLEMENT_SHIPPING")
    .eq("original_payload->>SHIPPING_ID",shipmentId).limit(101).throwOnError();
  if ((creditRows?.length??0)>100) return null;
  const separateCredits=statementShippingCredits(creditRows??[],{accountId:account.id,shipmentId,memberIds,packId});
  if(separateCredits===null || (separateCredits.length && allocation.status!=="allocated")) return null;
  const buyerCostCents=includedBuyerFreightCents+separateCredits.reduce((sum,c)=>sum+c.cents,0);
  if(!Number.isSafeInteger(buyerCostCents)) return null;
  const prior = (await db.from("marketplace_payment_finance")
    .select("payment_id,current_snapshot").eq("account_id",account.id)
    .eq("order_id_official",orderId).limit(21).throwOnError()).data || [];
  const cached = parseShipmentProof(prior[0]?.current_snapshot?.shipment_cost_proof);
  const stable = (value: any): string => JSON.stringify(Array.isArray(value)
    ? value.map(x=>JSON.parse(stable(x) || "null"))
    : value && typeof value==="object"
      ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,JSON.parse(stable(value[key]) || "null")]))
      : value);
  const stableFields = ["api_updated_at","status","net_received_amount","transaction_amount","shipping_amount","transaction_amount_refunded","charges"];
  const versionsUnchanged = prior.length===finance.payments.length && finance.payments.every((p:Row)=>{
    const old=prior.find(x=>String(x.payment_id)===String(p.id))?.current_snapshot;
    return old && p.api_updated_at && stableFields.every(key=>stable(old[key])===stable(p[key]))
      && stable(old.shipment_cost_proof)===stable(cached);
  });
  if(cached && versionsUnchanged && validateShipmentProof(cached,sale,finance.payments)
    && sameIds(cached.shipmentOrderIds,memberIds)
    && cached.includedBuyerFreightCents===includedBuyerFreightCents
    && cached.buyerCostCents===buyerCostCents && stable(cached.separateCredits)===stable(separateCredits)
    && (allocation.status==="allocated" ? allocation.costCents===cached.grossShippingDebitCents : !cached.statement)) {
    return {...cached,...(allocation.status==="allocated"
      ? {statement:{paymentId:allocation.paymentId,entryId:allocation.entryId,netCents:allocation.netCents}} : {})};
  }
  // Validate the membership against official resources before the first
  // shipment-cost GET, or if the payment version/identity changed.
  const items = await deps.shipmentItems(shipmentId,account);
  if (!items.length || items.some(i=>!i.order_id)) return null;
  const officialMemberIds = [...new Set(items.map(i=>String(i.order_id)))];
  if (!sameIds(officialMemberIds,memberIds)) return null;
  if (packId) {
    const pack = await deps.pack(packId,account);
    if (String(pack.id)!==packId || !Array.isArray(pack.orders)
      || !sameIds(pack.orders.map((p:Row)=>p.id ?? p.order_id),memberIds)) return null;
  }
  const costs=await deps.costs(shipmentId,token);
  const sellerCostCents=sellerShipmentCost(costs,sellerId);
  // The final buyer cost must be fully accounted for: included in the MP
  // payment or received separately in the statement. Never use gross_amount
  // as seller expense (discounts/benefits can make it different).
  if (sellerCostCents===null || buyerShipmentCost(costs)!==buyerCostCents) return null;
  const grossShippingDebitCents=sellerCostCents+buyerCostCents;
  const costCents=sellerCostCents+includedBuyerFreightCents;
  if(!Number.isSafeInteger(grossShippingDebitCents)
    || (allocation.status==="allocated" && grossShippingDebitCents!==allocation.costCents)) return null;
  return {version:2,source:"mercado_livre.shipments.costs",accountId:account.id,sellerId,shipmentId,orderId,
    shipmentOrderIds:memberIds,paymentIds:finance.payments.map((p:Row)=>String(p.id)).sort(),costCents,sellerCostCents,buyerCostCents,includedBuyerFreightCents,grossShippingDebitCents,separateCredits,
    observedAt:new Date().toISOString(),...(allocation.status==="allocated"
      ? {statement:{paymentId:allocation.paymentId,entryId:allocation.entryId,netCents:allocation.netCents}} : {})};
}
