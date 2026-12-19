import { financialCents } from "./mercado-livre-sale-finance";

type Row = Record<string, any>;
type ShippingCredit = { sourceId: string; entryId: string; orderId: string; cents: number };
export type ShipmentCostProof = {
  version: 2;
  source: "mercado_livre.shipments.costs";
  accountId: string;
  sellerId: string;
  shipmentId: string;
  orderId: string;
  shipmentOrderIds: string[];
  paymentIds: string[];
  // Commercial net adjustment, not the gross debit or the seller cost alone.
  costCents: number;
  sellerCostCents: number;
  buyerCostCents: number;
  includedBuyerFreightCents: number;
  grossShippingDebitCents: number;
  separateCredits: ShippingCredit[];
  observedAt: string;
  statement?: { paymentId: string; entryId: string; netCents: number };
};

export function shipmentLogistics(sale: Row) {
  const s = sale.raw_data?.payload?.shipment;
  if (s?.logistic?.type === "self_service" || s?.logistic_type === "self_service"
      || s?.shipping_mode === "flex" || s?.tags?.includes?.("flex")) return "self_service";
  return s?.logistic?.type ?? s?.logistic_type;
}

export function missingCollectorShipping(payments: Row[]) {
  const approved = payments.filter(p => p.status === "approved");
  if (!approved.length || payments.some(p => !["approved", "cancelled", "rejected"].includes(p.status)
    || (p.status!=="approved" && (financialCents(p.net_received_amount)!==0
      || financialCents(p.transaction_amount_refunded)!==0 || p.date_approved || p.approved_at || p.effective_release_at
      || p.money_release_date || p.money_release_status==="released")))) return false;
  return approved.every(p => financialCents(p.transaction_amount_refunded) === 0
    && financialCents(p.net_received_amount) !== null && Array.isArray(p.charges)
    // Even an explicit zero shipping charge is evidence. An unknown direction
    // or alternate shipping label must not lead to a second deduction.
    && !p.charges.some((c: Row) => c?.type === "shipping"
      || /(?:shipping|shipment|^shp_|logistic|delivery_cost|freight)/i.test(String(c?.name ?? ""))));
}

export function sellerShipmentCost(response: Row, sellerId: string) {
  if (!Array.isArray(response?.senders) || !response.senders.length) return null;
  const senders = response.senders.filter((s: Row) => String(s?.user_id ?? "") === sellerId);
  if (senders.length !== 1) return null;
  const cents = financialCents(senders[0].cost);
  return cents !== null && cents >= 0 ? cents : null;
}

export function buyerShipmentCost(response: Row) {
  const cents = financialCents(response?.receiver?.cost);
  return cents !== null && cents >= 0 ? cents : null;
}

export function includedBuyerFreight(payments: Row[]) {
  let total = 0;
  for (const p of payments.filter(p=>p.status==="approved")) {
    const value=financialCents(p.shipping_amount);
    if(value===null || value<0) return null;
    total+=value;
  }
  return Number.isSafeInteger(total) ? total : null;
}

// One actual credit per official source, not one per report observation.
// Only an exact shipment/account/member-order relationship can offset its debit.
export function statementShippingCredits(rows: Row[], input: {
  accountId: string; shipmentId: string; memberIds: string[]; packId: string;
}): ShippingCredit[] | null {
  const bySource = new Map<string,{credit: ShippingCredit; responses: Set<string>}>();
  for(const r of rows) {
    const p=r.original_payload;
    const sourceId=String(p?.SOURCE_ID??""), entryId=String(r.id??""), orderId=String(p?.ORDER_ID??"");
    const response=String(r.response_id??""), cents=financialCents(r.signed_amount);
    if(r.account_id!==input.accountId||r.source!=="mp_settlement_report"
      ||p?.TRANSACTION_TYPE!=="SETTLEMENT_SHIPPING"||String(p.SHIPPING_ID)!==input.shipmentId
      ||!input.memberIds.includes(orderId)||String(p.PACK_ID??"")!==(input.packId||"")
      ||!sourceId||!entryId||!response||cents===null||cents<=0||financialCents(p.TRANSACTION_AMOUNT)!==cents
      ||financialCents(p.FEE_AMOUNT)!==0||financialCents(p.SHIPPING_FEE_AMOUNT)!==0) return null;
    const existing=bySource.get(sourceId);
    if(existing) {
      if(existing.responses.has(response)||existing.credit.cents!==cents||existing.credit.orderId!==orderId) return null;
      existing.responses.add(response);
      // Choose a stable observation independent of database row order.
      if(entryId<existing.credit.entryId) existing.credit.entryId=entryId;
    } else bySource.set(sourceId,{credit:{sourceId,entryId,orderId,cents},responses:new Set([response])});
  }
  return [...bySource.values()].map(x=>x.credit).sort((a,b)=>a.sourceId.localeCompare(b.sourceId));
}

export function sameIds(left: unknown[], right: unknown[]) {
  const a = left.map(String).sort(), b = right.map(String).sort();
  return a.length === b.length && new Set(a).size === a.length
    && new Set(b).size === b.length && a.every((id, i) => id && id === b[i]);
}

