import { mercadoLivreModerationClass } from "./marketplace-moderations";
import { isOperationalMarketplaceAccount } from "./marketplace-account-policy";
import { supabaseAdmin } from "./supabase-admin";
import { mercadoLivreMessageResourcePath } from "./mercado-livre-post-sale";

const ML_API = "https://api.mercadolibre.com";

export type MarketplaceAccountConfig = {
  id: string;
  name: string;
  marketplace: string;
  active: boolean;
  account_id?: string | null;
  seller_id?: string | null;
  nickname?: string | null;
  client_id?: string | null;
  client_secret?: string | null;
  redirect_uri?: string | null;
  access_token?: string | null;
  refresh_token?: string | null;
  token_expires_at?: string | null;
  status?: string | null;
};

export type MercadoLivreInventoryItem = {
  accountId: string;
  accountName: string;
  marketplace: "mercado_livre";
  listingId: string;
  sku: string;
  title: string;
  price: number;
  stock: number;
  status: string;
  rawData: Record<string, unknown>;
};

export async function getOperationalMercadoLivreAccounts() {
  const supabase = supabaseAdmin();
  const data = await selectMarketplaceAccounts(
    "id,name,marketplace,active,account_id,seller_id,nickname,client_id,client_secret,redirect_uri,access_token,refresh_token,token_expires_at,status"
  );

  return ((data ?? []) as unknown as MarketplaceAccountConfig[])
    .filter((account) => account.marketplace === "mercado_livre")
    .filter(isConnectedAccount);
}

export async function getMercadoLivreAccountForNotification(userId?: string | number | null) {
  const accounts = await getOperationalMercadoLivreAccounts();
  const wanted = String(userId || "").trim();
  const account = wanted
    ? accounts.find((candidate) => String(candidate.seller_id || candidate.account_id || "") === wanted)
    : accounts.length === 1 ? accounts[0] : undefined;

  if (!account) {
    throw new Error(wanted
      ? `Conta Mercado Livre do seller ${wanted} nao encontrada.`
      : "Nao foi possivel identificar a conta Mercado Livre da notificacao.");
  }
  return account;
}

export async function getMercadoLivreOrder(orderId: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  return mlGet(`/orders/${encodeURIComponent(orderId)}`, accessToken) as Promise<Record<string, any>>;
}

export async function getMercadoLivreItem(itemId: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  return mlGet(`/items/${encodeURIComponent(itemId)}`, accessToken) as Promise<Record<string, any>>;
}

export async function getMercadoLivreResource(resource: string, account: MarketplaceAccountConfig, signal?: AbortSignal) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  const path = resource.startsWith("/") ? resource : `/${resource}`;
  return mlGet(path, accessToken, {}, signal) as Promise<Record<string, any>>;
}

export async function answerMercadoLivreQuestion(questionId: string, text: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  try {
    return await mlRequest("/answers", accessToken, "POST", { question_id: Number(questionId), text }) as Record<string, any>;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/PA_UNAUTHORIZED_RESULT_FROM_POLICIES|blocked_by["']?\s*:\s*["']?PolicyAgent/i.test(message)) {
      throw new Error(
        "O Mercado Livre recusou o envio porque esta aplicação não possui permissão funcional de escrita em Perguntas e Respostas. " +
        "Habilite essa permissão nas configurações da aplicação do Mercado Livre e autorize novamente a conta."
      );
    }
    throw error;
  }
}

export async function getMercadoLivrePostSaleMessage(resource: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  return mlGet(withQuery(mercadoLivreMessageResourcePath(resource), { tag: "post_sale" }), accessToken) as Promise<Record<string, any>>;
}

export async function getMercadoLivreUnreadPostSaleMessages(account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  return mlGet("/messages/unread?role=seller&tag=post_sale", accessToken) as Promise<Record<string, any>>;
}

export async function getMercadoLivrePostSaleConversation(path: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  const messagePath = /^\/?messages\//i.test(path) ? `/${path.replace(/^\//, "")}` : `/messages/${path.replace(/^\//, "")}`;
  return mlGet(withQuery(messagePath, { tag: "post_sale", mark_as_read: "false" }), accessToken) as Promise<Record<string, any>>;
}

export function getMercadoLivreReconciliationResource(path: string, token: string, offset?: number) {
  const resource = offset === undefined
    ? withQuery(path, { api_version: "4" })
    : withQuery(mercadoLivreMessageResourcePath(path), { tag: "post_sale", mark_as_read: "false", limit: "1", offset: String(offset) });
  return mlGet(resource, token, {}, AbortSignal.timeout(15_000)) as Promise<Record<string, any>>;
}

