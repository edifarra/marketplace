import { getValidMercadoLivreAccessToken, type MarketplaceAccountConfig } from "./mercado-livre";

const API = "https://api.mercadolibre.com";

export class MercadoLivreFiscalHttpError extends Error {
  constructor(readonly status: number) {
    super("Falha na consulta fiscal Mercado Livre (HTTP " + status + ").");
    this.name = "MercadoLivreFiscalHttpError";
  }
}

type FiscalAccount = Pick<MarketplaceAccountConfig, "name" | "marketplace" | "active" | "seller_id" | "account_id">;

export function isMlMeiAccountName(name: unknown): boolean {
  return String(name || "").trim().toUpperCase().replace(/\s+/g, "-") === "ML-MEI";
}

export function meiFiscalSeller(account: FiscalAccount): string {
  const seller = String(account.seller_id || account.account_id || "");
  if (account.marketplace !== "mercado_livre" || !account.active || !isMlMeiAccountName(account.name) || !/^\d+$/.test(seller)) {
    throw new Error("Integração fiscal restrita à conta operacional ML-MEI.");
  }
  return seller;
}

function numericId(value: string): string {
  if (!/^\d+$/.test(value)) throw new Error("Identificador fiscal inválido.");
  return value;
}

function listingId(value: string): string {
  if (!/^MLB\d+$/.test(value)) throw new Error("Identificador de anúncio inválido.");
  return value;
}

export function fiscalSkuPath(sku: string): string {
  if (!sku.trim() || sku.length > 255 || sku === "." || sku === "..") throw new Error("SKU fiscal inválido.");
  return "/items/fiscal_information/" + encodeURIComponent(sku);
}

export function createMercadoLivreFiscalReader(
  account: FiscalAccount,
  accessToken: () => Promise<string>,
  request: typeof fetch = fetch
) {
  const seller = meiFiscalSeller(account);

  async function get(path: string): Promise<unknown> {
    const token = await accessToken();
    const response = await request(API + path, {
      method: "GET",
      headers: { authorization: "Bearer " + token, accept: "application/json" },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new MercadoLivreFiscalHttpError(response.status);
    return response.json();
  }

  return {
    getSku: (sku: string) => get(fiscalSkuPath(sku)),
    getListingFiscal: (itemId: string) => get("/items/" + listingId(itemId) + "/fiscal_information/detail"),
    getListingReadiness: (itemId: string, variationId?: string) =>
      get("/can_invoice/items/" + listingId(itemId) + (variationId ? "/variations/" + numericId(variationId) : "")),
    getInvoiceByOrder: (orderId: string) => get("/users/" + seller + "/invoices/orders/" + numericId(orderId)),
    getInvoiceByShipment: (shipmentId: string) => get("/users/" + seller + "/invoices/shipments/" + numericId(shipmentId)),
    getShippingPreferences: () => get("/users/" + seller + "/shipping_preferences")
  };
}

export function mercadoLivreFiscalReader(account: MarketplaceAccountConfig) {
  return createMercadoLivreFiscalReader(account, () => getValidMercadoLivreAccessToken(account));
}
