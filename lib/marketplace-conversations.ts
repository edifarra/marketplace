import { reconcilePendingMessages, scanRecentMessages } from "./pending-message-reconciliation";
import { localMercadoLivreOrderForPack, linkMercadoLivreConversationOrder, preserveMercadoLivreOrderLink } from "./mercado-livre-pack-resolution";
import { latestShopeeMessageId, reconcileShopeeChatManagement, validShopeeMessageId } from "./shopee-chat-management-state";
import { assertChatReplyChannel, isChatConversation } from "./marketplace-conversation-scope";
import { createHash } from "crypto";
import { revalidatePath } from "next/cache";
import { getCurrentUser } from "./auth";
import {
  answerMercadoLivreQuestion,
  getOperationalMercadoLivreAccounts,
  getMercadoLivreAccountById,
  getMercadoLivreOrder,
  getMercadoLivrePack,
  getMercadoLivrePostSaleConversation,
  getMercadoLivrePostSaleMessage,
  getMercadoLivreResource,
  getMercadoLivreReconciliationResource,
  getMercadoLivreUnreadPostSaleMessages,
  sendMercadoLivrePostSaleMessage
} from "./mercado-livre";
import { canonicalMercadoLivreConversationId, classifyMercadoLivrePostSaleOwnership, MLB_MESSAGING_AGENT_ID, normalizeMercadoLivrePostSale, parseMercadoLivreConversationPath } from "./mercado-livre-post-sale";
import { mercadoLivrePostSaleRevision, mercadoLivreQuestionRevision } from "./mercado-livre-conversation-reconciliation";
import { reconcilePendingMercadoLivreQuestions, PendingMercadoLivreQuestion } from "./mercado-livre-question-reconciliation";
import { getOperationalShopeeAccounts, getValidShopeeAccessToken, ShopeeAccountConfig } from "./shopee";
import { createShopeeClient, getShopeeOAuthConfig } from "./shopee-oauth";
import { enqueueOutgoingActivity } from "./outgoing-activities";
import {
  mapLocalOrderProducts,
  isShopeeOutOfStockReminder,
  marketplaceMessageType,
  resolveMercadoLivrePackOrder,
  shopeeConversationActivity,
  shopeeConversationReferences,
  shopeeMessageDirection,
  shopeeMessageText
} from "./marketplace-special-messages";
import { supabaseAdmin } from "./supabase-admin";
import { validateMarketplaceReply } from "./marketplace-reply-validation";
import { cachedRoundLookup, createReconciliationRoundCache, ReconciliationRoundCache } from "./marketplace-reconciliation-cache";
export { validateMarketplaceReply } from "./marketplace-reply-validation";
import {
  MESSAGE_SNAPSHOT_SELECT,
  MarketplaceMessageWrite,
  marketplaceConversationChanged,
  marketplaceMessageChanged,
  planMarketplaceMessageWrites
} from "./marketplace-message-reconciliation";
import {
  mapShopeeConversationSnapshots,
  extractShopeeConversationId,
  loadUniqueValuesInChunks,
  marketplaceConversationProductColumns,
  persistBeforeOptionalEnrichment,
  shopeeProductEnrichment,
  shopeeProductLookupNeeded,
  shopeeSnapshotKey,
  SHOPEE_CONVERSATION_SNAPSHOT_FIELDS,
  SHOPEE_CONVERSATION_SNAPSHOT_SELECT,
  SHOPEE_PRODUCT_LOOKUP_SELECT,
  uniqueShopeeCandidates
} from "./shopee-conversation-reconciliation";

type Account = { id: string; name: string; marketplace: string; seller_id?: string | null; account_id?: string | null; shop_id?: string | null };
type ReconciliationStats = {
  candidateConversations: number;
  snapshotsLoaded: number;
  conversationsInspected: number;
  conversationsChanged: number;
  messagesReceived: number;
  messagesInserted: number;
  messagesUpdated: number;
  messagesUnchanged: number;
  productLookupsNeeded: number;
  productLookupsLoaded: number;
  productLookupErrors: number;
};

const emptyReconciliationStats = (): ReconciliationStats => ({
  candidateConversations: 0, snapshotsLoaded: 0, conversationsInspected: 0,
  conversationsChanged: 0, messagesReceived: 0, messagesInserted: 0,
  messagesUpdated: 0, messagesUnchanged: 0, productLookupsNeeded: 0,
  productLookupsLoaded: 0, productLookupErrors: 0
});

type ShopeeContext = Awaited<ReturnType<typeof shopeeContext>>;
type ShopeeCandidate = { id: string; seed: Record<string, any> };
type PreparedShopeeConversation = {
  existing: Record<string, any> | null;
  conversationInput: Record<string, any>;
  plan: ReturnType<typeof planMarketplaceMessageWrites>;
  itemId: string;
  orderSn: string;
  stats: ReconciliationStats;
};

export async function syncAllMarketplaceConversations() {
  const results: Array<Record<string, unknown>> = [];
  for (const account of await getOperationalMercadoLivreAccounts()) {
    try {
      const sellerId = account.seller_id || account.account_id;
      if (!sellerId) continue;
      const payload = await getMercadoLivreResource(`/questions/search?seller_id=${encodeURIComponent(sellerId)}&api_version=4&limit=50&sort_fields=date_created&sort_types=DESC`, account);
      for (const question of payload.questions || []) await persistMercadoLivreQuestion(question, account);
      const messages = await syncMercadoLivreUnreadPostSale(account);
      results.push({ account: account.name, marketplace: "mercado_livre", questions: (payload.questions || []).length, messages, ok: true });
    } catch (error) {
      results.push({ account: account.name, marketplace: "mercado_livre", ok: false, error: safeError(error) });
    }
  }
  for (const account of await getOperationalShopeeAccounts()) {
    try {
      const count = await syncShopeeConversationList(account);
      results.push({ account: account.name, marketplace: "shopee", count, ok: true });
    } catch (error) {
      results.push({ account: account.name, marketplace: "shopee", ok: false, error: safeError(error) });
    }
  }
  return results;
}

export async function syncMercadoLivreUnreadPostSaleConversations() {
  const results = [];
  for (const account of await getOperationalMercadoLivreAccounts()) {
    try { results.push({ account: account.name, count: await syncMercadoLivreUnreadPostSale(account), ok: true }); }
    catch (error) { results.push({ account: account.name, ok: false, error: safeError(error) }); }
  }
  return results;
}

export async function syncMercadoLivreConversationsIncremental() {
  return syncMercadoLivreConversationsIncrementalWithCache(createReconciliationRoundCache());
}

async function syncMercadoLivreConversationsIncrementalWithCache(cache: ReconciliationRoundCache) {
  const results = [];
  for (const account of await getOperationalMercadoLivreAccounts()) {
    try {
      results.push({ account: account.name, ...(await syncMercadoLivreAccountIncremental(account, cache)), ok: true });
    } catch (error) {
      results.push({ account: account.name, ok: false, error: safeError(error) });
    }
  }
  return results;
}

type PendingMessageAccount = ShopeeAccountConfig & { seller_id?: string | null };
type PendingMessageRow = {
  id: string;
  marketplace: string;
  marketplace_account_id: string;
  conversation_type: string;
  external_conversation_id: string;
  external_status: string | null;
  conversation_path: string | null;
  pack_id: string | null;
  seller_id: string | null;
  updated_at: string;
  last_incoming_at: string | null;
  account: PendingMessageAccount;
};

type PendingMessageChange = {
  status: "answered" | "closed" | "review" | "blocked";
  externalStatus: string | null;
  messages: MarketplaceMessageWrite[];
};

export async function reconcileEligibleMarketplaceMessages() {
  const db = supabaseAdmin();
  return reconcilePendingMessages<PendingMessageRow, PendingMessageChange>({
    select: async () => {
      const result = await db.rpc("select_pending_message_reconciliation").throwOnError();
      if (!Array.isArray(result.data)) throw new Error("Invalid pending conversation selection");
      return result.data as PendingMessageRow[];
    },
    inspect: inspectPendingMarketplaceMessage,
    persist: async (row, change, cutoff) => {
      const result = await db.rpc("apply_pending_message_reconciliation", {
        p_id: row.id,
        p_account_id: row.marketplace_account_id,
        p_updated_at: row.updated_at,
        p_status: change.status,
        p_external_status: change.externalStatus,
        p_cutoff: new Date(cutoff).toISOString(),
        p_messages: change.messages
      }).throwOnError();
      return result.data === true;
    }
  });
}

async function inspectPendingMarketplaceMessage(row: PendingMessageRow, cutoff: number): Promise<PendingMessageChange | undefined> {
  const { account } = row;
  const token = account.access_token;
  if (account.id !== row.marketplace_account_id || account.marketplace !== row.marketplace || !token
    || ["inactive", "disconnected"].includes(account.status || "")
    || (account.token_expires_at && Date.parse(account.token_expires_at) <= Date.now())) {
    throw new Error("Unavailable reconciliation account or access token");
  }
  if (row.conversation_type === "question") {
    const question = await getMercadoLivreReconciliationResource("/questions/" + encodeURIComponent(row.external_conversation_id), token);
    if (String(question.id) !== row.external_conversation_id || !question.status) throw new Error("Invalid question response");
    const status = String(question.status).toUpperCase();
    const removed = question.deleted_from_listing === true;
    if (status === "UNANSWERED" && !removed) return;
    const sentAt = isoDate(question.answer?.date_created);
    const messages = sentAt && Date.parse(sentAt) >= cutoff
      ? [messageWrite(row.id, "answer:" + row.external_conversation_id, "outgoing", String(question.answer.text || ""),
        String(account.seller_id || account.account_id || ""), account.name, sentAt, question.answer)]
      : [];
    return {
      status: status === "ANSWERED" ? "answered" : removed || isClosedQuestion(status) ? "closed" : "review",
      externalStatus: removed ? status + " / REMOVED_FROM_LISTING" : status,
      messages
    };
  }
  if (row.marketplace === "shopee") return inspectPendingShopeeChat(row, token, cutoff);
  return inspectPendingMercadoLivreChat(row, token, cutoff);
}