// Repeated report observations are alternatives, not additional movements.
// Conflicting monetary versions or duplicate occurrences in one report cannot
// establish an allocation. Do not interpret a release date as a cash movement.
export function statementShippingAllocation(rows: Row[], input: {
  accountId: string; orderId: string; shipmentId: string; payments: Row[];
}) {
  const approved = input.payments.filter(p => p.status === "approved");
  const allocated: {paymentId: string;entryId: string;netCents: number;costCents: number}[] = [];
  let covered = 0;
  for (const p of approved) {
    const matches = rows.filter(r => r.account_id === input.accountId && r.source === "mp_settlement_report"
      && r.original_payload?.TRANSACTION_TYPE === "SETTLEMENT"
      && r.original_payload?.SOURCE_ID === String(p.id)
      && r.original_payload?.ORDER_ID === input.orderId
      && r.original_payload?.SHIPPING_ID === input.shipmentId);
    if (!matches.length) continue;
    const responses = matches.map(r => String(r.response_id ?? ""));
    if (responses.some(id => !id) || new Set(responses).size !== responses.length) return { status: "ambiguous" as const };
    const pairs = matches.map(r => ({
      cents: financialCents(r.original_payload.SHIPPING_FEE_AMOUNT),
      net: financialCents(r.signed_amount),
      id: String(r.id ?? "")
    }));
    const first = pairs.sort((a,b)=>a.id.localeCompare(b.id))[0];
    if (!first.id || first.cents === null || first.net === null || first.cents > 0
      || pairs.some(x => x.cents !== first.cents || x.net !== first.net)
      || financialCents(p.net_received_amount)! + first.cents !== first.net) return { status: "ambiguous" as const };
    covered++;
    if (first.cents < 0) allocated.push({paymentId:String(p.id),entryId:first.id,netCents:first.net,costCents:-first.cents});
  }
  if (allocated.length > 1 || (allocated.length === 1 && covered !== approved.length)) return { status: "ambiguous" as const };
  if (allocated.length === 1) return { status: "allocated" as const, ...allocated[0] };
  return { status: covered === approved.length ? "zero" as const : "absent" as const };
}

export function parseShipmentProof(value: unknown): ShipmentCostProof | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const p = value as ShipmentCostProof;
  if(p.version!==2 || p.source!=="mercado_livre.shipments.costs"
    || ![p.accountId,p.sellerId,p.shipmentId,p.orderId,p.observedAt].every(x=>typeof x==="string"&&Boolean(x))
    || !Array.isArray(p.shipmentOrderIds)||!p.shipmentOrderIds.every(x=>typeof x==="string"&&Boolean(x))
    || !Array.isArray(p.paymentIds)||!p.paymentIds.every(x=>typeof x==="string"&&Boolean(x))
    || ![p.costCents,p.sellerCostCents,p.buyerCostCents,p.includedBuyerFreightCents,p.grossShippingDebitCents].every(n=>Number.isSafeInteger(n)&&n>=0)
    || !Array.isArray(p.separateCredits)||p.separateCredits.some(c=>!c||![c.sourceId,c.entryId,c.orderId].every(x=>typeof x==="string"&&Boolean(x))
      ||!p.shipmentOrderIds.includes(c.orderId)||!Number.isSafeInteger(c.cents)||c.cents<=0)
    ||new Set(p.separateCredits.map(c=>c.sourceId)).size!==p.separateCredits.length
    || p.buyerCostCents!==p.includedBuyerFreightCents+p.separateCredits.reduce((sum,c)=>sum+c.cents,0)
    || p.grossShippingDebitCents!==p.sellerCostCents+p.buyerCostCents
    || p.costCents!==p.sellerCostCents+p.includedBuyerFreightCents
    || (p.separateCredits.length>0&&!p.statement)
    || (p.statement && (typeof p.statement.paymentId!=="string"||typeof p.statement.entryId!=="string"||!Number.isSafeInteger(p.statement.netCents)))) return null;
  return p;
}

export function validateShipmentProof(proof: ShipmentCostProof | null | undefined, sale: Row, payments: Row[]) {
  const order = sale.raw_data?.payload?.order;
  const shipmentId = String(sale.shipment_id ?? "");
  return Boolean(proof && parseShipmentProof(proof) && proof.source === "mercado_livre.shipments.costs"
    && shipmentLogistics(sale) === "xd_drop_off" && proof.accountId === sale.raw_data?.marketplace_account_id
    && proof.sellerId === String(order?.seller?.id ?? "") && proof.shipmentId === shipmentId
    && proof.orderId === String(sale.order_id) && proof.shipmentOrderIds.includes(proof.orderId)
    && sameIds(proof.paymentIds, payments.map(p=>String(p.payment_id ?? p.id)))
    && Number.isSafeInteger(proof.costCents) && proof.costCents >= 0 && missingCollectorShipping(payments)
    && (proof.shipmentOrderIds.length === 1 || Boolean(proof.statement && proof.costCents > 0))
    && (!proof.statement || payments.some(p=>String(p.payment_id ?? p.id)===proof.statement!.paymentId
        && financialCents(p.net_received_amount)!-proof.grossShippingDebitCents===proof.statement!.netCents)));
}