export async function getMercadoLivreAttachment(attachmentId: string, tag: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  const query = new URLSearchParams({ tag: tag || "post_sale", site_id: "MLB" });
  return fetch(`${ML_API}/messages/attachments/${encodeURIComponent(attachmentId)}?${query}`, {
    headers: { authorization: `Bearer ${accessToken}` },
    cache: "no-store"
  });
}

export async function getMercadoLivreClaimAttachment(claimId: string, filename: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  return fetch(`${ML_API}/post-purchase/v1/claims/${encodeURIComponent(claimId)}/attachments/${encodeURIComponent(filename)}/download`, {
    headers: { authorization: `Bearer ${accessToken}` },
    cache: "no-store", signal: AbortSignal.timeout(20_000)
  });
}

export async function sendMercadoLivrePostSaleMessage(input: { packId: string; sellerId: string; recipientId: string; text: string }, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  const path = `/messages/packs/${encodeURIComponent(input.packId)}/sellers/${encodeURIComponent(input.sellerId)}?tag=post_sale`;
  return mlRequest(path, accessToken, "POST", {
    from: { user_id: input.sellerId }, to: { user_id: input.recipientId }, text: input.text
  }) as Promise<Record<string, any>>;
}

export async function getMercadoLivreLastModeration(itemId: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  return fetchMercadoLivreLastModeration(itemId, accessToken);
}

