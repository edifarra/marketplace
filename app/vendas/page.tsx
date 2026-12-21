import { confirmedSaleFinance } from "@/lib/mercado-livre-sale-finance";
import { captureShopeeOrderFinance, shopeeFinanceProjection } from "@/lib/shopee-finance.mjs";
import { hasSalePaymentContext, linkedSalePaymentFinance, loadAllSalesRows, loadSalePaymentBatches, type LinkedPaymentFinance } from "@/lib/sales-data";
import { Sidebar } from "../components/sidebar";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { SalesGrid, type SaleGridRow } from "./sales-grid";
import { UpdateSalesButton } from "./update-sales-button";
import { MobileFilterPanel } from "../components/mobile-filter-panel";
import { saleMobileThumbnail } from "@/lib/sales-mobile-presentation";
import { saleListingUrl, saleProductNavigation } from "@/lib/sales-item-navigation";
import { deferredShipping, extractSaleShipping, overduePrintedLabel, saleLabelPrintedAt, saleShippingAction } from "@/lib/sales-fulfillment";
import { groupMercadoLivrePackageRows } from "@/lib/mercado-livre-packages";

export const dynamic = "force-dynamic";
export const revalidate = 0;

type Sale = {
  id: string; marketplace: string; order_id: string; status_original: string | null;
  valor_produtos: number; valor_frete: number; valor_taxas: number; valor_descontos: number; valor_liquido: number;
  data_venda: string | null; shipment_id: string | null; raw_data: Record<string, unknown> | null;
  created_at: string; updated_at: string; status_venda: { internal_status?: string; description?: string } | null;
};

