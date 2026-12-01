import { registerMarketplaceSale } from "./inventory";
import {
  MarketplaceAccountConfig,
  getMercadoLivreOrder,
  getMercadoLivrePack,
  getMercadoLivreShipment,
  getMercadoLivreShipmentHistory,
  getMercadoLivreShipmentItems,
  getMercadoLivreShipmentSla
} from "./mercado-livre";
import { supabaseAdmin } from "./supabase-admin";
import { approvedOrderShipping } from "./mercado-livre-sale-finance";
import { extractMercadoLivreSaleIdentifiers } from "./mercado-livre-sale-identifiers";

export async function processMercadoLivreOrder(
  orderId: string,
  account: MarketplaceAccountConfig,
  notification: Record<string, any> = {},
  statusOverride?: string,
  supplementalPayload?: Record<string, any>,
  activityId?: string,
  prefetched?: { order: Record<string, any>; shipment: Record<string, any>; shipmentHistory: Array<Record<string, any>>; shipmentSla?: Record<string, any> }
) {
  const order = prefetched?.order || await getMercadoLivreOrder(orderId, account);
  const shipmentId = String(order.shipping?.id || "");
  const [shipment, shipmentHistory, shipmentSla]: [Record<string, any>, Array<Record<string, any>>, Record<string, any>] = shipmentId
    ? prefetched?.shipment ? [prefetched.shipment, prefetched.shipmentHistory, prefetched.shipmentSla || {}] : await Promise.all([
        getMercadoLivreShipment(shipmentId, account),
        getMercadoLivreShipmentHistory(shipmentId, account),
        getMercadoLivreShipmentSla(shipmentId, account).catch(() => ({}))
      ])
    : [{}, [], {}];
  // Mudancas de transporte nem sempre alteram date_last_updated do pedido.
  // A identidade da reconciliacao precisa acompanhar tambem a entrega para
  // que um novo status nao seja descartado como evento duplicado.
  const updated = String(
    shipment.last_updated
    || shipment.status_history?.date_shipped
    || order.date_last_updated
    || notification.sent
    || order.date_created
    || ""
  );
  const eventVersion = [
    updated,
    String(shipment.status || ""),
    String(shipment.substatus || "")
  ].join(":");
  const currentShippingStatus = normalizeMercadoLivreShippingStatus(shipment);
  const orderStatus = String(order.status || "").toLowerCase();
  const individuallyCancelled = ["cancelled", "canceled", "refunded"].includes(orderStatus);
  const fees = (order.order_items || []).reduce((total: number, item: Record<string, any>) => total + Number(item.sale_fee || 0), 0);
  const shippingCost = approvedOrderShipping(order.payments || []);
  return registerMarketplaceSale({
    activityId,
    marketplace: "mercado_livre",
    externalEventId: String(notification._id || `orders_v2:${order.id || orderId}:${eventVersion}`),
    eventType: String(notification.topic || "orders_v2"),
    externalOrderId: String(order.id || orderId),
    externalListingId: order.order_items?.[0]?.item?.id,
    status: String(individuallyCancelled ? order.status : statusOverride || currentShippingStatus || order.status || "unknown"),
    mappingStatus: String(individuallyCancelled ? order.status : shipment.status || order.status || "unknown"),
    mappingSubstatus: String(individuallyCancelled ? "" : shipment.substatus || ""),
    items: (order.order_items || []).map((item: Record<string, any>) => ({
      sku: String(item.item?.seller_sku || item.item?.seller_custom_field || item.seller_sku || ""),
      title: String(item.item?.title || ""),
      quantity: Number(item.quantity || 1),
      unitPrice: Number(item.unit_price || 0),
      totalPrice: Number(item.full_unit_price || item.unit_price || 0) * Number(item.quantity || 1)
    })),
    value: Number(order.total_amount || order.paid_amount || 0),
    shipping: shippingCost,
    fees,
    shipmentId,
    marketplaceAccountId: account.id,
    marketplaceNickname: account.nickname || account.name,
    soldAt: String(order.date_created || ""),
    saleIdentifiers: extractMercadoLivreSaleIdentifiers(order),
    rawPayload: { notification, order, shipment, shipmentHistory, shipmentSla, ...supplementalPayload }
  });
}