async function inspectPendingShopeeChat(row: PendingMessageRow, token: string, cutoff: number): Promise<PendingMessageChange | undefined> {
  const { account } = row;
  const shopId = account.shop_id || account.account_id;
  if (!shopId) throw new Error("Missing Shopee shop ID");
  const client = createShopeeClient(await getShopeeOAuthConfig(account));
  const pages = new Map<string, { messages: Record<string, any>[]; next?: string }>();
  const load = async (cursor: string) => {
    const cached = pages.get(cursor);
    if (cached) return cached;
    const receipt = await client.getConversationMessages(token, shopId, row.external_conversation_id, cursor, 1, AbortSignal.timeout(15_000));
    const response = receipt.response as Record<string, any> | undefined;
    if (receipt.error || !Array.isArray(response?.messages)) throw new Error("Invalid Shopee message page");
    if (response.messages.length > 1) throw new Error("Unexpected Shopee page size");
    const next = response.page_result?.next_offset;
    const page = { messages: response.messages, next: next ? String(next) : undefined };
    pages.set(cursor, page);
    return page;
  };
  const identify = (message: Record<string, any>) => ({
    id: validShopeeMessageId(message.message_id ?? message.id),
    time: Date.parse(shopeeDate(message) || ""),
    relevant: !isShopeeOutOfStockReminder(message)
  });
  const direction = (message: Record<string, any>) => shopeeMessageDirection(message, isShopeeSellerMessage(message, account));
  const probe = await scanRecentMessages(load, identify, cutoff, true);
  const decisive = probe.at(-1);
  if (!decisive || !identify(decisive).relevant || direction(decisive) !== "outgoing" || identify(decisive).time > Date.now()
    || identify(decisive).time < Date.parse(row.last_incoming_at || "")) return;
  const recent = await scanRecentMessages(load, identify, cutoff);
  return {
    status: "answered",
    externalStatus: row.external_status,
    messages: recent.map(item => messageWrite(row.id, identify(item).id, direction(item),
      shopeeMessageText(item), String(item.from_id || item.sender_id || ""),
      direction(item) === "outgoing" ? account.name : "", shopeeDate(item)!, item))
  };
}

async function inspectPendingMercadoLivreChat(row: PendingMessageRow, token: string, cutoff: number): Promise<PendingMessageChange | undefined> {
  const { account } = row;
  const seller = String(account.seller_id || account.account_id || "");
  const path = row.conversation_path || (row.pack_id && seller ? "/packs/" + row.pack_id + "/sellers/" + seller : "");
  if (!path || !seller || parseMercadoLivreConversationPath(path).sellerId !== seller) throw new Error("Missing Mercado Livre conversation identity");
  assertMercadoLivrePostSaleOwnership({ conversation_path: path }, account, row);
  const initial = await getMercadoLivreReconciliationResource(path, token, 0);
  const externalStatus = String(initial.conversation_status?.status || "").toLowerCase();
  const normalize = (remote: Record<string, any>) => {
    assertMercadoLivrePostSaleOwnership(remote, account, { ...row, conversation_path: path });
    const messages = normalizeMercadoLivrePostSale(remote, seller, account.id);
    if (messages.some(({ raw, senderId }) => !senderId || !isoDate(
      raw.message_date?.created || raw.date_created || raw.created_at || raw.date || raw.date_received
    ))) throw new Error("Invalid Mercado Livre message identity or timestamp");
    return messages;
  };
  const latest = normalize(initial)[0];
  const rejected = latest?.status === "rejected" || latest?.moderation?.status === "rejected";
  const status = externalStatus === "blocked" || rejected ? "blocked"
    : ["closed", "inactive"].includes(externalStatus) ? "closed"
    : externalStatus === "active" && latest?.direction === "outgoing" && Date.parse(latest.sentAt) >= cutoff && Date.parse(latest.sentAt) <= Date.now()
      && !(Date.parse(latest.sentAt) < Date.parse(row.last_incoming_at || "")) ? "answered" : undefined;
  if (!status) return;
  const recent = await scanRecentMessages(async cursor => {
    const offset = Number(cursor);
    const remote = offset === 0 ? initial : await getMercadoLivreReconciliationResource(path, token, offset);
    const messages = normalize(remote);
    const paging = remote.paging;
    if (messages.length > 1 || (paging && (Number(paging.offset) !== offset || Number(paging.limit) !== 1))) {
      throw new Error("Invalid Mercado Livre message page");
    }
    return { messages, next: paging && offset + 1 < Number(paging.total) ? String(offset + 1) : undefined };
  }, item => ({ id: item.messageId, time: Date.parse(item.sentAt), relevant: true }), cutoff);
  return {
    status,
    externalStatus: rejected ? "rejected" : externalStatus,
    messages: recent.map(item => messageWrite(row.id, item.messageId, item.direction, item.text, item.senderId || "",
      "", item.sentAt, item.raw, { accountId: account.id, externalKey: "ml-message:" + item.messageId }))
  };
}

export async function syncMarketplaceConversationsSafetyNet() {
  const cache = createReconciliationRoundCache();
  const mercadoLivre = await syncMercadoLivreConversationsIncrementalWithCache(cache);
  const shopee = [];
  for (const account of await getOperationalShopeeAccounts()) {
    try {
      shopee.push({ account: account.name, ...(await syncShopeeConversationsIncremental(account, cache)), ok: true });
    } catch (error) {
      shopee.push({ account: account.name, ok: false, error: safeError(error) });
    }
  }
  return { mercadoLivre, shopee };
}

export async function reconcileMercadoLivrePostSaleConversationPath(account: Account, path: string) {
  assertMercadoLivrePostSaleOwnership({ conversation_path: path }, account);
  const remote = await getMercadoLivrePostSaleConversation(path, account as any);
  assertMercadoLivrePostSaleOwnership(remote, account, { conversation_path: path });
  return resolveAndPersistMercadoLivrePostSale(remote, account, undefined, true);
}

export async function processMercadoLivreConversationNotification(activity: Record<string, any>, payload: Record<string, any>) {
  const resource = String(payload.resource || "");
  if (String(payload.topic) === "messages" && Array.isArray(payload.actions) && !payload.actions.includes("created")) {
    return { description: "Leitura de mensagem reconhecida." };
  }
  const account = await findMercadoLivreAccount(payload.user_id);
  if (String(payload.topic) === "questions") {
    const question = await getMercadoLivreResource(`${resource}${resource.includes("?") ? "&" : "?"}api_version=4`, account as any);
    const conversation = await persistMercadoLivreQuestion(question, account);
    return { description: question.answer ? "Pergunta respondida." : isClosedQuestion(question.status) ? "Pergunta encerrada." : "Nova pergunta.", conversationId: conversation.id };
  }
  if (String(payload.topic) === "messages") {
    const remote = resource ? await getMercadoLivrePostSaleMessage(resource, account as any) : payload;
    try {
      const conversation = await resolveAndPersistMercadoLivrePostSale(remote, account);
      return { description: "Nova mensagem.", conversationId: conversation.id };
    } catch (error) {
      if (!(error instanceof MercadoLivrePostSaleOwnershipError) || error.reason !== "foreign_seller") throw error;
      return {
        description: "Mensagem ignorada: vendedor diferente da conta.",
        ignored: true,
        reason: error.reason
      };
    }
  }
  return null;
}

export async function processShopeeConversationNotification(payload: Record<string, any>) {
  const shopId = String(payload.shop_id || payload.data?.shop_id || "");
  const accounts = await getOperationalShopeeAccounts();
  const account = accounts.find(item => String(item.shop_id || item.account_id || "") === shopId);
  if (!account) throw new Error(`Conta Shopee ${shopId || "não informada"} não encontrada.`);
  const { conversationId, path: conversationIdPath } = extractShopeeConversationId(payload);
  console.info("[marketplace-worker] Shopee webhook conversation routing", {
    conversationIdExtracted: Boolean(conversationId),
    conversationIdPath
  });
  if (conversationId) {
    const context = await shopeeContext(account);
    const snapshots = await loadShopeeConversationSnapshots(account.id, [conversationId]);
    await syncShopeeCandidates(account, context, [{ id: conversationId, seed: payload }], snapshots);
    return { description: "Conversa atualizada.", conversationId };
  }
  const count = await syncShopeeConversationList(account);
  return { description: count ? "Nova mensagem." : "Conversa atualizada.", count };
}

export async function queueConversationReply(conversationId: string, text: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Sessão expirada.");
  const cleanText = text.trim();
  const db = supabaseAdmin();
  const conversationResult = await db.from("marketplace_conversations").select("*").eq("id", conversationId).single().throwOnError();
  const conversation = conversationResult.data;
  assertChatReplyChannel(conversation);

  if (conversation.marketplace === "mercado_livre" && conversation.conversation_type === "post_sale") {
    const account = await getMercadoLivreAccountById(conversation.marketplace_account_id);
    assertMercadoLivrePostSaleOwnership(conversation.raw_data || {}, account, conversation);
  }

  const validation = validateMarketplaceReply(cleanText, conversation);
  if (validation.blocked.length) throw new Error(validation.blocked.join(" "));
  if (!conversation.requires_response && conversation.conversation_type === "question") throw new Error("Esta pergunta não está mais disponível para resposta.");
  const activityType = conversation.conversation_type === "question" ? "question_answer" : "answer_send";
  const draftId = `draft:${createHash("sha256").update(`${conversationId}:${cleanText}`).digest("hex")}`;
  await db.from("marketplace_conversation_messages").upsert({
    conversation_id: conversationId, external_message_id: draftId, direction: "outgoing", message_type: "text", text: cleanText,
    sender_id: user.id, sender_name: user.name, sent_at: new Date().toISOString(), status: "queued", raw_data: { operator_id: user.id }
  }, { onConflict: "conversation_id,external_message_id" }).throwOnError();
  const activityId = await enqueueOutgoingActivity({
    destination: conversation.marketplace,
    activityType,
    productId: conversation.product_id,
    sku: conversation.sku || conversation.external_conversation_id,
    productName: conversation.product_title || (conversation.conversation_type === "question" ? "Pergunta" : "Conversa"),
    accountId: conversation.marketplace_account_id,
    listingId: conversation.listing_id,
    requestedData: { conversationId, text: cleanText, draftId, requestedAt: new Date().toISOString(), operatorId: user.id, operatorName: user.name },
    sourceType: "marketplace_conversation",
    sourceId: conversationId
  });
  await db.from("marketplace_conversations").update({ last_error: null, updated_at: new Date().toISOString() }).eq("id", conversationId).throwOnError();
  revalidatePath("/chats-perguntas");
  revalidatePath("/atividades-marketplace/enviadas");
  return activityId;
}

