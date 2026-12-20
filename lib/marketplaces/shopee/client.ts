import { createShopeeSignature } from "./signature";
import { normalizeShopeePhilcoPayload } from "../../shopee-philco-text";
import { buildShopeeStockPayload } from "../../marketplace-stock-payloads";

const DEFAULT_SHOPEE_BASE_URL = "https://partner.shopeemobile.com";

type ShopeeClientOptions = {
  partnerId: string;
  partnerKey: string;
  redirectUri: string;
  baseUrl?: string | null;
};

type ShopeeRequestOptions = {
  accessToken?: string | null;
  shopId?: string | number | null;
  method?: "GET" | "POST";
  body?: Record<string, unknown>;
  rawBody?: string;
  signal?: AbortSignal;
  query?: Record<string, string | number | null | undefined>;
};

export type ShopeeTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expire_in?: number;
  shop_id?: number;
  merchant_id?: number;
  request_id?: string;
  error?: string;
  message?: string;
  [key: string]: unknown;
};

export class ShopeeClient {
  private partnerId: string;
  private partnerKey: string;
  private redirectUri: string;
  private baseUrl: string;

  constructor(options: ShopeeClientOptions) {
    this.partnerId = options.partnerId;
    this.partnerKey = options.partnerKey;
    this.redirectUri = options.redirectUri;
    this.baseUrl = (options.baseUrl || DEFAULT_SHOPEE_BASE_URL).replace(/\/+$/, "");
  }

  buildAuthorizationUrl() {
    const path = "/api/v2/shop/auth_partner";
    const timestamp = currentTimestamp();
    const params = new URLSearchParams({
      partner_id: this.partnerId,
      timestamp: String(timestamp),
      sign: this.sign(path, timestamp),
      redirect: this.redirectUri
    });

    return `${this.baseUrl}${path}?${params.toString()}`;
  }

  async exchangeCodeForToken(code: string, shopId: string | number): Promise<ShopeeTokenResponse> {
    return this.signedRequest<ShopeeTokenResponse>("/api/v2/auth/token/get", {
      method: "POST",
      body: {
        code,
        shop_id: Number(shopId),
        partner_id: Number(this.partnerId)
      }
    });
  }

  async refreshAccessToken(refreshToken: string, shopId: string | number): Promise<ShopeeTokenResponse> {
    return this.signedRequest<ShopeeTokenResponse>("/api/v2/auth/access_token/get", {
      method: "POST",
      body: {
        refresh_token: refreshToken,
        shop_id: Number(shopId),
        partner_id: Number(this.partnerId)
      }
    });
  }

