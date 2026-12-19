export function collectMercadoLivreShipmentOrderIds(input: {
  shipment?: Record<string, any> | null;
  shipmentItems?: Array<Record<string, any>> | null;
  savedOrderIds?: string[] | null;
  pack?: Record<string, any> | null;
}) {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    const id = String(value || "").trim();
    if (/^\d+$/.test(id)) ids.add(id);
  };
  const shipment = input.shipment || {};
  add(shipment.order_id);
  add(shipment.order?.id);
  for (const order of Array.isArray(shipment.orders) ? shipment.orders : []) add(order?.id || order?.order_id);
  for (const item of input.shipmentItems || []) add(item?.order_id || item?.order?.id);
  for (const id of input.savedOrderIds || []) add(id);
  for (const order of Array.isArray(input.pack?.orders) ? input.pack!.orders : []) add(order?.id || order?.order_id);
  return [...ids];
}

export function isMercadoLivreOrderEligibleForShipment(
  order: Record<string, any>, shipmentId: string, expectedSellerId: string
) {
  const sellerId = String(order.seller?.id || order.seller_id || "");
  return Boolean(expectedSellerId && sellerId === expectedSellerId && String(order.shipping?.id || "") === shipmentId);
}

export type MercadoLivrePackageRow<T> = T & {
  id: string;
  marketplaceCode: string;
  status: string;
  accountId: string;
  packId: string | null;
  orderIds: string[];
  shipmentIds: string[];
  numericTotals: { products: number; shipping: number; fees: number; discounts: number; net: number };
  financeConfirmed: boolean;
  items: Array<any>;
  inventoryAudit: { status: "success" | "error"; title: string; items: Array<any> };
  details: Array<{ label: string; value: string }>;
  shippingHistory: Array<any>;
  totalItems: number;
  value: string;
  deliveryCode: string;
  flex: boolean;
  shippingAction: string | null;
  shippingActionText: string | null;
  sortGroup: number;
  saleTimestamp: number;
  deferredTimestamp: number;
};

export function groupMercadoLivrePackageRows<T extends MercadoLivrePackageRow<unknown>>(rows: T[], formatMoney: (value: number) => string): T[] {
  const groups = new Map<string, T[]>();
  const output: T[] = [];
  for (const row of rows) {
    if (row.marketplaceCode !== "mercado_livre" || !row.packId || !row.accountId) {
      output.push(row);
      continue;
    }
    const key = `${row.accountId}\u0000${row.packId}`;
    groups.set(key, [...(groups.get(key) || []), row]);
  }
  for (const [key, group] of groups) {
    if (group.length === 1) {
      output.push(group[0]);
      continue;
    }
    const base = group[0];
    const orderIds = [...new Set(group.flatMap(row => row.orderIds))].sort();
    const shipmentIds = [...new Set(group.flatMap(row => row.shipmentIds).filter(Boolean))].sort();
    const totals = group.reduce((sum, row) => ({
      products: sum.products + row.numericTotals.products,
      shipping: sum.shipping + row.numericTotals.shipping,
      fees: sum.fees + row.numericTotals.fees,
      discounts: sum.discounts + row.numericTotals.discounts,
      net: sum.net + row.numericTotals.net
    }), { products: 0, shipping: 0, fees: 0, discounts: 0, net: 0 });
    const statusDetails = group.flatMap(row => row.details.filter(detail => detail.label === "Descri\u00e7\u00e3o do status")
      .map(detail => `${row.orderIds.join(", ")}: ${detail.value}`));
    const details = base.details.filter(detail => ![
      "Pedido", "PACK_ID", "Pedidos (ORDER_IDs)", "Status dos pedidos", "Valor dos produtos", "Tarifas", "Frete", "Descontos",
      "Faturamento (produtos + frete)", "L\u00edquido comercial (cobran\u00e7as MP)", "L\u00edquido comercial", "Valor l\u00edquido",
      "Líquido dos pagamentos", "Líquido comercial ajustado", "Ajuste líquido do frete (API de envios)", "Frete do comprador já incorporado ao líquido do envio", "Crédito de frete separado no extrato do envio", "Produtos nos pagamentos", "Frete do comprador nos pagamentos",
      "Tarifas dos pagamentos", "Despesa logística nos pagamentos", "Despesa logística total", "Informação financeira"
    ].includes(detail.label));
    details.unshift(
      { label: "PACK_ID", value: base.packId! },
      { label: "Pedidos (ORDER_IDs)", value: orderIds.join(", ") },
      { label: "Status dos pedidos", value: statusDetails.join(" | ") },
      { label: "Valor dos produtos", value: formatMoney(totals.products) },
      { label: "Tarifas", value: formatMoney(-totals.fees) },
      { label: "Frete", value: formatMoney(totals.shipping) },
      { label: "Descontos", value: formatMoney(totals.discounts) },
      { label: "Faturamento (produtos + frete)", value: formatMoney(totals.products + totals.shipping) },
      { label: group.some(row => row.details.some(detail => detail.label==="Líquido comercial ajustado")) ? "Líquido comercial ajustado" : "Líquido dos pagamentos", value: group.every(row => row.financeConfirmed)
        ? formatMoney(totals.net)
        : `Aguardando concilia\u00e7\u00e3o (${group.filter(row => row.financeConfirmed).length} de ${group.length} pedidos confirmados)` }
    );
    const auditItems = group.flatMap(row => row.inventoryAudit.items);
    const statuses = new Set(group.map(row => row.status));
    const history = new Map<string, any>();
    for (const row of group) for (const event of row.shippingHistory) history.set(`${event.date}|${event.status}|${event.description}`, event);
    const actions = new Set(group.map(row => row.shippingAction).filter(Boolean));
    const merged = {
      ...base,
      id: base.id,
      packId: base.packId,
      orderIds,
      shipmentIds,
      totalItems: group.reduce((sum, row) => sum + row.totalItems, 0),
      numericTotals: totals,
      financeConfirmed: group.every(row => row.financeConfirmed),
      value: formatMoney(totals.products),
      status: statuses.size === 1 ? base.status : "Status individual por pedido",
      deliveryCode: shipmentIds.join(", ") || "N\u00e3o informado",
      items: group.flatMap(row => row.items),
      inventoryAudit: {
        status: group.every(row => row.inventoryAudit.status === "success") ? "success" as const : "error" as const,
        title: "Auditoria individual por pedido e SKU.",
        items: auditItems
      },
      details,
      shippingHistory: [...history.values()],
      flex: group.some(row => row.flex),
      shippingAction: actions.size === 1 && actions.has("print_label") ? "print_label" : null,
      shippingActionText: actions.size === 1 && actions.has("print_label") && shipmentIds.length > 1 ? "Imprimir uma etiqueta por envio" : actions.size === 1 ? base.shippingActionText : null,
      sortGroup: Math.min(...group.map(row => row.sortGroup)),
      saleTimestamp: Math.min(...group.map(row => row.saleTimestamp)),
      deferredTimestamp: Math.min(...group.map(row => row.deferredTimestamp))
    } as T;
    output.push(merged);
    void key;
  }
  return output;
}