export default async function SalesPage({ searchParams }: { searchParams?: Promise<{ orderId?: string; sku?: string }> }) {
  const urlParams = (await searchParams) ?? {};
  const orderIdFilter = String(urlParams?.orderId || "").trim().toLocaleUpperCase("pt-BR");
  const skuFilter = normalizeSku(urlParams?.sku);
  const db = supabaseAdmin();
  const [sales, items, accounts, products, inventoryAudits] = await Promise.all([
    loadAllSalesRows((from, to) => db.from("venda").select("id,marketplace,order_id,status_original,valor_produtos,valor_frete,valor_taxas,valor_descontos,valor_liquido,data_venda,shipment_id,raw_data,created_at,updated_at,status_venda(internal_status,description)").order("data_venda", { ascending: false, nullsFirst: false }).order("created_at", { ascending: false }).order("id").range(from, to), "venda"),
    loadAllSalesRows((from, to) => db.from("venda_item").select("venda_id,sku,quantidade,valor_unitario,valor_total").order("id").range(from, to), "venda_item"),
    loadAllSalesRows((from, to) => db.from("config_marketplace_accounts").select("id,name,nickname,marketplace,seller_id,account_id,shop_id").order("id").range(from, to), "config_marketplace_accounts"),
    loadAllSalesRows((from, to) => db.from("products").select("id,sku,title,config_brands(name)").order("id").range(from, to), "products"),
    loadAllSalesRows((from, to) => db.from("venda_estoque_auditoria").select("venda_id,sku,status,mensagem,estoque_fisico,estoque_disponivel,reservas_ativas,estoque_disponivel_esperado,checked_at").order("id").range(from, to), "venda_estoque_auditoria")
  ]);
  const salesRows = sales as unknown as Sale[];
  const itemMap = new Map<string, Array<Record<string, unknown>>>();
  for (const item of items) itemMap.set(String(item.venda_id), [...(itemMap.get(String(item.venda_id)) || []), item]);
  const packagesMatchingOrder = new Set<string>();
  const packagesMatchingSku = new Set<string>();
  const matchingSaleIds = new Set<string>();
  if (orderIdFilter || skuFilter) {
    for (const sale of salesRows) {
      const matchesOrder = orderIdFilter && sale.order_id.toLocaleUpperCase("pt-BR").includes(orderIdFilter);
      const matchesSku = skuFilter && itemMap.get(sale.id)?.some(item => normalizeSku(item.sku).includes(skuFilter));
      if (!matchesOrder && !matchesSku) continue;
      const key = salePackageKey(sale);
      if (key) {
        if (matchesOrder) packagesMatchingOrder.add(key);
        if (matchesSku) packagesMatchingSku.add(key);
      }
      else if ((!orderIdFilter || matchesOrder) && (!skuFilter || matchesSku)) matchingSaleIds.add(sale.id);
    }
  }
  const visibleSales = (!orderIdFilter && !skuFilter) ? salesRows : salesRows.filter(sale => {
    if (matchingSaleIds.has(sale.id)) return true;
    const key = salePackageKey(sale);
    return key && (!orderIdFilter || packagesMatchingOrder.has(key)) && (!skuFilter || packagesMatchingSku.has(key));
  });
  const financeIds = visibleSales.filter(sale => {
    const shipping = extractSaleShipping(sale.raw_data || {});
    return hasSalePaymentContext(sale, shipping.logistic?.type ?? shipping.logistic_type);
  }).map(sale => sale.id);
  const payments = await loadSalePaymentBatches(financeIds, (ids, from, to) => db.from("marketplace_payment_finance")
      .select("sale_id,account_id,order_id_official,payment_id,currency,status,approved_at,effective_release_at,transaction_amount,transaction_amount_refunded,net_received_amount,shipping_amount,charges:current_snapshot->charges,shipment_cost_proof:current_snapshot->shipment_cost_proof")
      .in("sale_id", ids).order("account_id").order("payment_id").range(from, to));
  const paymentsBySale = new Map<string, LinkedPaymentFinance[]>();
  for (const payment of payments) {
    const linked = paymentsBySale.get(payment.sale_id);
    if (linked) linked.push(payment);
    else paymentsBySale.set(payment.sale_id, [payment]);
  }
  const shipmentMembers = new Map<string, Array<{sale: Sale; payments: LinkedPaymentFinance[]}>>();
  for (const sale of salesRows) {
    const accountId = sale.raw_data?.marketplace_account_id;
    if (sale.marketplace !== "mercado_livre" || !accountId || !sale.shipment_id) continue;
    const key = `${accountId}:${sale.shipment_id}`;
    const group = shipmentMembers.get(key) ?? [];
    group.push({sale,payments:paymentsBySale.get(sale.id) ?? []});
    shipmentMembers.set(key,group);
  }
  const productTitles = new Map((products || []).map((product) => [normalizeSku(product.sku), String(product.title || "")]));
  const productNavigation = saleProductNavigation(products || []);
  const shippingTodaySales = ((sales || []) as unknown as Sale[])
    .filter(isEffectiveSale)
    .filter((sale) => !deferredShipping(sale) && !overduePrintedLabel(sale) && Boolean(saleShippingAction(sale)))
  const shippingTodayCount = new Set(shippingTodaySales.map(sale => {
    const accountId = String(sale.raw_data?.marketplace_account_id || "");
    return sale.marketplace === "mercado_livre" && sale.shipment_id
      ? `${sale.marketplace}:${accountId}:shipment:${sale.shipment_id}`
      : `${sale.marketplace}:${accountId}:order:${sale.order_id}`;
  })).size;
  const auditMap = new Map<string, Array<Record<string, unknown>>>();
  for (const audit of inventoryAudits || []) auditMap.set(String(audit.venda_id), [...(auditMap.get(String(audit.venda_id)) || []), audit]);
  const sortedSales = visibleSales.sort(compareSales);
  const rows = sortedSales.map((sale): SaleGridRow => {
    const raw = sale.raw_data || {};
    const financial = raw.financial_capture as {state?:string;commercial_net?:number|null} | undefined;
    const confirmedFinancial = confirmedSaleFinance(financial);
    const account = resolveAccount(sale, raw, accounts || []);
    const saleItems = itemMap.get(sale.id) || [];
    const saleAudits = auditMap.get(sale.id) || [];
    const expectedAuditCount = new Set(saleItems.map((item) => normalizeSku(item.sku))).size;
    const auditSucceeded = expectedAuditCount > 0 && saleAudits.length === expectedAuditCount
      && saleAudits.every((audit) => String(audit.status) === "success");
    const sourceTitles = extractSourceTitles(raw);
    const sourceVariations = extractSourceVariations(raw);
    const shipping = extractSaleShipping(raw);
    const paymentFinance = linkedSalePaymentFinance(sale, shipping.logistic?.type ?? shipping.logistic_type, paymentsBySale.get(sale.id) ?? [], shipmentMembers.get(`${raw.marketplace_account_id}:${sale.shipment_id}`));
    const isShopee = sale.marketplace === "shopee";
    let shopee = isShopee ? shopeeFinanceProjection(null) : null;
    if (isShopee) {
      try {
        const order = (raw.payload as Record<string, any> | undefined)?.order;
        shopee = shopeeFinanceProjection(captureShopeeOrderFinance(
          String(raw.marketplace_account_id || ""), sale.order_id, order, raw.shopee_finance));
      } catch { /* Legacy/invalid identity never masquerades as confirmed income. */ }
    }
    const net = paymentFinance?.net ?? (confirmedFinancial ? Number(confirmedFinancial.commercial_net) : null);
    const shopeeMoney = (value: number | null | undefined) => value == null ? "Não informado" : money(value);
    const shippingHistory = extractShippingHistory(raw);
    const deferred = deferredShipping(sale);
    const labelPrinted = Boolean(raw.marketplace_label_printed_at) && saleShippingAction(sale) === "print_label";
    const shippingOverdue = overduePrintedLabel(sale);
    const labelPrintedAt = saleLabelPrintedAt(sale);
    const customer = extractCustomer(raw, sale.marketplace);
    const displayedStatus = labelPrinted
      ? "Etiqueta gerada e Impressa"
      : sale.status_venda?.description || statusLabel(sale.status_venda?.internal_status || sale.status_original);
    return {
      id: sale.id,
      accountId: String(raw.marketplace_account_id || ""),
      packId: salePackId(sale) || null,
      orderIds: [sale.order_id],
      shipmentIds: sale.shipment_id ? [sale.shipment_id] : [],
      numericTotals: {
        products: shopee ? shopee.products ?? 0 : Number(sale.valor_produtos || 0),
        shipping: shopee ? shopee.netShipping ?? 0 : Number(sale.valor_frete || 0),
        fees: shopee ? shopee.fees ?? 0 : Number(sale.valor_taxas || 0),
        discounts: shopee ? shopee.sellerDiscounts ?? 0 : Number(sale.valor_descontos || 0),
        net: shopee ? shopee.net ?? 0 : sale.marketplace === "mercado_livre" ? net ?? 0 : Number(sale.valor_liquido || 0)
      },
      financeConfirmed: shopee ? shopee.confirmed : sale.marketplace !== "mercado_livre" || net !== null,
      date: dateTime(sale.data_venda || sale.created_at),
      marketplaceCode: sale.marketplace,
      marketplace: marketplaceLabel(sale.marketplace),
      nickname: String(raw.marketplace_nickname || account?.nickname || account?.name || "Loja não identificada"),
      totalItems: saleItems.reduce((total, item) => total + Number(item.quantidade || 0), 0),
      inventoryAudit: {
        status: auditSucceeded ? "success" : "error",
        title: auditSucceeded
          ? "Estoque atualizado e conferido com sucesso."
          : saleAudits.find((audit) => String(audit.status) !== "success")?.mensagem
            ? String(saleAudits.find((audit) => String(audit.status) !== "success")?.mensagem)
            : "Auditoria de estoque ausente ou incompleta.",
        items: saleAudits.map((audit) => ({
          sku: String(audit.sku || ""), status: String(audit.status) === "success" ? "success" as const : "error" as const,
          message: String(audit.mensagem || ""), physical: Number(audit.estoque_fisico || 0), available: Number(audit.estoque_disponivel || 0),
          activeReservations: Number(audit.reservas_ativas || 0), expectedAvailable: Number(audit.estoque_disponivel_esperado || 0)
        }))
      },
      value: shopee ? shopeeMoney(shopee.products) : money(sale.valor_produtos),
      status: displayedStatus,
      unpaid: isUnpaidSale(sale),
      shippingOverdue,
      flex: isFlexShipping(shipping),
      shippingAction: deferred ? null : saleShippingAction(sale),
      shippingActionText: deferred?.label || null,
      sortGroup: saleShippingAction(sale) ? 0 : deferred ? 1 : 2,
      shopRank: saleShopRank(sale.marketplace, String(raw.marketplace_nickname || account?.nickname || account?.name || "")),
      saleTimestamp: saleTimestamp(sale),
      deferredTimestamp: deferred?.timestamp || 0,
      details: [
        { label: "Pedido", value: sale.order_id },
        { label: "Status", value: sale.status_original || "Não informado" },
        { label: "Descrição do status", value: displayedStatus },
        ...(labelPrintedAt ? [{ label: "Etiqueta impressa em", value: dateTime(labelPrintedAt.toISOString()) }] : []),
        ...(shopee ? [
          { label: "Valor dos produtos (base disponível)", value: shopeeMoney(shopee.products) },
          { label: "Total pago pelo comprador", value: shopeeMoney(shopee.buyerTotal) },
          { label: "Frete pago pelo comprador", value: shopeeMoney(shopee.buyerShipping) },
          { label: "Cobrança logística líquida Shopee", value: shopeeMoney(shopee.signedLogistics) },
          { label: "Frete líquido do vendedor", value: shopeeMoney(shopee.netShipping) },
          ...(shopee.shippingRebate === null ? [] : [{ label: "Subsídio de frete Shopee (já incluído na cobrança logística líquida)", value: shopeeMoney(shopee.shippingRebate) }]),
          ...(shopee.componentDifference === null || shopee.componentDifference === 0 ? [] : [{ label: "Outros componentes não decompostos no resumo (não somar ao líquido)", value: shopeeMoney(shopee.componentDifference) }]),
          { label: shopee.feeBasis === "net_commission_service" ? "Comissão e serviço líquidos" : shopee.feeBasis === "preview_net_commission_service" ? "Comissão e serviço previstos (escrow)" : "Comissão e serviço nominais", value: shopee.fees === null ? "Não informado" : negativeMoney(shopee.fees) },
          { label: "Descontos do vendedor", value: shopeeMoney(shopee.sellerDiscounts) },
          { label: "Valor esperado da NF-e", value: shopeeMoney(shopee.invoiceValue) },
          { label: "Repasse do escrow", value: shopeeMoney(shopee.released) },
          ...(shopee.expectedNet === null ? [] : [{ label: "Líquido previsto do vendedor (escrow)", value: shopeeMoney(shopee.expectedNet) }]),
          { label: "Líquido confirmado na liquidação", value: shopee.confirmed ? shopeeMoney(shopee.net) : "Aguardando conciliação Shopee" },
          ...(shopee.releaseDate ? [{label: "Liberação no escrow",value: dateTime(shopee.releaseDate)}] : [])
        ] : [
        { label: "Valor dos produtos", value: money(sale.valor_produtos) },
        { label: "Tarifas", value: negativeMoney(sale.valor_taxas) },
        { label: "Frete", value: money(sale.valor_frete) },
        { label: "Descontos", value: money(sale.valor_descontos) },
        { label: "Faturamento (produtos + frete)", value: money(Number(sale.valor_produtos) + Number(sale.valor_frete)) },
        ...(paymentFinance ? [
          { label: paymentFinance.complementaryShippingCost ? "Líquido comercial ajustado" : "Líquido dos pagamentos", value: money(paymentFinance.net) },
          ...(paymentFinance.complementaryShippingCost ? [
            { label: "Ajuste líquido do frete (API de envios)", value: negativeMoney(paymentFinance.complementaryShippingCost) },
            ...(paymentFinance.includedBuyerFreight ? [{ label: "Frete do comprador já incorporado ao líquido do envio", value: money(paymentFinance.includedBuyerFreight) }] : []),
            ...(paymentFinance.separateShippingCredit ? [{ label: "Crédito de frete separado no extrato do envio", value: money(paymentFinance.separateShippingCredit) }] : [])
          ] : []),
          ...(paymentFinance.products === null ? [] : [{ label: "Produtos nos pagamentos", value: money(paymentFinance.products) }]),
          ...(paymentFinance.freight === null ? [] : [{ label: "Frete do comprador nos pagamentos", value: money(paymentFinance.freight) }]),
          ...(paymentFinance.fees === null ? [] : [{ label: "Tarifas dos pagamentos", value: negativeMoney(paymentFinance.fees) }]),
          ...(paymentFinance.logistics === null ? [] : [{ label: paymentFinance.complementaryShippingCost ? "Despesa logística total" : "Despesa logística nos pagamentos", value: negativeMoney(paymentFinance.logistics) }])
        ] : [{ label: sale.marketplace === "mercado_livre" ? confirmedFinancial ? "Líquido comercial (cobranças MP)" : "Líquido comercial" : "Valor líquido", value: sale.marketplace === "mercado_livre" ? confirmedFinancial ? money(Number(confirmedFinancial.commercial_net)) : "Aguardando conciliação" : money(sale.valor_liquido) }]),
        ...(sale.marketplace === "mercado_livre" ? [{ label: "Informação financeira", value: paymentFinance?.complementaryShippingCost ? (paymentFinance.shippingCostConfirmedByStatement ? "Ajuste comercial por envio corroborado pelo extrato. Pagamentos originais preservados; os créditos e débitos individuais permanecem no extrato." : "Custo de envio informado pela API; aguarda confirmação no extrato.") : net !== null ? "Último líquido confirmado no processamento dos pagamentos. Consulte o extrato para conferir as movimentações." : "Aguardando conciliação. Sem líquido confirmado; eventual zero armazenado é apenas técnico." }] : []),
        ]),
        { label: "Última atualização", value: dateTime(sale.updated_at) }
      ],
      customer,
      deliveryCode: sale.shipment_id || "Não informado",
      items: saleItems.map((item) => ({
        sku: String(item.sku || ""),
        description: productTitles.get(normalizeSku(item.sku)) || sourceTitles.get(normalizeSku(item.sku)) || "Descrição não encontrada",
        variations: sourceVariations.get(normalizeSku(item.sku)) || [],
        brand: productNavigation.get(normalizeSku(item.sku))?.brand ?? null,
        productDetailUrl: productNavigation.get(normalizeSku(item.sku))?.productDetailUrl ?? null,
        listingUrl: saleListingUrl(raw, String(item.sku || ""), sale.marketplace, account),
        quantity: Number(item.quantidade || 0),
        unitValue: money(Number(item.valor_unitario || 0)),
        totalValue: money(Number(item.valor_total || 0)),
        imageUrl: `/api/vendas/${sale.id}/imagem?sku=${encodeURIComponent(String(item.sku || ""))}`,
        mobileThumbnailUrl: saleMobileThumbnail(raw, String(item.sku || ""), sale.marketplace)
      })),
      shippingHistory
    };
  });
  const groupedRows = groupMercadoLivrePackageRows(rows, money);
  const filteredRows = groupedRows
    .filter(row => !orderIdFilter || row.orderIds.some(orderId => orderId.toLocaleUpperCase("pt-BR").includes(orderIdFilter)))
    .filter(row => !skuFilter || row.items.some(item => normalizeSku(item.sku).includes(skuFilter)));
  filteredRows.sort(compareSaleRows);
  const packageCount = new Set(filteredRows.filter(row => row.packId).map(row => `${row.accountId}:${row.packId}`)).size;
  const orderCount = filteredRows.reduce((sum, row) => sum + row.orderIds.length, 0);
  const productCount = filteredRows.reduce((sum, row) => sum + row.totalItems, 0);
  const shipmentCount = new Set(filteredRows.flatMap(row => row.shipmentIds.length
    ? row.shipmentIds.map(id => `${row.marketplaceCode}:${row.accountId}:${id}`)
    : row.orderIds.map(id => `${row.marketplaceCode}:${row.accountId}:order:${id}`))).size;

  return <main className="shell"><Sidebar /><section className="main sales-page">
    <div className="topbar sales-topbar">
      <div><h1>Vendas</h1><div className="subtitle">Vendas efetivas recebidas dos marketplaces e seus status mais recentes.</div></div>
      <div className="sales-topbar-actions">
        <div className="sales-today-count" aria-label="Quantidade de envios para hoje"><strong>{shippingTodayCount}</strong><span>Quantidade de Envios para Hoje</span></div>
        <UpdateSalesButton />
      </div>
    </div>
    <MobileFilterPanel id="sales-filter-form" activeCount={Number(Boolean(orderIdFilter))+Number(Boolean(skuFilter))} className="sales-filter-card">
      <form action="/vendas" method="get">
        <div className="table-toolbar">
          <div className="mobile-filter-desktop-heading"><h2>Filtros</h2><div className="muted">Localize uma venda pelo pedido, pelo SKU ou pelos dois campos.</div></div>
          <div className="row-actions"><button className="secondary" type="submit">Aplicar</button><a className="secondary link-button" href="/vendas">Limpar filtros</a></div>
        </div>
        <div className="form-grid">
          <label>ID do Pedido<input name="orderId" placeholder="Ex.: 260803B7UJXWWW" defaultValue={urlParams?.orderId || ""} /></label>
          <label>SKU do Produto<input name="sku" placeholder="Ex.: 345TC" defaultValue={urlParams?.sku || ""} /></label>
        </div>
      </form>
    </MobileFilterPanel>
    <section className="section card sales-list-card"><div className="table-toolbar sales-list-heading"><div><h2>Vendas dos Marketplaces</h2><div className="muted sales-list-desktop-count">{filteredRows.length} linhas comerciais · {packageCount} pacotes · {orderCount} pedidos · {productCount} produtos · {shipmentCount} envios. Clique para visualizar os pedidos e itens.</div><div className="muted sales-list-mobile-count">{filteredRows.length.toLocaleString("pt-BR")} vendas · {productCount.toLocaleString("pt-BR")} itens</div></div></div><SalesGrid rows={filteredRows} /></section>
  </section></main>;
}

