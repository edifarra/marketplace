// Presentation only: never retrieve images from marketplace APIs or infer
// financial values from legacy/technical zero fields.
type Item = Record<string, any>;
type NetRow = {
  marketplaceCode: string;
  financeConfirmed: boolean;
  numericTotals: { net: number };
  details: Array<{ label: string; value: string }>;
};

export function saleMobileThumbnail(raw: Record<string, unknown>, sku: string, marketplace: string): string | null {
  const payload = (raw.payload || raw) as Item;
  const order = payload.order || {};
  const items = order.order_items || order.item_list || payload.items || payload.data?.items || payload.data?.item_list || [];
  const normalized = sku.trim().toUpperCase();
  if (!normalized || !Array.isArray(items)) return null;
  const source = items.find((item: Item) => String(item?.model_sku || item?.item_sku || item?.sku || item?.item?.seller_sku || item?.item?.seller_custom_field || "").trim().toUpperCase() === normalized);
  if (!source) return null; // No fallback to a different SKU in a package.
  let candidates: unknown[] = [];
  if (marketplace === "shopee") candidates = [source.image_info?.image_url, source.image_info?.image_url_list?.[0]];
  else if (marketplace === "mercado_livre") candidates = [source.item?.secure_thumbnail, source.item?.thumbnail, source.item?.pictures?.[0]?.secure_url, source.item?.pictures?.[0]?.url];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate) continue;
    try {
      const url = new URL(candidate);
      const host = url.hostname.toLowerCase();
      const allowed = marketplace === "shopee" ? host === "shopee.com.br" || host.endsWith(".shopee.com.br") :
        host === "mlstatic.com" || host.endsWith(".mlstatic.com");
      if (!allowed || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) continue;
      url.protocol = "https:";
      return url.href;
    } catch { /* invalid historical snapshot */ }
  }
  return null;
}

export function saleMobileNet(row: NetRow): { kind: "confirmed" | "expected" | "pending"; label: string; value: string } {
  if (row.financeConfirmed && Number.isFinite(row.numericTotals.net)) {
    return {kind:"confirmed",label:"Líquido",value:row.numericTotals.net.toLocaleString("pt-BR",{style:"currency",currency:"BRL"})};
  }
  // Exactly the already validated Shopee escrow preview, not a second formula.
  const preview = row.marketplaceCode === "shopee" ? row.details.find(d => d.label === "Líquido previsto do vendedor (escrow)")?.value : null;
  if (preview && /^-?\s*R\$\s*-?\d/.test(preview)) return {kind:"expected",label:"Líquido previsto",value:preview};
  return {kind:"pending",label:"Líquido",value:"Aguardando conciliação"};
}