export async function executeConversationReply(activity: Record<string, any>) {
  const requested = activity.requested_data || {};
  const conversationId = String(requested.conversationId || activity.source_id || "");
  const db = supabaseAdmin();
  const conversationResult = await db.from("marketplace_conversations").select("*").eq("id", conversationId).single().throwOnError();
  const conversation = conversationResult.data;
  assertChatReplyChannel(conversation);
  const text = String(requested.text || "").trim();
  let remote: Record<string, any>;
  if (conversation.marketplace === "mercado_livre") {
    const account = await getMercadoLivreAccountById(conversation.marketplace_account_id);
    if (conversation.conversation_type === "question") {
      const alreadyAnswered = await reconcileAnsweredMercadoLivreQuestion(conversation, account, requested.draftId);
      if (alreadyAnswered) return alreadyAnswered;
      try {
        remote = await answerMercadoLivreQuestion(conversation.external_conversation_id, text, account);
      } catch (error) {
        // A notificacao de resposta pode chegar entre a leitura local e o POST.
        // Se outra execucao respondeu primeiro, a consulta remota permite
        // reconciliar o estado. Erros de permissao continuam sendo reportados.
        const reconciled = await reconcileAnsweredMercadoLivreQuestion(conversation, account, requested.draftId);
        if (reconciled) return reconciled;
        throw error;
      }
    } else {
      assertMercadoLivrePostSaleOwnership(conversation.raw_data || {}, account, conversation);
      const packId = String(conversation.pack_id || conversation.order_id || "");
      const sellerId = String(account.seller_id || account.account_id || "");
      const recipientId = resolveReplyRecipient(conversation, sellerId);
      if (!packId || !sellerId || !recipientId) throw new Error("Conversa pós-compra sem pack, seller ou destinatário inequívoco para resposta.");
      const reconciled = await reconcileMercadoLivrePostSaleReply(conversation, account, text, requested.draftId, requested.requestedAt);
      if (reconciled) return reconciled;
      remote = await sendMercadoLivrePostSaleMessage({ packId, sellerId, recipientId, text }, account);
    }
  } else {
    const accounts = await getOperationalShopeeAccounts();
    const account = accounts.find(item => item.id === conversation.marketplace_account_id);
    if (!account) throw new Error("Conta Shopee da conversa não encontrada.");
    const shopId = account.shop_id || account.account_id;
    if (!shopId) throw new Error("Shop ID da Shopee não configurado.");
    const client = createShopeeClient(await getShopeeOAuthConfig(account.id));
    remote = await client.sendChatText(await getValidShopeeAccessToken(account), shopId, String(conversation.buyer_id || ""), text);
  }
  const now = new Date().toISOString();
  const remoteId = String(remote.message_id || remote.response?.message_id || remote.id || requested.draftId);
  try {
    const finalized = await finalizeConversationReply({ conversationId, draftId: requested.draftId, remoteId, text, sentAt: now, remote });
    return { conversationId, messageId: remoteId, status: "sent", marketplace: conversation.marketplace, reconciled: finalized.reconciled };
  } catch (error) {
    // O POST ja terminou. Antes de permitir retry, confirme o estado remoto para
    // impedir que uma falha apenas local provoque um segundo envio ao marketplace.
    if (conversation.marketplace === "mercado_livre" && conversation.conversation_type === "question") {
      const account = await getMercadoLivreAccountById(conversation.marketplace_account_id);
      const reconciled = await reconcileAnsweredMercadoLivreQuestion(conversation, account, requested.draftId);
      if (reconciled) return reconciled;
    }
    if (conversation.marketplace === "mercado_livre" && conversation.conversation_type === "post_sale") {
      const account = await getMercadoLivreAccountById(conversation.marketplace_account_id);
      const reconciled = await reconcileMercadoLivrePostSaleReply(conversation, account, text, requested.draftId, requested.requestedAt);
      if (reconciled) return reconciled;
    }
    throw error;
  }
}

export async function markConversationReplyOwnershipError(activity: Record<string, any>) {
  const conversationId = String(activity.requested_data?.conversationId || activity.source_id || "");
  const draftId = String(activity.requested_data?.draftId || "");

  if (!conversationId || !draftId || !draftId.startsWith("draft:")) return;

  await supabaseAdmin().from("marketplace_conversation_messages")
    .update({ status: "error" })
    .eq("conversation_id", conversationId)
    .eq("external_message_id", draftId)
    .eq("status", "queued")
    .throwOnError();
}

export async function markConversationReplyError(activity: Record<string, any>, message: string) {
  const conversationId = String(activity.requested_data?.conversationId || activity.source_id || "");
  if (!conversationId) return;
  const db = supabaseAdmin();
  const current = await db.from("marketplace_conversations").select("conversation_type,external_status,raw_data")
    .eq("id", conversationId).maybeSingle().throwOnError();
  // Rejecting a legacy chat job must not regress the official case projection.
  if (!current.data || !isChatConversation(current.data)) return;
  if (String(current.data?.external_status || "").toUpperCase() === "ANSWERED" || current.data?.raw_data?.answer) {
    await db.from("marketplace_conversations").update({ status: "answered", requires_response: false, unread: false, last_error: null, updated_at: new Date().toISOString() })
      .eq("id", conversationId).throwOnError();
    return;
  }
  await Promise.all([
    db.from("marketplace_conversations").update({ status: "error", requires_response: true, unread: true, last_error: message, updated_at: new Date().toISOString() }).eq("id", conversationId),
    db.from("marketplace_conversation_messages").update({ status: "error" }).eq("conversation_id", conversationId).eq("external_message_id", activity.requested_data?.draftId || "")
  ]);
}

async function reconcileAnsweredMercadoLivreQuestion(conversation: Record<string, any>, account: Account, draftId: unknown) {
  let question: Record<string, any>;
  try {
    question = await getMercadoLivreResource(`/questions/${encodeURIComponent(String(conversation.external_conversation_id))}?api_version=4`, account as any);
  } catch {
    return null;
  }
  if (!question.answer) return null;
  const reconciled = await persistMercadoLivreQuestion(question, account);
  await finalizeConversationReply({
    conversationId: conversation.id,
    draftId,
    remoteId: `answer:${question.id}`,
    text: String(question.answer.text || ""),
    sentAt: isoDate(question.answer.date_created) || new Date().toISOString(),
    remote: question.answer
  });
  return {
    conversationId: reconciled.id,
    messageId: `answer:${question.id}`,
    status: "sent",
    marketplace: "mercado_livre",
    reconciled: true
  };
}

async function finalizeConversationReply(input: {
  conversationId: string; draftId: unknown; remoteId: string; text: string; sentAt: string; remote: Record<string, any>;
}) {
  const result = await supabaseAdmin().rpc("finalize_marketplace_conversation_reply", {
    p_conversation_id: input.conversationId,
    p_draft_id: String(input.draftId || ""),
    p_external_message_id: input.remoteId,
    p_text: input.text,
    p_sent_at: input.sentAt,
    p_raw_data: input.remote
  }).throwOnError();
  return (result.data || { reconciled: false }) as { reconciled: boolean };
}

async function persistMercadoLivreQuestion(question: Record<string, any>, account: Account, cache?: ReconciliationRoundCache) {
  const db = supabaseAdmin();
  const listingId = String(question.item_id || "");
  const product = await findProduct(account.id, listingId, cache);
  const productColumns = marketplaceConversationProductColumns(product);
  const buyerId = String(question.from?.id || question.buyer_id || "");
  let buyerName = String(question.from?.nickname || question.from?.name || "");
  const buyerIdentity = buyerId ? await loadMercadoLivreBuyer(account, buyerId, cache) : null;
  if (buyerIdentity?.remote) {
    try {
      const buyer = buyerIdentity.remote;
      const nickname = String(buyer.nickname || buyerName || "");
      const realName = [buyer.first_name, buyer.last_name].map(value => String(value || "").trim()).filter(Boolean).join(" ");
      buyerName = realName ? `${titleCase(realName)}${nickname ? ` (${nickname})` : ""}` : nickname;
    } catch { /* dado pode estar protegido */ }
  }
  if (isRicherBuyerName(buyerIdentity?.existingName || "", buyerName)) buyerName = buyerIdentity?.existingName || buyerName;
  const externalStatus = String(question.status || "UNANSWERED").toUpperCase();
  const answered = Boolean(question.answer);
  const closed = isClosedQuestion(externalStatus);
  const removed = question.deleted_from_listing === true;
  const review = /REVIEW|BANNED|DISABLED/.test(externalStatus);
  const createdAt = isoDate(question.date_created) || new Date().toISOString();
  const conversation = await upsertConversation({
    marketplace: "mercado_livre", marketplace_account_id: account.id, external_conversation_id: String(question.id), conversation_type: "question",
    external_status: removed ? `${externalStatus} / REMOVED_FROM_LISTING` : externalStatus, status: answered ? "answered" : closed || removed ? "closed" : review ? "review" : "pending",
    requires_response: !answered && !closed && !removed && !review, unread: !answered && !closed && !removed && !review,
    buyer_id: buyerId || null, buyer_name: buyerName || null, listing_id: listingId || null,
    last_incoming_at: createdAt, last_outgoing_at: isoDate(question.answer?.date_created), last_message_at: isoDate(question.answer?.date_created) || createdAt,
    last_message_preview: String(question.answer?.text || question.text || "").slice(0, 240), raw_data: { ...question, item_permalink: product.item_permalink || null, marketplace_url: product.item_permalink ? `${product.item_permalink}#questions` : null }, ...productColumns
  });
  await upsertMessage(conversation.id, String(question.id), "incoming", String(question.text || ""), buyerId, buyerName, createdAt, question);
  if (question.answer) await upsertMessage(conversation.id, `answer:${question.id}`, "outgoing", String(question.answer.text || ""), String(account.seller_id || account.account_id || ""), account.name, isoDate(question.answer.date_created) || createdAt, question.answer);
  return conversation;
}

