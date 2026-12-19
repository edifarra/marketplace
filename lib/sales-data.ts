import { financialCents } from './mercado-livre-sale-finance';
import { missingCollectorShipping, includedBuyerFreight, sameIds, validateShipmentProof, shipmentLogistics, parseShipmentProof } from './mercado-livre-shipping-cost';

type Row = Record<string, any>;

// Keep each request below the Data API row limit and use a stable order at the caller.
// Query errors must never masquerade as missing items or failed inventory audits.
export async function loadAllSalesRows<T>(
  fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  source: string
): Promise<T[]> {
  const rows: T[] = [];
  const pageSize = 500;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await fetchPage(from, from + pageSize - 1);
    if (error) throw new Error(`Falha ao carregar ${source}: ${error.message}`);
    if (!data) throw new Error(`Falha ao carregar ${source}: resposta sem dados.`);
    rows.push(...data);
    if (data.length < pageSize) return rows;
  }
}

export type LinkedPaymentFinance = {
  account_id: string;
  sale_id: string;
  order_id_official: string;
  payment_id: string;
  currency: string;
  status: string;
  approved_at: string | null;
  effective_release_at: string | null;
  transaction_amount: unknown;
  transaction_amount_refunded: unknown;
  net_received_amount: unknown;
  shipping_amount: unknown;
  charges: unknown;
  shipment_cost_proof?: unknown;
};

export function hasSalePaymentContext(sale: Row, logisticsType: unknown) {
  const order = sale.raw_data?.payload?.order;
  return sale.marketplace === "mercado_livre"
    && ["xd_drop_off", "self_service"].includes(String(logisticsType))
    && order?.status === "paid" && Boolean(sale.raw_data?.marketplace_account_id)
    && Array.isArray(order.payments) && order.payments.length > 0
    && order.payments.every((payment: Row) => String(payment?.id ?? "") !== "");
}

export async function loadSalePaymentBatches(
  saleIds: string[],
  fetchPage: (ids: string[], from: number, to: number) => PromiseLike<{ data: LinkedPaymentFinance[] | null; error: { message: string } | null }>
) {
  // Keep the PostgREST URL bounded even when the page shows the entire history.
  const batchSize = 150;
  const batches = [];
  for (let offset = 0; offset < saleIds.length; offset += batchSize) {
    const ids = saleIds.slice(offset, offset + batchSize);
    batches.push(loadAllSalesRows((from, to) => fetchPage(ids, from, to), "marketplace_payment_finance"));
  }
  return (await Promise.all(batches)).flat();
}

// Operational sale totals come from the linked current payment observations.
// Charges describe the official net and are never deducted from it again.
export function linkedSalePaymentFinance(sale: Row, logisticsType: unknown, payments: LinkedPaymentFinance[],
  shipmentGroup?: Array<{ sale: Row; payments: LinkedPaymentFinance[] }>) {
  if (!hasSalePaymentContext(sale, logisticsType)) return null;
  const order = sale.raw_data?.payload?.order;

  const accountId = sale.raw_data?.marketplace_account_id;
  const expectedIds = new Set<string>(order.payments.map((payment: Row) => String(payment?.id ?? "")));
  if (expectedIds.size !== payments.length) return null;

  let net = 0;
  let approved = 0;
  let products = 0;
  let freight = 0;
  let fees = 0;
  let logistics = 0;
  let hasProducts = true;
  let hasFreight = true;
  let hasCharges = true;
  for (const payment of payments) {
    if (payment.sale_id !== sale.id || payment.account_id !== accountId || payment.order_id_official !== sale.order_id
      || payment.currency !== "BRL" || !expectedIds.delete(payment.payment_id)) return null;
    const received = financialCents(payment.net_received_amount);
    if (financialCents(payment.transaction_amount_refunded) !== 0 || received === null) return null;
    if (payment.status !== "approved") {
      if (!["cancelled", "rejected"].includes(payment.status) || received !== 0
        || payment.approved_at || payment.effective_release_at) return null;
      continue;
    }

    approved += 1;
    net += received;
    const productAmount = financialCents(payment.transaction_amount);
    const shippingAmount = financialCents(payment.shipping_amount);
    hasProducts &&= productAmount !== null;
    hasFreight &&= shippingAmount !== null;
    products += productAmount ?? 0;
    freight += shippingAmount ?? 0;
    if (!Array.isArray(payment.charges)) {
      hasCharges = false;
      continue;
    }
    const chargeIds = new Set<string>();
    for (const charge of payment.charges) {
      if (!["shipping", "fee"].includes(charge?.type) || charge.accounts?.from !== "collector") continue;
      const amount = financialCents(charge.amounts?.original);
      if (!charge.id || chargeIds.has(charge.id) || !charge.accounts.to || charge.accounts.to === "collector"
        || amount === null || amount < 0 || financialCents(charge.amounts?.refunded) !== 0) {
        hasCharges = false;
        continue;
      }
      chargeIds.add(charge.id);
      if (charge.type === "shipping") logistics += amount;
      else fees += amount;
    }
  }
  if (!approved || !Number.isSafeInteger(net)) return null;
  // Use a separate shipment-cost observation once, only on the attributed
  // order. All payment snapshots must agree. A later official charge wins.
  const proof = parseShipmentProof(payments[0]?.shipment_cost_proof);
  let complementaryCost = 0;
  if (logisticsType === "xd_drop_off" && proof && proof.costCents > 0
    && payments.every(p=>JSON.stringify(p.shipment_cost_proof)===JSON.stringify(proof))
    && validateShipmentProof(proof, sale, payments)) {
    const group = shipmentGroup ?? [{sale,payments}];
    if (sameIds(proof.shipmentOrderIds,group.map(g=>g.sale.order_id))
      && includedBuyerFreight(group.flatMap(g=>g.payments))===proof.includedBuyerFreightCents
      && group.every(g=>String(g.sale.shipment_id)===proof.shipmentId
        && g.sale.raw_data?.marketplace_account_id===proof.accountId
        && shipmentLogistics(g.sale)==="xd_drop_off"
        && missingCollectorShipping(g.payments)
        && Boolean(linkedSalePaymentFinance(g.sale,"xd_drop_off",g.payments.map(p=>({...p,shipment_cost_proof:null}))))
        && (g.sale.id===sale.id || !g.payments.some(p=>(parseShipmentProof(p.shipment_cost_proof)?.costCents ?? 0)>0)))) {
      complementaryCost = proof.costCents;
    }
  }
  return {
    net: (net - complementaryCost) / 100,
    products: hasProducts ? products / 100 : null,
    freight: hasFreight ? freight / 100 : null,
    fees: hasCharges ? fees / 100 : null,
    logistics: hasCharges ? (logistics + (complementaryCost ? proof!.sellerCostCents : 0)) / 100 : null,
    ...(complementaryCost ? { complementaryShippingCost: complementaryCost / 100, sellerShippingCost: proof!.sellerCostCents / 100, includedBuyerFreight: proof!.includedBuyerFreightCents / 100, separateShippingCredit: proof!.separateCredits.reduce((sum,c)=>sum+c.cents,0)/100, shippingCostConfirmedByStatement: Boolean(proof?.statement) } : {})
  };
}