export async function fetchMercadoLivreLastModeration(
  itemId: string,
  accessToken: string,
  fetchImpl: typeof fetch = fetch
) {
  const path = `/moderations/last_moderation/${encodeURIComponent(itemId)}-ITM`;
  let response: Response;
  try {
    response = await fetchImpl(`${ML_API}${path}`, {
      headers: { authorization: `Bearer ${accessToken}` },
      cache: "no-store"
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Mercado Livre GET ${path}: erro de rede: ${message}`);
  }

  const json = await response.json().catch(() => ({}));
  if (response.status === 404) {
    console.info(`[mercado_livre_moderation] GET ${path} retornou 404; nenhuma moderacao disponivel para o item.`);
    return [];
  }
  if (!response.ok) {
    throw new Error(`Mercado Livre GET ${path} (${response.status}): ${JSON.stringify(json)}`);
  }
  return Array.isArray(json) ? json as Array<Record<string, any>> : [];
}

export async function getMercadoLivreShipment(shipmentId: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  return mlGet(`/shipments/${encodeURIComponent(shipmentId)}`, accessToken, { "x-format-new": "true" }) as Promise<Record<string, any>>;
}

export async function getMercadoLivreShipmentHistory(shipmentId: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  return mlGet(`/shipments/${encodeURIComponent(shipmentId)}/history`, accessToken, { "x-format-new": "true" }) as Promise<Array<Record<string, any>>>;
}

export async function getMercadoLivreShipmentSla(shipmentId: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  return mlGet(
    `/shipments/${encodeURIComponent(shipmentId)}/sla`,
    accessToken,
    { "x-format-new": "true" }
  ) as Promise<Record<string, any>>;
}

export async function getMercadoLivreShipmentItems(shipmentId: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  const response = await mlGet(
    `/shipments/${encodeURIComponent(shipmentId)}/items`,
    accessToken,
    { "x-format-new": "true" }
  );
  return Array.isArray(response) ? response as Array<Record<string, any>> : [];
}

export async function getMercadoLivrePack(packId: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  return mlGet(`/packs/${encodeURIComponent(packId)}`, accessToken) as Promise<Record<string, any>>;
}

export async function emitMercadoLivreDce(orderId: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  return mlRequest(`/mlb/order/${encodeURIComponent(orderId)}/dce/emission`, accessToken, "POST");
}

export async function getMercadoLivreDceInfo(orderId: string, account: MarketplaceAccountConfig) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  return mlRequest(`/mlb/order/${encodeURIComponent(orderId)}/dce/info`, accessToken, "GET");
}

export async function listRecentMercadoLivreOrders(account: MarketplaceAccountConfig, limit = 50) {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  const sellerId = account.seller_id || account.account_id;
  if (!sellerId) throw new Error(`Seller/User ID nao configurado para ${account.name}.`);
  const params = new URLSearchParams({ seller: sellerId, sort: "date_desc", limit: String(Math.min(Math.max(limit, 1), 50)) });
  const response = await mlGet(`/orders/search?${params.toString()}`, accessToken) as Record<string, any>;
  return Array.isArray(response.results) ? response.results as Array<Record<string, any>> : [];
}

export async function listMercadoLivreInventory(account: MarketplaceAccountConfig): Promise<MercadoLivreInventoryItem[]> {
  const accessToken = await getValidMercadoLivreAccessToken(account);
  const sellerId = account.seller_id || account.account_id;
  if (!sellerId) {
    throw new Error(`Seller/User ID nao configurado para ${account.name}.`);
  }

  const itemIds = await listSellerItemIds(sellerId, accessToken);
  const details = await getItemDetails(itemIds, accessToken);
  const items: MercadoLivreInventoryItem[] = [];

  const expectedIds = new Set(itemIds);
  for (const item of details) {
    if (String(item.seller_id) !== String(sellerId) || !expectedIds.has(String(item.id))) throw new Error("Identidade do anúncio ou vendedor divergente.");
    const sku = extractSku(item);
    if (!sku && mercadoLivreModerationClass(String(item.status), item.sub_status) !== "final") {
      continue;
    }

    items.push({
      accountId: account.id,
      accountName: account.name,
      marketplace: "mercado_livre",
      listingId: String(item.id || ""),
      sku: sku || "",
      title: String(item.title || ""),
      price: Number(item.price || 0),
      stock: isMercadoLivreInactive(String(item.status || "")) ? 0 : Number(item.available_quantity || 0),
      status: String(item.status || ""),
      rawData: item
    });
  }

  await supabaseAdmin()
    .from("config_marketplace_accounts")
    .update({
      last_inventory_sync_at: new Date().toISOString(),
      last_sync_at: new Date().toISOString(),
      status: "active",
      last_error: null
    })
    .eq("id", account.id);

  return items;
}

export async function updateMercadoLivreStock(accountId: string, listingId: string, stock: number) {
  const account = await getMercadoLivreAccountById(accountId);
  const accessToken = await getValidMercadoLivreAccessToken(account);

  if (stock <= 0) {
    await putMercadoLivreItem(listingId, accessToken, { status: "paused" });
    return;
  }

  await putMercadoLivreItem(listingId, accessToken, { status: "active" });
  await putMercadoLivreItem(listingId, accessToken, { available_quantity: stock });
}

export async function removeMercadoLivreListing(accountId: string, listingId: string) {
  const account = await getMercadoLivreAccountById(accountId);
  const accessToken = await getValidMercadoLivreAccessToken(account);
  await putMercadoLivreItem(listingId, accessToken, { status: "closed" });
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await putMercadoLivreItem(listingId, accessToken, { deleted: "true" });
      return;
    } catch (error) {
      if (attempt === 3 || !/409|optimistic locking|conflict/i.test(error instanceof Error ? error.message : String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
}

export function isMercadoLivreInactive(status: string) {
  return ["paused", "closed", "inactive"].includes(status);
}

export async function getMercadoLivreAccountById(accountId: string) {
  const { data } = await supabaseAdmin()
    .from("config_marketplace_accounts")
    .select("id,name,marketplace,active,account_id,seller_id,client_id,client_secret,redirect_uri,access_token,refresh_token,token_expires_at")
    .eq("id", accountId)
    .single()
    .throwOnError();

  return data as MarketplaceAccountConfig;
}

export async function getValidMercadoLivreAccessToken(account: MarketplaceAccountConfig) {
  const expiresAt = account.token_expires_at ? new Date(account.token_expires_at).getTime() : 0;
  const hasValidToken = account.access_token && expiresAt > Date.now() + 60_000;
  if (hasValidToken) {
    return account.access_token as string;
  }

  if (!account.refresh_token || !account.client_id || !account.client_secret) {
    if (account.access_token) {
      return account.access_token;
    }

    throw new Error(`Token OAuth incompleto para ${account.name}. Abra Configuracoes > MarketPlace e clique em Conectar ML nessa conta para gerar access_token e refresh_token.`);
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: account.client_id,
    client_secret: account.client_secret,
    refresh_token: account.refresh_token
  });

  const response = await fetch(`${ML_API}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Falha ao renovar token Mercado Livre: ${JSON.stringify(json)}`);
  }

  const expiresIn = Number(json.expires_in || 0);
  const expires = expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000).toISOString() : null;

  await supabaseAdmin()
    .from("config_marketplace_accounts")
    .update({
      access_token: json.access_token || account.access_token,
      refresh_token: json.refresh_token || account.refresh_token,
      token_expires_at: expires,
      scope: json.scope || null,
      token_type: json.token_type || null,
      seller_id: json.user_id ? String(json.user_id) : account.seller_id || account.account_id || null,
      status: "active",
      last_error: null,
      updated_at: new Date().toISOString()
    })
    .eq("id", account.id);

  return String(json.access_token || account.access_token);
}

async function listSellerItemIds(sellerId: string, accessToken: string) {
  const ids: string[] = [];
  let scrollId = "";

  do {
    const params = new URLSearchParams({
      search_type: "scan",
      limit: "100"
    });
    if (scrollId) {
      params.set("scroll_id", scrollId);
    }

    const json = await mlGet(`/users/${sellerId}/items/search?${params.toString()}`, accessToken);
    ids.push(...((json.results || []) as string[]));
    scrollId = String(json.scroll_id || "");
  } while (scrollId);

  return ids;
}

export async function getMlBatch(ids: string[], params: URLSearchParams, accessToken: string) {
  try {
    return await mlGet(`/items?${params}`, accessToken);
  } catch (error) {
    if ((error as { status?: number }).status !== 410) throw error;
    const result = [];
    for (const id of ids) {
      try {
        const body = await mlGet(`/items/${encodeURIComponent(id)}`, accessToken);
        if (body.id !== id) throw new Error("Identidade do anúncio divergente.");
        result.push({ code: 200, body });
      } catch (itemError) {
        const code = (itemError as { status?: number }).status;
        if (code !== 404 && code !== 410) throw itemError;
        result.push({ code });
      }
    }
    return result;
  }
}

async function getItemDetails(itemIds: string[], accessToken: string) {
  const details: Array<Record<string, unknown>> = [];

  for (let index = 0; index < itemIds.length; index += 20) {
    const batch = itemIds.slice(index, index + 20);
    const params = new URLSearchParams({
      ids: batch.join(","),
      attributes: "id,title,category_id,price,available_quantity,status,sub_status,seller_id,seller_custom_field,attributes,variations,pictures"
    });
    const json = await getMlBatch(batch, params, accessToken);
    for (const entry of json as Array<{ code?: number; body?: Record<string, unknown> }>) {
      if (entry.code && entry.code >= 400) {
        continue;
      }
      if (entry.body) {
        details.push(entry.body);
      }
    }
  }

  return details;
}

async function putMercadoLivreItem(listingId: string, accessToken: string, payload: Record<string, unknown>) {
  const response = await fetch(`${ML_API}/items/${listingId}`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json"
    },
    body: JSON.stringify(payload)
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(JSON.stringify(json));
  }

  return json;
}

export async function mlGet(path: string, accessToken: string, extraHeaders: Record<string, string> = {}, signal?: AbortSignal) {
  const response = await fetch(`${ML_API}${path}`, {
    headers: { authorization: `Bearer ${accessToken}`, ...extraHeaders },
    signal,
    cache: "no-store"
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(JSON.stringify(json)), { status: response.status });
  }

  return json;
}

async function mlRequest(path: string, accessToken: string, method: "GET" | "POST", body?: Record<string, unknown>) {
  const response = await fetch(`${ML_API}${path}`, {
    method,
    headers: { authorization: `Bearer ${accessToken}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store"
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(JSON.stringify(json));
  }
  return json as Record<string, unknown>;
}

function withQuery(path: string, params: Record<string, string>) {
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}${new URLSearchParams(params).toString()}`;
}

export function extractSku(item: Record<string, unknown>) {
  const sellerCustomField = String(item.seller_custom_field || "").trim();
  if (sellerCustomField) {
    return sellerCustomField;
  }

  const attributes = (item.attributes || []) as Array<{ id?: string; value_name?: string; value_id?: string }>;
  const skuAttribute = attributes.find((attribute) => attribute.id === "SELLER_SKU" || attribute.id === "SELLER_CUSTOM_FIELD");
  if (skuAttribute?.value_name || skuAttribute?.value_id) {
    return String(skuAttribute.value_name || skuAttribute.value_id).trim();
  }

  const variations = (item.variations || []) as Array<{ seller_custom_field?: string; attributes?: Array<{ id?: string; value_name?: string }> }>;
  for (const variation of variations) {
    if (variation.seller_custom_field) {
      return String(variation.seller_custom_field).trim();
    }

    const variationSku = variation.attributes?.find((attribute) => attribute.id === "SELLER_SKU");
    if (variationSku?.value_name) {
      return String(variationSku.value_name).trim();
    }
  }

  return "";
}

async function selectMarketplaceAccounts(columns: string) {
  let selectedColumns = columns.split(",").filter(Boolean);

  for (let attempt = 0; attempt < selectedColumns.length; attempt += 1) {
    const result = await supabaseAdmin()
      .from("config_marketplace_accounts")
      .select(selectedColumns.join(","))
      .eq("marketplace", "mercado_livre")
      .order("name");

    if (!result.error) {
      return result.data ?? [];
    }

    const missingColumn = extractMissingColumn(result.error.message);
    if (!missingColumn || !selectedColumns.includes(missingColumn)) {
      throw new Error(result.error.message);
    }

    selectedColumns = selectedColumns.filter((column) => column !== missingColumn);
  }

  return [];
}

function isConnectedAccount(account: MarketplaceAccountConfig) {
  return isOperationalMarketplaceAccount(account);
}

function extractMissingColumn(message: string) {
  const patterns = [
    /column\s+[^.]+\.(\w+)\s+does not exist/i,
    /Could not find the ['"]?(\w+)['"]? column/i,
    /Could not find ['"]?(\w+)['"]? in the schema cache/i
  ];

  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match?.[1]) {
      return match[1];
    }
  }

  return "";
}