export class MercadoLivrePostSaleOwnershipError extends Error {
  constructor(readonly reason: "foreign_seller" | "conflict") {
    super(`Mercado Livre post-sale ownership: ${reason}`);
    this.name = "MercadoLivrePostSaleOwnershipError";
  }
}

function assertMercadoLivrePostSaleOwnership(
  remote: Record<string, any>,
  account: Account,
  context: Record<string, any> = {}
) {
  const sellerId = String(account.seller_id || account.account_id || "");

  const evidence = {
    messages: [
      remote,
      ...(Array.isArray(remote.messages) ? remote.messages : []),
      {
        seller_id: context.seller_id,
        conversation_path: context.conversation_path
      },
      {
        seller_id: context.sellerId,
        conversation_path: context.conversationPath
      }
    ]
  };

  const ownership = classifyMercadoLivrePostSaleOwnership(evidence, sellerId);

  if (ownership === "foreign_seller" || ownership === "conflict") {
    throw new MercadoLivrePostSaleOwnershipError(ownership);
  }
}

export async function persistMercadoLivrePostSale(remote: Record<string, any>, account: Account, context: Record<string, any> = {}, cache?: ReconciliationRoundCache) {
  assertMercadoLivrePostSaleOwnership(remote, account, context);
  const db = supabaseAdmin();
  const sellerId = String(context.sellerId || account.seller_id || account.account_id || "");
  const messages = normalizeMercadoLivrePostSale(remote, sellerId, account.id).sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  if (!messages.length) throw new Error("Mercado Livre não retornou mensagens pós-compra válidas.");
  const latest = messages[messages.length - 1];
  const packId = String(context.packId || context.pack_id || latest.packId || "");
  const orderId = String(context.orderId || context.order_id || latest.orderId || "");
  const conversationPath = String(context.conversationPath || context.conversation_path || latest.conversationPath || "") || null;
  const conversationType = String(latest.conversationType || "post_sale");
  const externalId = canonicalMercadoLivreConversationId({ conversationPath, packId, orderId, conversationType });
  const order = orderId ? await findOrder("mercado_livre", orderId, cache) : null;
  const incoming = latest.direction === "incoming";
  const status = String(remote.conversation_status?.status || remote.status || "active");
  const blocked = status.toLowerCase() === "blocked";
  const rejected = latest.status === "rejected" || String(latest.moderation?.status || "").toLowerCase() === "rejected";
  const counterpartyId = String(latest.counterpartyId || context.counterpartyId || "") || null;
  const conversationResult = await upsertConversationResult({
    marketplace: "mercado_livre", marketplace_account_id: account.id, external_conversation_id: externalId, conversation_type: "post_sale",
    external_status: rejected ? "rejected" : status, status: blocked || rejected ? "blocked" : incoming ? "pending" : "answered", requires_response: incoming && !blocked && !rejected, unread: incoming && !rejected,
    buyer_id: latest.isMessagingAgent ? null : counterpartyId, buyer_name: null, order_id: orderId || null,
    pack_id: packId || null, seller_id: sellerId || null, conversation_path: conversationPath,
    counterparty_id: counterpartyId, messaging_agent: messages.some(message => message.isMessagingAgent),
    last_incoming_at: messages.filter(message => message.direction === "incoming").at(-1)?.sentAt || null,
    last_outgoing_at: messages.filter(message => message.direction === "outgoing").at(-1)?.sentAt || null,
    last_message_at: latest.sentAt, last_message_preview: latest.text.slice(0, 240), raw_data: remote, ...marketplaceConversationProductColumns(order)
  });
  const conversation = conversationResult.data;
  const reconciliationStats = emptyReconciliationStats();
  reconciliationStats.conversationsInspected = 1;
  reconciliationStats.conversationsChanged = conversationResult.changed ? 1 : 0;
  reconciliationStats.messagesReceived = messages.length;
  for (const item of messages) {
    const action = await upsertMessage(conversation.id, item.messageId, item.direction, item.text, item.senderId || "", "", item.sentAt, item.raw, {
      accountId: account.id, externalKey: `ml-message:${item.messageId}`
    });
    incrementMessageStat(reconciliationStats, action);
  }
  if (reconciliationStats.messagesInserted || reconciliationStats.messagesUpdated) reconciliationStats.conversationsChanged = 1;
  return { ...conversation, reconciliationStats };
}

async function resolveAndPersistMercadoLivrePostSale(remote: Record<string, any>, account: Account, cache?: ReconciliationRoundCache, conversationLoaded = false) {
  assertMercadoLivrePostSaleOwnership(remote, account);
  const sellerId = String(account.seller_id || account.account_id || "");
  let normalized = normalizeMercadoLivrePostSale(remote, sellerId, account.id);
  if (!normalized.length) throw new Error("Detalhe da mensagem pós-compra não retornou message_id.");
  const seed = normalized[0];
  let orderId = seed.orderId;
  let packId = seed.packId;
  let conversationPath = seed.conversationPath;
  if (orderId && !packId) {
    const order = await getMercadoLivreOrder(orderId, account as any);
    assertMercadoLivrePostSaleOwnership({ seller_id: order.seller?.id }, account);
    packId = String(order.pack_id || orderId);
  }
  if (packId && !orderId) {
    orderId = await resolveMercadoLivrePackOrder(packId,
      () => getMercadoLivrePack(packId, account as any),
      orderIds => localMercadoLivreOrderForPack(supabaseAdmin(), account.id, packId, orderIds),
      error => {
        console.warn("[marketplace-worker] Mercado Livre pack not found; remote retry deferred", {
          accountId: account.id, packId, error: safeError(error)
        });
      }, account.id);
  }
  const resolvedSeller = seed.sellerId || sellerId;
  if (!conversationPath && packId && resolvedSeller) conversationPath = `/packs/${packId}/sellers/${resolvedSeller}`;
  if (conversationPath && !conversationLoaded) {
    const conversation = await getMercadoLivrePostSaleConversation(conversationPath, account as any);
    assertMercadoLivrePostSaleOwnership(conversation, account);
    const detailed = normalizeMercadoLivrePostSale(conversation, sellerId, account.id);
    if (detailed.length) { remote = conversation; normalized = detailed; }
  }
  return persistMercadoLivrePostSale(remote, account, { orderId, packId, sellerId: resolvedSeller, conversationPath }, cache);
}

async function syncMercadoLivreUnreadPostSale(account: Account) {
  const unread = await getMercadoLivreUnreadPostSaleMessages(account as any);
  const results = Array.isArray(unread.results) ? unread.results : [];
  let count = 0;
  for (const item of results) {
    const path = String(item.resource || item.path || "");
    if (!path) continue;
    try {
      assertMercadoLivrePostSaleOwnership({ conversation_path: path }, account);
      const remote = await getMercadoLivrePostSaleConversation(path, account as any);
      assertMercadoLivrePostSaleOwnership(remote, account, { conversation_path: path });
      await resolveAndPersistMercadoLivrePostSale(remote, account, undefined, true);
      count += 1;
    } catch (error) {
      if (!(error instanceof MercadoLivrePostSaleOwnershipError)) throw error;
      if (error.reason === "conflict") {
        console.warn("[marketplace-worker] ML post-sale ownership conflict", {
          accountId: account.id,
          reason: error.reason
        });
      }
      console.info("[marketplace-worker] ML post-sale conversation ignored", {
        accountId: account.id, reason: error.reason
      });
    }
  }
  return count;
}