function extractSourceTitles(raw: Record<string, unknown>) {
  const payload = (raw.payload || raw) as Record<string, any>;
  const orderItems = payload?.order?.order_items || payload?.order?.item_list || payload?.data?.items || payload?.data?.item_list || payload?.items || [];
  const titles = new Map<string, string>();
  for (const item of Array.isArray(orderItems) ? orderItems : []) {
    const sku = item?.item?.seller_sku || item?.item?.seller_custom_field || item?.model_sku || item?.item_sku || item?.sku;
    const title = item?.item?.title || item?.model_name || item?.item_name || item?.name || item?.title;
    if (sku && title) titles.set(normalizeSku(sku), String(title));
  }
  return titles;
}

function extractSourceVariations(raw: Record<string, unknown>) {
  const payload = (raw.payload || raw) as Record<string, any>;
  const orderItems = payload?.order?.order_items || payload?.order?.item_list || payload?.data?.items || payload?.data?.item_list || payload?.items || [];
  const variations = new Map<string, string[]>();
  for (const item of Array.isArray(orderItems) ? orderItems : []) {
    const sku = item?.item?.seller_sku || item?.item?.seller_custom_field || item?.model_sku || item?.item_sku || item?.sku;
    if (!sku) continue;
    const attributes = item?.item?.variation_attributes || item?.variation_attributes || item?.variation?.attributes || [];
    const values = (Array.isArray(attributes) ? attributes : []).map((attribute: Record<string, any>) => {
      const name = attribute.name || attribute.id || "Variação";
      const value = attribute.value_name || attribute.value || attribute.value_id;
      return value ? `${name}: ${value}` : "";
    }).filter(Boolean);
    const modelName = String(item?.model_name || "").trim();
    if (values.length === 0 && modelName && !/^(default|padrão)$/i.test(modelName)) values.push(`Variação: ${modelName}`);
    variations.set(normalizeSku(sku), [...new Set(values)]);
  }
  return variations;
}