  async getShopInfo(accessToken: string, shopId: string | number) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/shop/get_shop_info", {
      accessToken,
      shopId
    });
  }

  async getReturnDetail(accessToken: string, shopId: string | number, returnSn: string) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/returns/get_return_detail", {
      accessToken, shopId, query: { return_sn: returnSn }, signal: AbortSignal.timeout(20_000)
    });
  }

  async getOrderList(
    accessToken: string,
    shopId: string | number,
    timeFrom: number,
    timeTo: number,
    cursor = "",
    pageSize = 50
  ) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/order/get_order_list", {
      accessToken,
      shopId,
      query: {
        time_range_field: "update_time",
        time_from: timeFrom,
        time_to: timeTo,
        page_size: Math.min(Math.max(pageSize, 1), 100),
        ...(cursor ? { cursor } : {})
      }
    });
  }

  async getOrderDetails(accessToken: string, shopId: string | number, orderSns: string[]) {
    // Enable only after both Brazilian shops have accepted the new optional field.
    const invoiceEnabled = process.env.SHOPEE_INVOICE_VALUES_ENABLED === "1";
    return this.signedRequest<Record<string, unknown>>("/api/v2/order/get_order_detail", {
      accessToken,
      shopId,
      query: {
        order_sn_list: orderSns.join(","),
        ...(invoiceEnabled ? { request_order_status_pending: "true" } : {}),
        response_optional_fields: [
          "item_list", "total_amount", "actual_shipping_fee", "actual_shipping_fee_confirmed", "pay_time",
          "package_list", "create_time", "update_time", "buyer_username",
          "recipient_address", ...(invoiceEnabled ? ["invoice_values"] : [])
        ].join(",")
      }
    });
  }

  async getEscrowDetail(accessToken: string, shopId: string | number, orderSn: string) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/payment/get_escrow_detail", {
      accessToken, shopId, query: { order_sn: orderSn }, signal: AbortSignal.timeout(15000)
    });
  }

  async getProducts(accessToken: string, shopId: string | number, offset = 0, pageSize = 100) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/product/get_item_list", {
      accessToken,
      shopId,
      query: {
        offset,
        page_size: pageSize,
        item_status: "NORMAL"
      }
    });
  }

  async getCategories(accessToken: string, shopId: string | number, language = "pt-br") {
    return this.signedRequest<Record<string, unknown>>("/api/v2/product/get_category", {
      accessToken,
      shopId,
      query: { language }
    });
  }

  async getAttributeTree(accessToken: string, shopId: string | number, categoryIds: Array<string | number>, language = "pt-br") {
    return this.signedRequest<Record<string, unknown>>("/api/v2/product/get_attribute_tree", {
      accessToken,
      shopId,
      query: { category_id_list: categoryIds.map(String).join(","), language }
    });
  }

  async getProductById(accessToken: string, shopId: string | number, itemId: string | number) {
    return this.getProductsByIds(accessToken, shopId, [itemId]);
  }

  async getConversationList(accessToken: string, shopId: string | number, nextTimestampNano = "", pageSize = 50) {
    const newestMessageAnchor = nextTimestampNano || (BigInt(Date.now()) * 1_000_000n).toString();
    return this.signedRequest<Record<string, unknown>>("/api/v2/sellerchat/get_conversation_list", {
      accessToken, shopId,
      query: {
        direction: "older",
        type: "all",
        page_size: Math.min(Math.max(pageSize, 1), 50),
        next_timestamp_nano: newestMessageAnchor
      }
    });
  }

  async getConversation(accessToken: string, shopId: string | number, conversationId: string) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/sellerchat/get_one_conversation", {
      accessToken, shopId, query: { conversation_id: conversationId }
    });
  }

  async getConversationMessages(accessToken: string, shopId: string | number, conversationId: string, offset: number | string = 0, pageSize = 50, signal?: AbortSignal) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/sellerchat/get_message", {
      accessToken, shopId, signal, query: { conversation_id: conversationId, offset, page_size: Math.min(Math.max(pageSize, 1), 50) }
    });
  }

  async deleteConversation(accessToken: string, shopId: string | number, conversationId: string) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/sellerchat/delete_conversation", {
      accessToken, shopId, method: "POST", rawBody: shopeeConversationActionBody(conversationId)
    });
  }

  async readConversation(accessToken: string, shopId: string | number, conversationId: string, lastReadMessageId: string) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/sellerchat/read_conversation", {
      accessToken, shopId, method: "POST", rawBody: shopeeConversationActionBody(conversationId, lastReadMessageId)
    });
  }

  async sendChatText(accessToken: string, shopId: string | number, toId: string, text: string) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/sellerchat/send_message", {
      accessToken, shopId, method: "POST", body: { to_id: Number(toId), message_type: "text", content: { text } }
    });
  }

  async getProductsByIds(accessToken: string, shopId: string | number, itemIds: Array<string | number>) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/product/get_item_base_info", {
      accessToken,
      shopId,
      query: {
        item_id_list: itemIds.map(String).join(",")
      }
    });
  }

  async getStock(accessToken: string, shopId: string | number, itemId: string | number) {
    return this.getProductById(accessToken, shopId, itemId);
  }

  async getModelList(accessToken: string, shopId: string | number, itemId: string | number) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/product/get_model_list", {
      accessToken,
      shopId,
      query: { item_id: String(itemId) }
    });
  }

  async updateStock(accessToken: string, shopId: string | number, itemId: string | number, stock: number, modelIds: Array<string | number> = []) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/product/update_stock", {
      accessToken,
      shopId,
      method: "POST",
      body: buildShopeeStockPayload(itemId, modelIds, stock)
    });
  }

  async createProduct(accessToken: string, shopId: string | number, payload: Record<string, unknown>) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/product/add_item", {
      accessToken,
      shopId,
      method: "POST",
      body: normalizeShopeePhilcoPayload(payload)
    });
  }

  async updateProduct(accessToken: string, shopId: string | number, payload: Record<string, unknown>) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/product/update_item", { accessToken, shopId, method: "POST", body: normalizeShopeePhilcoPayload(payload) });
  }

  async getLogisticsChannels(accessToken: string, shopId: string | number) {
    return this.signedRequest<Record<string, any>>("/api/v2/logistics/get_channel_list", { accessToken, shopId });
  }

  async uploadImageFromUrl(accessToken: string, shopId: string | number, imageUrl: string) {
    const source = await fetch(imageUrl);
    if (!source.ok) throw new Error(`Nao foi possivel baixar a imagem (${source.status}).`);
    const path = "/api/v2/media_space/upload_image";
    const timestamp = currentTimestamp();
    const params = new URLSearchParams({ partner_id: this.partnerId, timestamp: String(timestamp),
      sign: this.sign(path, timestamp, accessToken, shopId), access_token: accessToken, shop_id: String(shopId) });
    const form = new FormData();
    form.append("image", new Blob([await source.arrayBuffer()], { type: source.headers.get("content-type") || "image/jpeg" }), "product.jpg");
    const response = await fetch(`${this.baseUrl}${path}?${params}`, { method: "POST", body: form });
    const json = await response.json().catch(() => ({})) as Record<string, any>;
    if (!response.ok || json.error) throw new Error(`Falha Shopee ${path} (HTTP ${response.status}): ${JSON.stringify(json)}`);
    const imageId = json.response?.image_info?.image_id || json.response?.image_id;
    if (!imageId) throw new Error("Shopee nao retornou o ID da imagem.");
    return String(imageId);
  }

  async updatePrice(accessToken: string, shopId: string | number, itemId: string | number, price: number) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/product/update_price", {
      accessToken,
      shopId,
      method: "POST",
      body: {
        item_id: Number(itemId),
        price_list: [{ original_price: price }]
      }
    });
  }

  async activateProduct(accessToken: string, shopId: string | number, itemId: string | number) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/product/unlist_item", {
      accessToken,
      shopId,
      method: "POST",
      body: {
        item_list: [{ item_id: Number(itemId), unlist: false }]
      }
    });
  }

  async pauseProduct(accessToken: string, shopId: string | number, itemId: string | number) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/product/unlist_item", {
      accessToken,
      shopId,
      method: "POST",
      body: {
        item_list: [{ item_id: Number(itemId), unlist: true }]
      }
    });
  }

  async deleteProduct(accessToken: string, shopId: string | number, itemId: string | number) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/product/delete_item", {
      accessToken,
      shopId,
      method: "POST",
      body: { item_id: Number(itemId) }
    });
  }

  async createShippingDocument(
    accessToken: string,
    shopId: string | number,
    orderSn: string,
    packageNumber: string | null,
    trackingNumber: string
  ) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/logistics/create_shipping_document", {
      accessToken,
      shopId,
      method: "POST",
      body: {
        order_list: [{
          order_sn: orderSn,
          ...(packageNumber ? { package_number: packageNumber } : {}),
          tracking_number: trackingNumber,
          shipping_document_type: "NORMAL_AIR_WAYBILL"
        }]
      }
    });
  }

  async getShippingParameter(accessToken: string, shopId: string | number, orderSn: string) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/logistics/get_shipping_parameter", {
      accessToken,
      shopId,
      query: { order_sn: orderSn }
    });
  }

  async getTrackingNumber(
    accessToken: string,
    shopId: string | number,
    orderSn: string,
    packageNumber?: string | null
  ) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/logistics/get_tracking_number", {
      accessToken,
      shopId,
      query: {
        order_sn: orderSn,
        ...(packageNumber ? { package_number: packageNumber } : {})
      }
    });
  }

  async getTrackingInfo(
    accessToken: string,
    shopId: string | number,
    orderSn: string,
    packageNumber?: string | null
  ) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/logistics/get_tracking_info", {
      accessToken,
      shopId,
      query: {
        order_sn: orderSn,
        ...(packageNumber ? { package_number: packageNumber } : {})
      }
    });
  }

  async shipOrder(
    accessToken: string,
    shopId: string | number,
    orderSn: string,
    packageNumber: string | null | undefined,
    shippingMethod: Record<string, unknown>
  ) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/logistics/ship_order", {
      accessToken,
      shopId,
      method: "POST",
      body: {
        order_sn: orderSn,
        ...(packageNumber ? { package_number: packageNumber } : {}),
        ...shippingMethod
      }
    });
  }

  async getShippingDocumentResult(accessToken: string, shopId: string | number, orderSn: string, packageNumber?: string | null) {
    return this.signedRequest<Record<string, unknown>>("/api/v2/logistics/get_shipping_document_result", {
      accessToken,
      shopId,
      method: "POST",
      body: {
        order_list: [{
          order_sn: orderSn,
          ...(packageNumber ? { package_number: packageNumber } : {}),
          shipping_document_type: "NORMAL_AIR_WAYBILL"
        }]
      }
    });
  }

  async downloadShippingDocument(accessToken: string, shopId: string | number, orderSn: string, packageNumber?: string | null) {
    return this.signedBinaryRequest("/api/v2/logistics/download_shipping_document", {
      accessToken,
      shopId,
      method: "POST",
      body: {
        order_list: [{
          order_sn: orderSn,
          ...(packageNumber ? { package_number: packageNumber } : {})
        }],
        shipping_document_type: "NORMAL_AIR_WAYBILL"
      }
    });
  }

  private async signedRequest<T>(path: string, options: ShopeeRequestOptions = {}): Promise<T> {
    const timestamp = currentTimestamp();
    const params = new URLSearchParams({
      partner_id: this.partnerId,
      timestamp: String(timestamp),
      sign: this.sign(path, timestamp, options.accessToken, options.shopId)
    });

    if (options.accessToken) {
      params.set("access_token", options.accessToken);
    }
    if (options.shopId) {
      params.set("shop_id", String(options.shopId));
    }
    for (const [key, value] of Object.entries(options.query || {})) {
      if (value !== null && value !== undefined) {
        params.set(key, String(value));
      }
    }

    const response = await fetch(`${this.baseUrl}${path}?${params.toString()}`, {
      method: options.method || "GET",
      headers: { "content-type": "application/json" },
      body: options.method === "POST" ? (options.rawBody ?? JSON.stringify(options.body || {})) : undefined,
      signal: options.signal
    });
    const responseText = await response.text();
    let json: Record<string, any> = {};
    try {
      json = responseText ? JSON.parse(responseText) : {};
    } catch {
      json = {};
    }
    if (!response.ok || json.error) {
      const detail = responseText || response.statusText || "resposta vazia";
      throw new Error(`Falha Shopee ${path} (HTTP ${response.status}): ${detail}`);
    }

    return json as T;
  }

  private async signedBinaryRequest(path: string, options: ShopeeRequestOptions = {}) {
    const timestamp = currentTimestamp();
    const params = new URLSearchParams({
      partner_id: this.partnerId,
      timestamp: String(timestamp),
      sign: this.sign(path, timestamp, options.accessToken, options.shopId)
    });
    if (options.accessToken) params.set("access_token", options.accessToken);
    if (options.shopId) params.set("shop_id", String(options.shopId));
    const response = await fetch(`${this.baseUrl}${path}?${params.toString()}`, {
      method: options.method || "GET",
      headers: { "content-type": "application/json" },
      body: options.method === "POST" ? (options.rawBody ?? JSON.stringify(options.body || {})) : undefined,
      cache: "no-store"
    });
    const body = await response.arrayBuffer();
    const contentType = response.headers.get("content-type") || "application/pdf";
    if (!response.ok || /application\/json/i.test(contentType)) {
      const text = new TextDecoder().decode(body);
      let detail = text;
      try {
        const json = JSON.parse(text);
        detail = JSON.stringify(json);
        if (response.ok && !json.error) {
          return { body, contentType };
        }
      } catch {
        // Mantém o corpo original na mensagem de erro.
      }
      throw new Error(`Falha Shopee ${path} (HTTP ${response.status}): ${detail || response.statusText}`);
    }
    return {
      body,
      contentType
    };
  }

  private sign(path: string, timestamp: number, accessToken?: string | null, shopId?: string | number | null) {
    return createShopeeSignature({
      partnerId: this.partnerId,
      partnerKey: this.partnerKey,
      path,
      timestamp,
      accessToken,
      shopId
    });
  }
}

export function currentTimestamp() {
  return Math.floor(Date.now() / 1000);
}

// conversation_id is int64 in the request contract; never round it through Number.
export function shopeeConversationActionBody(conversationId: string, lastReadMessageId?: string) {
  if (!/^[1-9]\d{0,18}$/.test(conversationId) || BigInt(conversationId) > 9223372036854775807n)
    throw new Error("ID da conversa Shopee inválido.");
  if (lastReadMessageId !== undefined && !/^[1-9]\d{0,19}$/.test(lastReadMessageId))
    throw new Error("ID da última mensagem Shopee inválido.");
  return '{"conversation_id":' + conversationId + (lastReadMessageId === undefined ? '' : ',"last_read_message_id":' + JSON.stringify(lastReadMessageId)) + '}';
}