async function syncMercadoLivreAccountIncremental(account: Account, cache: ReconciliationRoundCache) {
  const sellerId = String(account.seller_id || account.account_id || "");
  if (!sellerId) throw new Error(`Seller ID não configurado para ${account.name}.`);
  const reconciliation = emptyReconciliationStats();

  const recent = await getMercadoLivreResource(`/questions/search?seller_id=${encodeURIComponent(sellerId)}&api_version=4&limit=50&sort_fields=date_created&sort_types=DESC`, account as any);
  const questions = Array.isArray(recent.questions) ? recent.questions as Array<Record<string, any>> : [];
  const questionIds = questions.map(question => String(question.id || "")).filter(Boolean);
  const existingQuestions = questionIds.length
    ? await supabaseAdmin().from("marketplace_conversations").select("id,external_conversation_id,raw_data")
      .eq("marketplace", "mercado_livre").eq("marketplace_account_id", account.id)
      .eq("conversation_type", "question").in("external_conversation_id", questionIds).throwOnError()
    : { data: [] as Array<Record<string, any>> };
  const existingQuestionRows = existingQuestions.data || [];
  const revisions = new Map(existingQuestionRows.map(row => [String(row.external_conversation_id), mercadoLivreQuestionRevision(row.raw_data || {})]));
  const questionConversationIds = existingQuestionRows.map(row => String(row.id));
  const existingQuestionMessages = questionConversationIds.length
    ? await supabaseAdmin().from("marketplace_conversation_messages").select("conversation_id,external_message_id")
      .in("conversation_id", questionConversationIds).throwOnError()
    : { data: [] as Array<Record<string, any>> };
  const questionMessageKeys = new Set((existingQuestionMessages.data || []).map(row => `${row.conversation_id}:${row.external_message_id}`));
  const conversationIdByQuestion = new Map(existingQuestionRows.map(row => [String(row.external_conversation_id), String(row.id)]));
  let changedQuestions = 0;
  for (const question of questions) {
    const id = String(question.id || "");
    const conversationId = conversationIdByQuestion.get(id);
    const hasIncoming = conversationId ? questionMessageKeys.has(`${conversationId}:${id}`) : false;
    const hasAnswer = !question.answer || (conversationId ? questionMessageKeys.has(`${conversationId}:answer:${id}`) : false);
    if (!id || (revisions.get(id) === mercadoLivreQuestionRevision(question) && hasIncoming && hasAnswer)) continue;
    await persistMercadoLivreQuestion(question, account, cache);
    changedQuestions += 1;
  }

  const pendingQuestions = await pendingMarketplaceReconciliationRows("mercado_livre", account.id, "question", 5);
  const pendingQuestionResult = await reconcilePendingMercadoLivreQuestions(
    pendingQuestions as PendingMercadoLivreQuestion[],
    new Set(questionIds),
    {
      loadQuestion: questionId => getMercadoLivreResource(`/questions/${encodeURIComponent(questionId)}?api_version=4`, account as any),
      persistQuestion: question => persistMercadoLivreQuestion(question, account, cache),
      markReconciled: markMercadoLivreConversationReconciled,
      markUnavailable: markMercadoLivreQuestionUnavailable
    }
  );
  changedQuestions += pendingQuestionResult.changedQuestions;
  const { checkedQuestions } = pendingQuestionResult;

  const unread = await getMercadoLivreUnreadPostSaleMessages(account as any);
  const unreadItems = Array.isArray(unread.results) ? unread.results as Array<Record<string, any>> : [];
  const checkedPaths = new Set<string>();
  let changedPostSale = 0;
  for (const item of unreadItems) {
    const path = String(item.resource || item.path || "");
    if (!path || checkedPaths.has(path)) continue;
    checkedPaths.add(path);
    try {
      assertMercadoLivrePostSaleOwnership({ conversation_path: path }, account);
      const remote = await getMercadoLivrePostSaleConversation(path, account as any);
      assertMercadoLivrePostSaleOwnership(remote, account, { conversation_path: path });
      const persisted = await resolveAndPersistMercadoLivrePostSale(remote, account, cache, true);
      mergeReconciliationStats(reconciliation, persisted.reconciliationStats);
      changedPostSale += 1;
    } catch (error) {
      if (!(error instanceof MercadoLivrePostSaleOwnershipError)) throw error;
      if (error.reason === "conflict") {
        console.warn("[marketplace-worker] ML post-sale ownership conflict", {
          accountId: account.id,
          reason: error.reason
        });
      }
      console.info("[marketplace-worker] ML incremental post-sale conversation ignored", {
        accountId: account.id, reason: error.reason
      });
    }
  }

  const pendingPostSale = await pendingMarketplaceReconciliationRows("mercado_livre", account.id, "post_sale", 5);
  let checkedPostSale = 0;
  for (const conversation of pendingPostSale) {
    try {
      assertMercadoLivrePostSaleOwnership(conversation.raw_data || {}, account, conversation);
    } catch (error) {
      if (!(error instanceof MercadoLivrePostSaleOwnershipError)) throw error;
      if (error.reason === "conflict") {
        console.warn("[marketplace-worker] ML post-sale ownership conflict", {
          accountId: account.id,
          reason: error.reason
        });
      }
      console.info("[marketplace-worker] ML historical post-sale conversation ignored", {
        accountId: account.id, conversationId: conversation.id, reason: error.reason
      });
      await markMercadoLivreConversationReconciled(String(conversation.id));
      continue;
    }

    const path = String(conversation.conversation_path || (conversation.pack_id && conversation.seller_id ? `/packs/${conversation.pack_id}/sellers/${conversation.seller_id}` : ""));

    let remote: Record<string, any> | null = null;

    if (path && !checkedPaths.has(path)) {
      remote = await getMercadoLivrePostSaleConversation(path, account as any);

      try {
        assertMercadoLivrePostSaleOwnership(remote, account, conversation);
        assertMercadoLivrePostSaleOwnership(remote, account, { conversation_path: path });
      } catch (error) {
        if (!(error instanceof MercadoLivrePostSaleOwnershipError)) throw error;
      if (error.reason === "conflict") {
        console.warn("[marketplace-worker] ML post-sale ownership conflict", {
          accountId: account.id,
          reason: error.reason
        });
      }
        console.info("[marketplace-worker] ML historical remote conversation ignored", {
          accountId: account.id, conversationId: conversation.id, reason: error.reason
        });
        await markMercadoLivreConversationReconciled(String(conversation.id));
        continue;
      }
    }

    if (!conversation.order_id && conversation.pack_id && (!path || remote)) {
      const local = await localMercadoLivreOrderForPack(supabaseAdmin(), account.id, String(conversation.pack_id));
      if (local.orderId) {
        const linked = await linkMercadoLivreConversationOrder(supabaseAdmin(), {
          id: String(conversation.id), marketplace_account_id: account.id, pack_id: String(conversation.pack_id)
        }, local.orderId);
        if (linked.data?.length) {
          conversation.order_id = local.orderId;
          console.info("[marketplace-worker] ML post-sale order linked", linked.data[0]);
        }
      }
    }

    if (remote) {
      if (await mercadoLivrePostSaleNeedsPersistence(conversation, remote, sellerId)) {
        const persisted = await persistMercadoLivrePostSale(remote, account, conversation, cache);
        mergeReconciliationStats(reconciliation, persisted.reconciliationStats);
        changedPostSale += 1;
      }
      checkedPaths.add(path);
    }
    await markMercadoLivreConversationReconciled(String(conversation.id));
    checkedPostSale += 1;
  }

  return { recentQuestions: questions.length, changedQuestions, checkedQuestions, unreadConversations: unreadItems.length, checkedPostSale, changedPostSale, reconciliation };
}

async function mercadoLivrePostSaleNeedsPersistence(conversation: Record<string, any>, remote: Record<string, any>, sellerId: string) {
  if (mercadoLivrePostSaleRevision(conversation.raw_data || {}, sellerId) !== mercadoLivrePostSaleRevision(remote, sellerId)) return true;
  const expected = normalizeMercadoLivrePostSale(remote, sellerId).map(message => message.messageId);
  if (!expected.length) return false;
  const existing = await supabaseAdmin().from("marketplace_conversation_messages").select("external_message_id")
    .eq("conversation_id", conversation.id).in("external_message_id", expected).throwOnError();
  return new Set((existing.data || []).map(row => String(row.external_message_id))).size !== new Set(expected).size;
}

async function pendingMarketplaceReconciliationRows(marketplace: "mercado_livre" | "shopee", accountId: string, conversationType: "question" | "post_sale" | "chat", limit: number) {
  const columns = conversationType === "post_sale"
    ? "id,marketplace_account_id,order_id,conversation_path,pack_id,seller_id,raw_data"
    : "id,external_conversation_id,raw_data";
  const result = await supabaseAdmin().from("marketplace_conversations")
    .select(columns)
    .eq("marketplace", marketplace).eq("marketplace_account_id", accountId)
    .eq("conversation_type", conversationType).eq("requires_response", true)
    .order("last_reconciled_at", { ascending: true, nullsFirst: true }).order("last_message_at", { ascending: false })
    .limit(limit).throwOnError();
  return (result.data || []) as Array<Record<string, any>>;
}

async function pendingShopeeReconciliationRows(accountId: string, limit: number) {
  const result = await supabaseAdmin().from("marketplace_conversations")
    .select("id,external_conversation_id,raw_data")
    .eq("marketplace", "shopee").eq("marketplace_account_id", accountId).eq("conversation_type", "chat").is("shopee_deleted_at", null)
    .or("requires_response.eq.true,and(product_id.is.null,listing_id.not.is.null),and(product_id.is.null,order_id.not.is.null)")
    .order("last_reconciled_at", { ascending: true, nullsFirst: true }).order("last_message_at", { ascending: false })
    .limit(limit).throwOnError();
  return result.data || [];
}

async function markMercadoLivreConversationReconciled(conversationId: string) {
  await supabaseAdmin().from("marketplace_conversations")
    .update({ last_reconciled_at: new Date().toISOString() }).eq("id", conversationId).throwOnError();
}

async function markMercadoLivreQuestionUnavailable(conversationId: string, error: unknown) {
  const now = new Date().toISOString();
  const detail = error instanceof Error ? error.message : String(error);
  await supabaseAdmin().from("marketplace_conversations").update({
    status: "closed",
    external_status: "NOT_FOUND / REMOTE_UNAVAILABLE",
    requires_response: false,
    unread: false,
    last_error: detail,
    last_reconciled_at: now,
    updated_at: now
  }).eq("id", conversationId).throwOnError();
}

async function syncShopeeConversationsIncremental(account: ShopeeAccountConfig, cache: ReconciliationRoundCache) {
  const context = await shopeeContext(account);
  const { client, token, shopId } = context;
  const payload = await client.getConversationList(token, shopId, "", 50);
  const response = payload.response as Record<string, any> | undefined;
  const recent = (response?.conversation_list || response?.conversations || response?.conversation || []) as Array<Record<string, any>>;
  const ids = recent.map(item => String(item.conversation_id || item.id || "")).filter(Boolean);
  const existing = ids.length
    ? await supabaseAdmin().from("marketplace_conversations").select("external_conversation_id,external_status,last_message_at")
      .eq("marketplace", "shopee").eq("marketplace_account_id", account.id).in("external_conversation_id", ids).throwOnError()
    : { data: [] as Array<Record<string, any>> };
  const localById = new Map((existing.data || []).map(row => [String(row.external_conversation_id), row]));
  const recentCandidates: ShopeeCandidate[] = [];
  for (const item of recent) {
    const id = String(item.conversation_id || item.id || "");
    if (!id) continue;
    const local = localById.get(id);
    const remoteAt = shopeeDate(item.last_message || item) || "";
    const remoteStatus = String(item.status || item.conversation_status || "");
    const shouldSync = !local || Number(item.unread_count || 0) > 0 || (remoteAt && remoteAt > String(local.last_message_at || "")) || (remoteStatus && remoteStatus !== String(local.external_status || ""));
    if (shouldSync) recentCandidates.push({ id, seed: item });
  }

  const pending = await pendingShopeeReconciliationRows(account.id, 5);
  const recentIds = new Set(recentCandidates.map(candidate => candidate.id));
  const pendingCandidates = pending
    .map(conversation => ({ id: String(conversation.external_conversation_id || ""), seed: conversation.raw_data || {} }))
    .filter(candidate => candidate.id && !recentIds.has(candidate.id));
  const candidates = uniqueShopeeCandidates([...recentCandidates, ...pendingCandidates]);
  const snapshots = await loadShopeeConversationSnapshots(account.id, candidates.map(candidate => candidate.id));
  const reconciliation = await syncShopeeCandidates(account, context, candidates, snapshots, 1, cache);
  let rotated = 0;
  for (const conversation of pending) {
    await markMercadoLivreConversationReconciled(String(conversation.id));
    rotated += 1;
  }
  return { recentConversations: recent.length, changed: reconciliation.conversationsChanged, rotated, reconciliation };
}