function extractCustomer(raw: Record<string, unknown>, marketplace: string) {
  const payload = (raw.payload || raw) as Record<string, any>;
  const order = payload.order || {};
  const address = order.recipient_address || payload.shipment?.receiver_address || order.shipping?.receiver_address || {};
  const buyer = order.buyer || {};
  const name = marketplace === "shopee"
    ? firstText(order.buyer_username, order.buyer_user_name, buyer.username, address.name)
    : firstText(
      address.name,
      address.receiver_name,
      [buyer.first_name, buyer.last_name].filter(Boolean).join(" "),
      buyer.nickname
    );
  return { name: name || "Não informado pelo marketplace" };
}

function firstText(...values: unknown[]) {
  return values.map((value) => typeof value === "string" || typeof value === "number" ? String(value).trim() : "").find(Boolean) || "";
}

function salePackId(sale: Sale) {
  if (sale.marketplace !== "mercado_livre") return "";
  const raw = sale.raw_data || {};
  return firstText((raw.payload as Record<string, any> | undefined)?.order?.pack_id,
    (raw.sale_identifiers as any)?.identifiers?.find((identifier: any) => identifier.identifierType === "PACK_ID")?.identifierValue);
}

function salePackageKey(sale: Sale) {
  const accountId = sale.raw_data?.marketplace_account_id;
  const packId = salePackId(sale);
  return accountId && packId ? `${accountId}\u0000${packId}` : "";
}