export async function processMercadoLivreShipment(
  shipmentId: string,
  account: MarketplaceAccountConfig,
  notification: Record<string, any> = {},
  activityId?: string
) {
  const [shipment, shipmentHistory, shipmentItems] = await Promise.all([
    getMercadoLivreShipment(shipmentId, account),
    getMercadoLivreShipmentHistory(shipmentId, account),
    // Algumas modalidades antigas ainda nao disponibilizam este recurso.
    // Nesses casos, os campos diretos ou o vinculo ja salvo continuam validos.
    getMercadoLivreShipmentItems(shipmentId, account).catch(() => [])
  ]);
  const packId = String(shipment.pack_id || shipment.pack?.id || "").trim();
  const orderIds = new Set<string>();
  addOrderId(orderIds, shipment.order_id);
  addOrderId(orderIds, shipment.order?.id);
  for (const order of shipment.orders || []) addOrderId(orderIds, order?.id || order?.order_id);
  for (const item of shipmentItems) addOrderId(orderIds, item.order_id || item.order?.id);

  // These sources are complementary: shipment endpoints can return only one
  // order even when the same shipment contains several orders.
  for (const orderId of await findSavedOrdersByShipment(shipmentId, account.id)) addOrderId(orderIds, orderId);

  let packLookupError: unknown;
  if (packId) {
    try {
      const pack = await getMercadoLivrePack(packId, account);
      for (const order of pack.orders || []) addOrderId(orderIds, order?.id || order?.order_id);
    } catch (error) {
      packLookupError = error;
    }
  }

  if (!orderIds.size) {
    if (packLookupError) throw packLookupError;
    throw new Error(`Pedido da entrega ${shipmentId} nao identificado.`);
  }
  const shipmentStatus = normalizeMercadoLivreShippingStatus(shipment);
  const results = [];
  const orders = await Promise.all([...orderIds].map(async (orderId) => {
    const order = await getMercadoLivreOrder(orderId, account);
    const orderAccount = String(order.seller?.id || order.seller_id || "");
    const expectedAccount = String(account.seller_id || account.account_id || "");
    if (!expectedAccount || !orderAccount || orderAccount !== expectedAccount) return null;
    if (String(order.shipping?.id || "") !== shipmentId) return null;
    return { orderId, order };
  }));
  let index = 0;
  for (const candidate of orders) {
    if (!candidate) continue;
    const { orderId, order } = candidate;
    results.push(await processMercadoLivreOrder(
      orderId,
      account,
      notification,
      shipmentStatus,
      { shipment, shipmentHistory, shipmentItems },
      index === 0 ? activityId : undefined,
      { order, shipment, shipmentHistory }
    ));
    index += 1;
  }
  if (!results.length) throw new Error(`Nenhum pedido elegivel da entrega ${shipmentId} pertence a conta e ao envio informados.`);
  return results.length === 1 ? results[0] : results;
}

function addOrderId(orderIds: Set<string>, value: unknown) {
  const orderId = String(value || "").trim();
  if (/^\d+$/.test(orderId)) orderIds.add(orderId);
}

async function findSavedOrdersByShipment(shipmentId: string, accountId: string) {
  const { data, error } = await supabaseAdmin()
    .from("venda")
    .select("order_id")
    .eq("marketplace", "mercado_livre")
    .eq("shipment_id", shipmentId)
    .eq("raw_data->>marketplace_account_id", accountId);
  if (error) throw new Error(error.message);
  return (data || []).map((row) => String(row.order_id || "")).filter(Boolean);
}

export function normalizeMercadoLivreShippingStatus(shipment: Record<string, any>) {
  const status = String(shipment.status || "").toLowerCase();
  const substatus = String(shipment.substatus || "").toLowerCase();

  if (["out_for_delivery", "first_visit"].includes(substatus)) return "out_for_delivery";
  if (["dropped_off", "picked_up", "in_hub", "in_packing_list"].includes(substatus)) return "shipped";
  if (status === "shipped") return "shipped";
  if (status === "delivered") return "delivered";
  return status || substatus || "unknown";
}