function resolveReplyRecipient(conversation: Record<string, any>, sellerId: string) {
  const explicit = String(conversation.counterparty_id || "");
  if (explicit && explicit !== sellerId) return explicit;
  const pathType = parseMercadoLivreConversationPath(String(conversation.conversation_path || "")).conversationType;
  if (conversation.messaging_agent || pathType) return MLB_MESSAGING_AGENT_ID;
  const buyer = String(conversation.buyer_id || "");
  return buyer && buyer !== sellerId ? buyer : "";
}

async function reconcileMercadoLivrePostSaleReply(conversation: Record<string, any>, account: Account, text: string, draftId: unknown, requestedAt: unknown) {
  const path = String(conversation.conversation_path || (conversation.pack_id && conversation.seller_id ? `/packs/${conversation.pack_id}/sellers/${conversation.seller_id}` : ""));
  if (!path) return null;
  try {
    assertMercadoLivrePostSaleOwnership(conversation.raw_data || {}, account, conversation);
    const remote = await getMercadoLivrePostSaleConversation(path, account as any);
    assertMercadoLivrePostSaleOwnership(remote, account, conversation);
    assertMercadoLivrePostSaleOwnership(remote, account, { conversation_path: path });
    const since = new Date(String(requestedAt || 0)).getTime() - 60_000;
    const match = normalizeMercadoLivrePostSale(remote, String(conversation.seller_id || account.seller_id || account.account_id || ""), account.id)
      .find(message => message.direction === "outgoing" && message.text === text && new Date(message.sentAt).getTime() >= since);
    if (!match) return null;
    await persistMercadoLivrePostSale(remote, account, conversation);
    await finalizeConversationReply({ conversationId: conversation.id, draftId, remoteId: match.messageId, text: match.text, sentAt: match.sentAt, remote: match.raw });
    return { conversationId: conversation.id, messageId: match.messageId, status: "sent", marketplace: "mercado_livre", reconciled: true };
  } catch (error) {
    if (error instanceof MercadoLivrePostSaleOwnershipError) throw error;
    return null;
  }
}

async function syncShopeeConversationList(account: ShopeeAccountConfig) {
  const context = await shopeeContext(account);
  const { client, token, shopId } = context;
  let cursor = "";
  const seen = new Set<string>();
  const conversations: Array<{ id: string; item: Record<string, any> }> = [];
  for (let page = 0; page < 6; page += 1) {
    const payload = await client.getConversationList(token, shopId, cursor);
    const response = payload.response as Record<string, any> | undefined;
    const list = (response?.conversation_list || response?.conversations || response?.conversation || []) as Array<Record<string, any>>;
    for (const item of list) {
      const conversationId = String(item.conversation_id || item.id || "");
      if (!conversationId || seen.has(conversationId)) continue;
      seen.add(conversationId);
      conversations.push({ id: conversationId, item });
    }
    const pageResult = response?.page_result || response?.page_info || {};
    const nextCursor = pageResult.next_cursor || response?.next_cursor || {};
    const next = String(nextCursor.next_message_time_nano || nextCursor.next_timestamp_nano || pageResult.next_timestamp_nano || "");
    if (!pageResult.more || !next || next === cursor || list.length === 0) break;
    cursor = next;
  }
  const candidates = conversations.map(entry => ({ id: entry.id, seed: entry.item }));
  const snapshots = await loadShopeeConversationSnapshots(account.id, candidates.map(candidate => candidate.id));
  await syncShopeeCandidates(account, context, candidates, snapshots, 5);
  return conversations.length;
}

async function prepareShopeeConversation(account: ShopeeAccountConfig, context: ShopeeContext, conversationId: string,
  seed: Record<string, any>, existing: Record<string, any> | null): Promise<PreparedShopeeConversation> {
  const { client, token, shopId } = context;
  const [detailPayload, messagePayload] = await Promise.all([
    client.getConversation(token, shopId, conversationId).catch(() => ({ response: seed })),
    client.getConversationMessages(token, shopId, conversationId).catch(() => ({ response: { messages: seed.messages || [] } }))
  ]);
  const detail = ((detailPayload.response as any)?.conversation || detailPayload.response || seed) as Record<string, any>;
  const response = messagePayload.response as Record<string, any> | undefined;
  const messages = ((response?.messages || response?.message_list || response?.message || []) as Array<Record<string, any>>)
    .sort(compareShopeeMessages);
  const latest = messages[messages.length - 1] || detail.last_message || seed;
  const buyerId = String(detail.to_id || detail.peer_id || detail.buyer_id || latest.from_id || latest.sender_id || "");
  const activity = shopeeConversationActivity(messages, item => isShopeeSellerMessage(item, account));
  const stateMessage = activity.latest || latest;
  const hasSenderInformation = activity.latest ? hasShopeeSenderInformation(activity.latest) : hasShopeeSenderInformation(latest);
  const incoming = activity.direction
    ? activity.direction === "incoming"
    : isShopeeOutOfStockReminder(latest)
      ? Boolean(existing?.requires_response)
    : hasSenderInformation
      ? !isShopeeSellerMessage(stateMessage, account)
      : existing?.requires_response ?? Number(detail.unread_count ?? seed.unread_count ?? 0) > 0;
  const onlySystemActivity = !activity.direction && isShopeeOutOfStockReminder(latest);
  const requiresResponse = onlySystemActivity ? Boolean(existing?.requires_response) : incoming;
  const unreadCount = detail.unread_count ?? seed.unread_count;
  const unread = unreadCount !== undefined && Number.isFinite(Number(unreadCount))
    ? Number(unreadCount) > 0 : onlySystemActivity ? Boolean(existing?.unread) : incoming;
  const { orderSn } = shopeeConversationReferences(messages.length ? messages : [latest], detail, seed);
  // Referências de anúncio em mensagens pertencem somente ao card daquela mensagem.
  // Apenas o contexto próprio da conversa pode definir ou trocar seu produto principal.
  const itemId = String(detail.item_id || seed.item_id || "");
  const sentAt = shopeeDate(stateMessage) || shopeeDate(latest) || new Date().toISOString();
  const externalStatus = detail.status ? String(detail.status) : "NOT_INFORMED";
  const status = onlySystemActivity && existing?.status
    ? existing.status
    : incoming ? "pending" : "answered";
  const preview = shopeeMessageText(stateMessage).slice(0, 240);
  const productIdentityChanged = Boolean(existing && (
    itemId && String(existing.listing_id || "") !== itemId
    || !itemId && orderSn && String(existing.order_id || "") !== orderSn
  ));
  const preservedProduct = existing && !productIdentityChanged ? {
    product_id: existing.product_id, sku: existing.sku, product_title: existing.product_title,
    product_price: existing.product_price, available_stock: existing.available_stock,
    product_status: existing.product_status, product_image_url: existing.product_image_url,
    purchased_at: existing.purchased_at
  } : productIdentityChanged ? {
    product_id: null, sku: null, product_title: null, product_price: null,
    available_stock: null, product_status: null, product_image_url: null, purchased_at: null
  } : {};
  const conversationInput = reconcileShopeeChatManagement({
    marketplace: "shopee", marketplace_account_id: account.id, external_conversation_id: conversationId, conversation_type: "chat",
    external_status: externalStatus, status, requires_response: requiresResponse, unread,
    buyer_id: buyerId || null, buyer_name: String(detail.to_name || detail.peer_name || detail.buyer_username || "") || null,
    listing_id: itemId || existing?.listing_id || null, order_id: orderSn || existing?.order_id || null,
    last_incoming_at: shopeeDate(activity.latestIncoming || {}) || existing?.last_incoming_at || (incoming ? sentAt : null),
    last_outgoing_at: shopeeDate(activity.latestOutgoing || {}) || existing?.last_outgoing_at || (!incoming ? sentAt : null),
    last_message_at: onlySystemActivity && existing?.last_message_at ? existing.last_message_at : sentAt,
    last_message_preview: onlySystemActivity && existing?.last_message_preview != null ? existing.last_message_preview : preview,
    shopee_last_message_id: latestShopeeMessageId([...messages, { message_id: detail.latest_message_id }]) || existing?.shopee_last_message_id || null,
    shopee_last_incoming_message_id: latestShopeeMessageId(messages.filter(item => shopeeMessageDirection(item, isShopeeSellerMessage(item, account)) === "incoming")) || existing?.shopee_last_incoming_message_id || null,
    raw_data: { ...detail, marketplace_url: "https://seller.shopee.com.br/webchat" }, ...preservedProduct
  }, existing);
  const desiredMessages = messages.map((item): MarketplaceMessageWrite => {
    const direction = shopeeMessageDirection(item, isShopeeSellerMessage(item, account));
    return messageWrite(String(existing?.id || ""), String(item.message_id || item.id || hash(item)), direction,
      shopeeMessageText(item), direction === "system" ? "" : String(item.from_id || item.sender_id || ""),
      direction === "system" ? "Shopee" : direction === "outgoing" ? account.name : String(detail.to_name || detail.peer_name || ""),
      shopeeDate(item) || sentAt, item);
  });
  const plan = planMarketplaceMessageWrites(desiredMessages, existing?.marketplace_conversation_messages || []);
  const conversationChanged = marketplaceConversationChanged(existing, conversationInput);
  const stats: ReconciliationStats = {
    candidateConversations: 0,
    snapshotsLoaded: 0,
    conversationsInspected: 1,
    conversationsChanged: conversationChanged || plan.inserted.length > 0 || plan.updated.length > 0 ? 1 : 0,
    messagesReceived: messages.length,
    messagesInserted: plan.inserted.length,
    messagesUpdated: plan.updated.length,
    messagesUnchanged: plan.unchanged.length,
    productLookupsNeeded: 0,
    productLookupsLoaded: 0,
    productLookupErrors: 0
  };
  return { existing, conversationInput, plan, itemId, orderSn, stats };
}

