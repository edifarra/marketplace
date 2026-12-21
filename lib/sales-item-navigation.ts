// Navigation from the local catalog and the original sale snapshot only.
// Never search for a listing by SKU across accounts.
type Row = Record<string, unknown>;
const skuKey = (value: unknown) => String(value ?? "").trim().toLocaleUpperCase("pt-BR");
const record = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const digits = (value: unknown) => {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : text(value);
  return /^[1-9]\d{0,29}$/.test(id) ? id : null;
};

export function saleProductNavigation(products: Row[]) {
  const result = new Map<string, { brand: string | null; productDetailUrl: string | null } | null>();
  for (const product of products) {
    const sku = skuKey(product.sku);
    if (!sku) continue;
    if (result.has(sku)) {
      result.set(sku, null); // A normalized collision must not choose an arbitrary product.
      continue;
    }
    const id = text(product.id);
    const relationship = product.config_brands;
    const brand = text(record(Array.isArray(relationship) && relationship.length === 1 ? relationship[0] : relationship).name);
    result.set(sku, {
      brand: brand || null,
      productDetailUrl: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? "/produtos/" + id : null
    });
  }
  return result;
}

export function saleListingUrl(raw: Row, sku: string, marketplace: string, account?: Row): string | null {
  const normalized = skuKey(sku);
  if (!normalized || !["mercado_livre", "shopee"].includes(marketplace)) return null;
  const payload = record(raw.payload || raw), order = record(payload.order), data = record(payload.data);
  const items = marketplace === "mercado_livre"
    ? order.order_items ?? data.items ?? payload.items
    : order.item_list ?? data.item_list ?? data.items ?? payload.items;
  if (!Array.isArray(items)) return null;

  let shopId: string | null = null;
  if (marketplace === "shopee") {
    const explicit = [payload.shop_id, data.shop_id, order.shop_id, record(payload.notification).shop_id].filter(v => v != null && v !== "");
    const ids = explicit.map(digits);
    if (ids.some(id => !id) || new Set(ids).size > 1) return null;
    const exactAccount = account?.marketplace === "shopee" && text(raw.marketplace_account_id) !== "" && raw.marketplace_account_id === account.id;
    const accountShop = exactAccount ? digits(account?.shop_id) : null;
    if (ids[0] && accountShop && ids[0] !== accountShop) return null;
    shopId = ids[0] || accountShop;
    if (!shopId) return null;
  }

  const urls = new Set<string>();
  for (const entry of items) {
    const item = record(entry), ml = record(item.item);
    const sourceSku = marketplace === "mercado_livre" ? ml.seller_sku || ml.seller_custom_field : item.model_sku || item.item_sku || item.sku;
    if (skuKey(sourceSku) !== normalized) continue;
    if (marketplace === "mercado_livre") {
      const id = /^MLB-?([1-9]\d{0,29})$/i.exec(text(ml.id))?.[1];
      if (!id) return null;
      urls.add("https://produto.mercadolivre.com.br/MLB-" + id + "-_JM");
    } else {
      const id = digits(item.item_id);
      if (!id) return null;
      urls.add("https://shopee.com.br/product/" + shopId + "/" + id);
    }
  }
  return urls.size === 1 ? [...urls][0] : null;
}