function normalizeSku(value: unknown) {
  return String(value || "").trim().toLocaleUpperCase("pt-BR");
}

function resolveAccount(sale: Sale, raw: Record<string, unknown>, accounts: Array<Record<string, unknown>>) {
  const accountId = String(raw.marketplace_account_id || "");
  if (accountId) return accounts.find((account) => String(account.id) === accountId);
  const payload = (raw.payload || raw) as Record<string, any>;
  const externalId = String(payload?.notification?.user_id || payload?.shop_id || payload?.data?.shop_id || "");
  const candidates = accounts.filter((account) => account.marketplace === sale.marketplace);
  return candidates.find((account) => [account.seller_id, account.account_id, account.shop_id].some((id) => String(id || "") === externalId)) || (candidates.length === 1 ? candidates[0] : undefined);
}
function isFlexShipping(shipping: Record<string, any>) {
  return shipping.logistic_type === "self_service"
    || shipping.logistic?.type === "self_service"
    || shipping.shipping_mode === "flex"
    || shipping.tags?.includes?.("flex");
}
function compareSales(left: Sale, right: Sale) {
  const leftDeferred = deferredShipping(left);
  const rightDeferred = deferredShipping(right);
  const leftGroup = leftDeferred ? 0 : saleShippingAction(left) ? 1 : 2;
  const rightGroup = rightDeferred ? 0 : saleShippingAction(right) ? 1 : 2;
  if (leftGroup !== rightGroup) return leftGroup - rightGroup;
  if (leftDeferred && rightDeferred && leftDeferred.timestamp !== rightDeferred.timestamp) {
    return rightDeferred.timestamp - leftDeferred.timestamp;
  }
  return saleTimestamp(right) - saleTimestamp(left);
}
function compareSaleRows(left: SaleGridRow, right: SaleGridRow) {
  if (left.sortGroup !== right.sortGroup) return left.sortGroup - right.sortGroup;
  if (left.sortGroup === 0) {
    if (left.shopRank !== right.shopRank) return left.shopRank - right.shopRank;
    if (left.flex !== right.flex) return left.flex ? -1 : 1;
    return left.saleTimestamp - right.saleTimestamp;
  }
  if (left.sortGroup === 1 && left.deferredTimestamp !== right.deferredTimestamp) {
    return left.deferredTimestamp - right.deferredTimestamp;
  }
  return right.saleTimestamp - left.saleTimestamp;
}
function saleShopRank(marketplace: string, nickname: string) {
  const name = nickname.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const compact = name.replace(/[^a-z0-9]/g, "");
  if (marketplace === "mercado_livre") {
    if (compact.includes("desouzamedeiros")) return 0;
    if (compact.includes("edimedeiros")) return 1;
    return 8;
  }
  if (marketplace === "shopee") {
    if (compact === "spgi" || compact.includes("giseli")) return 2;
    if (compact === "sped" || compact.includes("edivaldo")) return 3;
    return 9;
  }
  return 9;
}
function saleTimestamp(sale: Sale) {
  const value = new Date(sale.data_venda || sale.created_at).getTime();
  return Number.isFinite(value) ? value : 0;
}
function extractShippingHistory(raw: Record<string, unknown>) {
  const payload = (raw.payload || raw) as Record<string, any>;
  const history = Array.isArray(payload.shipmentHistory)
    ? payload.shipmentHistory
    : Array.isArray(payload.shopeeHistory) ? payload.shopeeHistory : [];
  return [...history]
    .sort((a: Record<string, any>, b: Record<string, any>) => new Date(String(a.date || "")).getTime() - new Date(String(b.date || "")).getTime())
    .map((event: Record<string, any>) => ({
      date: dateTime(String(event.date || "")),
      status: shippingStatusLabel(String(event.status || ""), String(event.substatus || "")),
      description: event.description && event.source === "shopee_tracking"
        ? String(event.description)
        : shippingEventDescription(String(event.status || ""), String(event.substatus || ""))
    }));
}
function shippingStatusLabel(status: string, substatus: string) {
  const normalized = String(substatus || status).toUpperCase();
  const shopee: Record<string, string> = {
    LOGISTICS_NOT_START: "Aguardando início", LOGISTICS_READY: "Pronto para envio",
    LOGISTICS_REQUEST_CREATED: "Coleta solicitada", LOGISTICS_PICKUP_PENDING: "Aguardando coleta",
    LOGISTICS_PICKUP_RETRY: "Nova tentativa de coleta", LOGISTICS_PICKUP_DONE: "Coletado",
    LOGISTICS_PICKUP_FAILED: "Falha na coleta", LOGISTICS_PARCEL_RECEIVED: "Recebido pela transportadora",
    LOGISTICS_TRANSPORTING: "Em trânsito", LOGISTICS_DELIVERING: "Saiu para entrega",
    LOGISTICS_DELIVERY_DONE: "Entregue", LOGISTICS_DELIVERY_FAILED: "Falha na entrega",
    LOGISTICS_REQUEST_CANCELED: "Envio cancelado", LOGISTICS_COD_REJECTED: "Pagamento recusado",
    LOGISTICS_LOST: "Pacote extraviado", LOGISTICS_INVALID: "Envio inválido", LOGISTICS_UNKNOWN: "Situação desconhecida"
  };
  if (shopee[normalized]) return shopee[normalized];
  if (status === "delivered") return "Entregue";
  if (substatus === "out_for_delivery" || substatus === "first_visit") return "Última etapa";
  if (status === "shipped" || ["picked_up", "in_hub", "dropped_off"].includes(substatus)) return "A caminho";
  if (status === "ready_to_ship") return "A enviar";
  if (status === "handling") return "Em preparação";
  return statusLabel(substatus || status);
}
function shippingEventDescription(status: string, substatus: string) {
  const descriptions: Record<string, string> = {
    handling: "Estamos preparando o pacote.",
    ready_to_print: "A etiqueta está pronta para impressão.",
    invoice_pending: "Aguardando documentação fiscal.",
    printed: "A etiqueta de envio foi impressa.",
    waiting_for_carrier_authorization: "Aguardando autorização da transportadora.",
    dropped_off: "Você enviou o pacote.",
    picked_up: "A transportadora coletou o pacote.",
    in_hub: "O pacote entrou no centro de distribuição.",
    in_packing_list: "O pacote está sendo preparado no centro de distribuição.",
    shipped: "O pacote está a caminho.",
    first_visit: "O pacote chegou à última etapa do percurso.",
    out_for_delivery: "O pacote saiu para entrega.",
    delivered: "Entregamos o pacote."
  };
  const shopeeDescriptions: Record<string, string> = {
    LOGISTICS_NOT_START: "Aguardando o início do processo logístico.", LOGISTICS_READY: "O pacote está pronto para envio.",
    LOGISTICS_REQUEST_CREATED: "A solicitação de coleta foi criada.", LOGISTICS_PICKUP_PENDING: "A transportadora ainda fará a coleta.",
    LOGISTICS_PICKUP_RETRY: "A transportadora fará uma nova tentativa de coleta.", LOGISTICS_PICKUP_DONE: "A transportadora coletou o pacote.",
    LOGISTICS_PICKUP_FAILED: "A tentativa de coleta não foi concluída.", LOGISTICS_PARCEL_RECEIVED: "A transportadora recebeu o pacote.",
    LOGISTICS_TRANSPORTING: "O pacote está em trânsito.", LOGISTICS_DELIVERING: "O pacote saiu para entrega.",
    LOGISTICS_DELIVERY_DONE: "O pacote foi entregue.", LOGISTICS_DELIVERY_FAILED: "A tentativa de entrega não foi concluída.",
    LOGISTICS_REQUEST_CANCELED: "O envio foi cancelado.", LOGISTICS_COD_REJECTED: "O pagamento na entrega foi recusado.",
    LOGISTICS_LOST: "A transportadora informou o extravio do pacote.", LOGISTICS_INVALID: "A situação logística foi marcada como inválida.",
    LOGISTICS_UNKNOWN: "A Shopee não detalhou a situação logística."
  };
  const normalized = String(substatus || status).toUpperCase();
  if (shopeeDescriptions[normalized]) return shopeeDescriptions[normalized];
  return descriptions[substatus] || descriptions[status] || String(substatus || status).replaceAll("_", " ");
}
function marketplaceLabel(value: string) { return value === "mercado_livre" ? "Mercado Livre" : value === "shopee" ? "Shopee" : value; }
function money(value: number) { return Number(value || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" }); }
function negativeMoney(value: number) { return value ? `-${money(Math.abs(Number(value)))}` : money(0); }
function dateTime(value: string) { return new Date(value).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "medium" }); }
function statusLabel(value: string | null | undefined) {
  const normalized = String(value || "unknown").toLowerCase();
  const labels: Record<string, string> = {
    confirmed: "A enviar", ready_to_ship: "A enviar", handling: "A enviar", shipped: "A caminho",
    shipped_to_return: "Enviado", in_transit: "A caminho", out_for_delivery: "Saiu para entrega",
    delivered: "Entregue", completed: "Concluída", paid: "Pago", payment_required: "Aguardando pagamento",
    payment_in_process: "Pagamento em processamento", unpaid: "Aguardando pagamento",
    cancelled: "Cancelada", refunded: "Reembolsada", to_return: "Devolução solicitada",
    criada: "Criada", nao_paga: "Aguardando pagamento", pagamento_em_processamento: "Pagamento em processamento",
    paga: "Paga", pronta_para_envio: "Pronta para envio", a_caminho: "A caminho",
    saiu_para_entrega: "Saiu para entrega", entregue: "Entregue", reembolsada: "Reembolsada",
    aguardando_pagamento: "Aguardando pagamento",
    enviada: "Enviada", concluida: "Concluída", cancelada: "Cancelada",
    devolucao_solicitada: "Devolução solicitada", cancelamento_solicitado: "Cancelamento solicitado"
  };
  return labels[normalized] || String(value || "Não informado").replaceAll("_", " ");
}

function isUnpaidSale(sale: Sale) {
  const status = String(sale.status_venda?.internal_status || sale.status_original || "").toLowerCase();
  return ["aguardando_pagamento", "nao_paga", "payment_required", "payment_in_process", "unpaid"].includes(status);
}

function isEffectiveSale(sale: Sale) {
  return !/(^pending$|payment_required|payment_in_process|unpaid|nao_paga|aguardando.*pagamento|cancel|refund|reembols|not_delivered)/i
    .test(String(sale.status_original || ""));
}