async function persistPreparedShopeeConversation(prepared: PreparedShopeeConversation) {
  const { existing, conversationInput, plan, stats } = prepared;
  if (!stats.conversationsChanged) return { conversation: existing, stats };
  const db = supabaseAdmin();
  const conversationChanged = marketplaceConversationChanged(existing, conversationInput);
  const conversation = conversationChanged
    ? (await upsertConversationResult(conversationInput, existing)).data
    : existing;
  if (!conversation) throw new Error(`Conversa Shopee ${conversationInput.external_conversation_id} não pôde ser persistida.`);
  const withConversationId = (rows: MarketplaceMessageWrite[]) => rows.map(row => ({ ...row, conversation_id: conversation.id }));
  if (plan.inserted.length) {
    await db.from("marketplace_conversation_messages").upsert(withConversationId(plan.inserted), {
      onConflict: "conversation_id,external_message_id", ignoreDuplicates: true
    }).throwOnError();
  }
  if (plan.updated.length) {
    await db.from("marketplace_conversation_messages").upsert(withConversationId(plan.updated), {
      onConflict: "conversation_id,external_message_id"
    }).throwOnError();
  }
  return { conversation, stats };
}

async function syncShopeeCandidates(account: ShopeeAccountConfig, context: ShopeeContext, candidates: ShopeeCandidate[],
  snapshots: Map<string, Record<string, any>>, concurrency = 1, cache?: ReconciliationRoundCache) {
  const prepared: PreparedShopeeConversation[] = [];
  for (let index = 0; index < candidates.length; index += concurrency) {
    const batch = candidates.slice(index, index + concurrency);
    prepared.push(...await Promise.all(batch.map(candidate => prepareShopeeConversation(
      account,
      context,
      candidate.id,
      candidate.seed,
      snapshots.get(shopeeSnapshotKey(account.id, candidate.id)) || null
    ))));
  }
  const reconciliation = emptyReconciliationStats();
  reconciliation.candidateConversations = candidates.length;
  reconciliation.snapshotsLoaded = snapshots.size;
  await persistBeforeOptionalEnrichment(async () => {
    const persisted: Array<{ prepared: PreparedShopeeConversation; conversation: Record<string, any> }> = [];
    for (const item of prepared) {
      const result = await persistPreparedShopeeConversation(item);
      mergeReconciliationStats(reconciliation, result.stats);
      if (result.conversation) persisted.push({ prepared: item, conversation: result.conversation });
    }
    return persisted;
  }, async persisted => {
    await enrichShopeeConversationProducts(account.id, persisted, reconciliation, cache);
  }, error => {
    reconciliation.productLookupErrors += 1;
    console.error("[marketplace-worker] Unexpected Shopee product enrichment failure", {
      accountId: account.id, error: safeError(error)
    });
  });
  console.info("[marketplace-worker] Shopee reconciliation", { accountId: account.id, ...reconciliation });
  return reconciliation;
}

async function enrichShopeeConversationProducts(accountId: string,
  persisted: Array<{ prepared: PreparedShopeeConversation; conversation: Record<string, any> }>, stats: ReconciliationStats,
  cache?: ReconciliationRoundCache) {
  const itemEntries = persisted.filter(({ prepared, conversation }) =>
    shopeeProductLookupNeeded(conversation, prepared.itemId));
  const itemIds = [...new Set(itemEntries.map(({ prepared }) => prepared.itemId).filter(Boolean))];
  const orderEntries = persisted.filter(({ prepared, conversation }) =>
    !prepared.itemId && prepared.orderSn && !conversation.product_id);
  stats.productLookupsNeeded += itemIds.length + orderEntries.length;

  let products = new Map<string, Record<string, any>>();
  if (itemIds.length) {
    try {
      products = await loadShopeeProducts(accountId, itemIds, cache);
      stats.productLookupsLoaded += products.size;
    } catch (error) {
      stats.productLookupErrors += 1;
      console.error("[marketplace-worker] Shopee product enrichment failed", {
        accountId, itemCount: itemIds.length, error: safeError(error)
      });
    }
  }

  for (const entry of itemEntries) {
    const product = products.get(entry.prepared.itemId);
    if (!product) continue;
    try {
      await upsertConversationResult({
        ...entry.prepared.conversationInput,
        ...marketplaceConversationProductColumns(product)
      }, entry.conversation);
    } catch (error) {
      stats.productLookupErrors += 1;
      console.error("[marketplace-worker] Shopee product enrichment persistence failed", {
        accountId, conversationId: entry.prepared.conversationInput.external_conversation_id, error: safeError(error)
      });
    }
  }

  const orderProducts = await loadOrderProducts("shopee", orderEntries.map(entry => entry.prepared.orderSn), cache);
  stats.productLookupsLoaded += orderProducts.size;
  for (const entry of orderEntries) {
    try {
      const product = orderProducts.get(entry.prepared.orderSn);
      if (!product) continue;
      await upsertConversationResult({
        ...entry.prepared.conversationInput,
        ...marketplaceConversationProductColumns(product)
      }, entry.conversation);
    } catch (error) {
      stats.productLookupErrors += 1;
      console.error("[marketplace-worker] Shopee order product enrichment failed", {
        accountId, conversationId: entry.prepared.conversationInput.external_conversation_id, error: safeError(error)
      });
    }
  }
}

async function loadShopeeConversationSnapshots(accountId: string, externalConversationIds: string[]) {
  const rows = await loadUniqueValuesInChunks(externalConversationIds, async ids => {
    const result = await supabaseAdmin().from("marketplace_conversations")
      .select(SHOPEE_CONVERSATION_SNAPSHOT_SELECT)
      .eq("marketplace", "shopee").eq("marketplace_account_id", accountId)
      .in("external_conversation_id", ids).throwOnError();
    return (result.data || []) as Array<Record<string, any>>;
  });
  return mapShopeeConversationSnapshots(rows);
}

async function loadShopeeProducts(accountId: string, itemIds: string[], cache?: ReconciliationRoundCache) {
  const products = new Map<string, Record<string, any>>();
  if (cache) {
    for (const itemId of itemIds) {
      const cached = cache.productsByListing.get(`${accountId}:${itemId}`);
      if (cached) {
        const product = await cached;
        if (Object.keys(product).length) products.set(itemId, product);
      }
    }
  }
  const missingItemIds = cache ? itemIds.filter(itemId => !cache.productsByListing.has(`${accountId}:${itemId}`)) : itemIds;
  const rows = await loadUniqueValuesInChunks(missingItemIds, async ids => {
    const result = await supabaseAdmin().from("product_marketplaces")
      .select(SHOPEE_PRODUCT_LOOKUP_SELECT)
      .eq("marketplace_account_id", accountId).in("marketplace_product_id", ids).throwOnError();
    return (result.data || []) as Array<Record<string, any>>;
  });
  const loaded = new Map(rows.map(row => [String(row.marketplace_product_id), shopeeProductEnrichment(row)]));
  for (const itemId of missingItemIds) {
    const product = loaded.get(itemId) || {};
    if (cache) cache.productsByListing.set(`${accountId}:${itemId}`, Promise.resolve(product));
    if (Object.keys(product).length) products.set(itemId, product);
  }
  return products;
}

async function upsertConversation(input: Record<string, any>) {
  return (await upsertConversationResult(input)).data;
}

async function upsertConversationResult(input: Record<string, any>, existingSnapshot?: Record<string, any> | null) {
  const now = new Date().toISOString();
  const db = supabaseAdmin();
  const existing = existingSnapshot === undefined
    ? await db.from("marketplace_conversations")
      .select("*")
      .eq("marketplace", input.marketplace)
      .eq("marketplace_account_id", input.marketplace_account_id)
      .eq("external_conversation_id", input.external_conversation_id)
      .maybeSingle()
    : { data: existingSnapshot, error: null };
  if (existing.error) throw new Error(existing.error.message);
  input = preserveMercadoLivreOrderLink(input, existing.data);
  const reviewedAt = existing.data?.reviewed_at ? new Date(existing.data.reviewed_at).getTime() : 0;
  const incomingAt = input.last_message_at ? new Date(input.last_message_at).getTime() : 0;
  if (reviewedAt && incomingAt <= reviewedAt) {
    input = { ...input, status: "answered", requires_response: false, unread: false, reviewed_at: existing.data?.reviewed_at };
  }
  if (!marketplaceConversationChanged(existing.data, input)) return { data: existing.data, changed: false };
  const result = await db.from("marketplace_conversations")
    .upsert({ ...input, updated_at: now }, { onConflict: "marketplace,marketplace_account_id,external_conversation_id" })
    .select(existingSnapshot === undefined ? "*" : SHOPEE_CONVERSATION_SNAPSHOT_FIELDS.join(","))
    .single();
  if (result.error) throw new Error(result.error.message);
  return { data: result.data, changed: true };
}

async function upsertMessage(conversationId: string, externalId: string, direction: string, text: string, senderId: string, senderName: string, sentAt: string, raw: Record<string, any>, identity?: { accountId: string; externalKey: string }) {
  const db = supabaseAdmin();
  const desired = messageWrite(conversationId, externalId, direction, text, senderId, senderName, sentAt, raw, identity);
  if (identity) {
    const existing: any = await db.from("marketplace_conversation_messages").select(MESSAGE_SNAPSHOT_SELECT)
      .eq("marketplace_account_id", identity.accountId).eq("external_message_key", identity.externalKey).maybeSingle().throwOnError();
    if (existing.data) {
      if (!marketplaceMessageChanged(existing.data, desired)) return "unchanged" as const;
      await db.from("marketplace_conversation_messages").update(desired)
        .eq("id", existing.data.id).throwOnError();
      return "updated" as const;
    }
  }
  await db.from("marketplace_conversation_messages").upsert(desired, {
    onConflict: "conversation_id,external_message_id", ignoreDuplicates: true
  }).throwOnError();
  return "inserted" as const;
}

function messageWrite(conversationId: string, externalId: string, direction: string, text: string, senderId: string, senderName: string,
  sentAt: string, raw: Record<string, any>, identity?: { accountId: string; externalKey: string }): MarketplaceMessageWrite {
  return {
    conversation_id: conversationId,
    external_message_id: externalId,
    direction,
    message_type: marketplaceMessageType(raw),
    text,
    sender_id: senderId || null,
    sender_name: senderName || null,
    sent_at: sentAt,
    status: direction === "outgoing" ? "sent" : "received",
    raw_data: raw,
    marketplace_account_id: identity?.accountId || null,
    external_message_key: identity?.externalKey || null
  };
}

function incrementMessageStat(stats: ReconciliationStats, action: "inserted" | "updated" | "unchanged") {
  if (action === "inserted") stats.messagesInserted += 1;
  else if (action === "updated") stats.messagesUpdated += 1;
  else stats.messagesUnchanged += 1;
}

function mergeReconciliationStats(target: ReconciliationStats, source: ReconciliationStats) {
  target.candidateConversations += source.candidateConversations;
  target.snapshotsLoaded += source.snapshotsLoaded;
  target.conversationsInspected += source.conversationsInspected;
  target.conversationsChanged += source.conversationsChanged;
  target.messagesReceived += source.messagesReceived;
  target.messagesInserted += source.messagesInserted;
  target.messagesUpdated += source.messagesUpdated;
  target.messagesUnchanged += source.messagesUnchanged;
  target.productLookupsNeeded += source.productLookupsNeeded;
  target.productLookupsLoaded += source.productLookupsLoaded;
  target.productLookupErrors += source.productLookupErrors;
}

const MERCADO_LIVRE_PRODUCT_LOOKUP_SELECT =
  "marketplace_product_id,product_id,sku,titulo_marketplace,valor_marketplace,status_anuncio,raw_data,products(title,price,estoque(estoque_disponivel))";

async function findProduct(accountId: string, listingId: string, cache?: ReconciliationRoundCache) {
  if (!listingId) return {};
  const key = `${accountId}:${listingId}`;
  const load = async () => {
    const link = await supabaseAdmin().from("product_marketplaces").select(MERCADO_LIVRE_PRODUCT_LOOKUP_SELECT)
      .eq("marketplace_account_id", accountId).eq("marketplace_product_id", listingId).maybeSingle().throwOnError();
    return shopeeProductEnrichment(link.data as Record<string, any> | null);
  };
  if (!cache) return load();
  return cachedRoundLookup(cache.productsByListing, key, load);
}

async function findOrder(marketplace: string, orderId: string, cache?: ReconciliationRoundCache) {
  const key = `${marketplace}:${orderId}`;
  const load = async () => {
    const sale = await supabaseAdmin().from("venda").select("order_id,data_venda,raw_data,venda_item(sku,valor_unitario,raw_data)").eq("marketplace", marketplace).eq("order_id", orderId).maybeSingle();
    const item: any = (sale.data as any)?.venda_item?.[0];
    if (!item) return null;
    const product = await findProductBySku(String(item.sku || ""), cache);
    const listingId = String(item.raw_data?.item?.id || item.raw_data?.item_id || (sale.data as any)?.raw_data?.order_items?.[0]?.item?.id || "") || null;
    return { order_id: orderId, listing_id: listingId, purchased_at: (sale.data as any)?.data_venda, product_id: product?.id, sku: item.sku, product_title: product?.title, product_price: item.valor_unitario || product?.price, available_stock: product?.estoque?.estoque_disponivel };
  };
  if (!cache) return load();
  return cachedRoundLookup(cache.orders, key, load);
}

async function findProductBySku(sku: string, cache?: ReconciliationRoundCache) {
  if (!sku) return null;
  const load = async () => {
    const result = await supabaseAdmin().from("products").select("id,sku,title,price,estoque(estoque_disponivel)").eq("sku", sku).maybeSingle();
    return result.data as Record<string, any> | null;
  };
  if (!cache) return load();
  return cachedRoundLookup(cache.productsBySku, sku, load);
}

async function loadOrderProducts(marketplace: string, orderIds: string[], cache?: ReconciliationRoundCache) {
  const uniqueOrderIds = [...new Set(orderIds.filter(Boolean))];
  if (!uniqueOrderIds.length) return new Map<string, Record<string, any>>();
  const cachedOrders = new Map<string, Record<string, any>>();
  if (cache) {
    for (const orderId of uniqueOrderIds) {
      const cached = cache.orders.get(`${marketplace}:${orderId}`);
      if (cached) {
        const order = await cached;
        if (order) cachedOrders.set(orderId, order);
      }
    }
  }
  const missingOrderIds = cache ? uniqueOrderIds.filter(orderId => !cache.orders.has(`${marketplace}:${orderId}`)) : uniqueOrderIds;
  if (!missingOrderIds.length) return cachedOrders;
  const db = supabaseAdmin();
  const sales = await db.from("venda")
    .select("order_id,data_venda,venda_item(sku,valor_unitario)")
    .eq("marketplace", marketplace).in("order_id", missingOrderIds).throwOnError();
  const skus = [...new Set((sales.data || []).flatMap((sale: any) => sale.venda_item || [])
    .map((item: any) => String(item.sku || "")).filter(Boolean))];
  const cachedProducts = cache
    ? (await Promise.all(skus.filter(sku => cache.productsBySku.has(sku)).map(sku => cache.productsBySku.get(sku)!))).filter((row): row is Record<string, any> => Boolean(row))
    : [];
  const missingSkus = cache ? skus.filter(sku => !cache.productsBySku.has(sku)) : skus;
  const productResult = missingSkus.length
    ? await db.from("products").select("id,sku,title,price,estoque(estoque_disponivel)").in("sku", missingSkus).throwOnError()
    : { data: [] as Array<Record<string, any>> };
  const loadedProducts = (productResult.data || []) as Array<Record<string, any>>;
  if (cache) {
    const loadedBySku = new Map(loadedProducts.map(row => [String(row.sku), row]));
    for (const sku of missingSkus) cache.productsBySku.set(sku, Promise.resolve(loadedBySku.get(sku) || null));
  }
  const products = [...cachedProducts, ...loadedProducts];
  const mapped = mapLocalOrderProducts(sales.data || [], products);
  if (cache) for (const orderId of missingOrderIds) cache.orders.set(`${marketplace}:${orderId}`, Promise.resolve(mapped.get(orderId) || null));
  return new Map([...cachedOrders, ...mapped]);
}

async function loadMercadoLivreBuyer(account: Account, buyerId: string, cache?: ReconciliationRoundCache) {
  const key = `${account.id}:${buyerId}`;
  const load = async () => {
    const existing = await supabaseAdmin().from("marketplace_conversations").select("buyer_name")
      .eq("marketplace", "mercado_livre").eq("marketplace_account_id", account.id).eq("buyer_id", buyerId)
      .not("buyer_name", "is", null).order("updated_at", { ascending: false }).limit(1).maybeSingle();
    let remote: Record<string, any> | null = null;
    try { remote = await getMercadoLivreResource(`/users/${buyerId}`, account as any); } catch { /* dado pode estar protegido */ }
    return { existingName: String(existing.data?.buyer_name || ""), remote };
  };
  if (!cache) return load();
  return cachedRoundLookup(cache.mercadoLivreBuyers, key, load);
}

async function findMercadoLivreAccount(userId: unknown) {
  const wanted = String(userId || "");
  const account = (await getOperationalMercadoLivreAccounts()).find(item => [item.seller_id, item.account_id].some(id => String(id || "") === wanted));
  if (!account) throw new Error(`Conta Mercado Livre ${wanted || "não informada"} não encontrada.`);
  return account as Account;
}

async function shopeeContext(account: ShopeeAccountConfig) {
  const shopId = account.shop_id || account.account_id;
  if (!shopId) throw new Error(`Shop ID não configurado para ${account.name}.`);
  return { client: createShopeeClient(await getShopeeOAuthConfig(account)), token: await getValidShopeeAccessToken(account), shopId };
}

function isClosedQuestion(status: unknown) { return /CLOSED|BANNED|DISABLED/.test(String(status || "").toUpperCase()); }
function isoDate(value: unknown) { if (!value) return null; const date = new Date(String(value)); return Number.isNaN(date.getTime()) ? null : date.toISOString(); }
function shopeeDate(value: Record<string, any>) {
  const raw = value.created_timestamp || value.last_message_timestamp || value.latest_message_timestamp || value.create_time || value.timestamp || value.sent_at;
  if (!raw) return null;
  const number = Number(raw);
  if (!Number.isFinite(number)) return isoDate(raw);
  const milliseconds = number > 1e15 ? Math.floor(number / 1e6) : number > 1e12 ? number : number * 1000;
  return new Date(milliseconds).toISOString();
}
function hasShopeeSenderInformation(message: Record<string, any>) {
  return Boolean(message.from_id || message.from_shop_id || message.sender_id || message.sender_role || message.message_source);
}
function compareShopeeMessages(left: Record<string, any>, right: Record<string, any>) {
  const byDate = (shopeeDate(left) || "").localeCompare(shopeeDate(right) || "");
  if (byDate) return byDate;
  const leftId = BigInt(String(left.message_id || left.id || "0").replace(/\D/g, "") || "0");
  const rightId = BigInt(String(right.message_id || right.id || "0").replace(/\D/g, "") || "0");
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}
function isShopeeSellerMessage(message: Record<string, any>, account: ShopeeAccountConfig) {
  const shopId = String(account.shop_id || account.account_id || "");
  const source = String(message.message_source || message.sender_role || "").toLowerCase();
  return [message.from_id, message.from_shop_id, message.sender_id].some(value => value != null && String(value) === shopId)
    || ["seller", "shop", "merchant"].includes(source);
}
function hash(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function titleCase(value: string) { return value.toLocaleLowerCase("pt-BR").replace(/(^|[\s'-])\p{L}/gu, letter => letter.toLocaleUpperCase("pt-BR")); }
function isRicherBuyerName(candidate: string, current: string) { return Boolean(candidate) && (candidate.includes("(") && !current.includes("(") || candidate.length > current.length + 3); }
function safeError(error: unknown) { return error instanceof Error ? error.message : String(error); }
