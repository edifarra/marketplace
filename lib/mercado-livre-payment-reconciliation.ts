import { processMercadoLivrePaymentNotification } from "./mercado-livre-payment-webhook";
import { MarketplaceAccountConfig } from "./mercado-livre";
import { supabaseAdmin } from "./supabase-admin";

type PendingPayment = {
  payment_id: string;
  source_activity_id: string | null;
  original_references: Record<string, any> | null;
};

/**
 * Reconcile only after the commercial Orders_v2 processing has completed.
 * Failures are reported to the caller but never roll back or fail the sale.
 */
export async function reconcileUnlinkedMercadoLivrePayments(
  account: MarketplaceAccountConfig,
  orderId: string,
  orderActivityId: string,
  dependencies: {
    database?: typeof supabaseAdmin;
    processPayment?: typeof processMercadoLivrePaymentNotification;
  } = {}
) {
  const db = (dependencies.database || supabaseAdmin)();
  const processPayment = dependencies.processPayment || processMercadoLivrePaymentNotification;
  let owner = false;
  try {
    const pending = await readPending(db, String(account.id), orderId);
    if (!pending.length) return { status: "no_pending_payments", reconciled: 0 };

    const claim = await db.rpc("claim_mercado_livre_payment_reconciliation", {
      p_account_id: account.id,
      p_order_id: orderId,
      p_owner_activity_id: orderActivityId
    }).throwOnError();
    if (!claim.data?.claimed) return { status: "already_running_or_completed", reconciled: 0 };
    owner = true;

    // Recheck after acquiring the per-account/order claim. A Payments webhook
    // may have linked the records while Orders_v2 was creating the sale.
    const current = await readPending(db, String(account.id), orderId);
    if (!current.length) {
      const finalStatus = await finish(db, account.id, orderId, orderActivityId, true, null);
      owner = false;
      if (finalStatus !== "completed") return { status: "failed", reconciled: 0, error: "Pagamentos financeiros continuam sem vinculo." };
      return { status: "already_linked", reconciled: 0 };
    }

    const first = current[0];
    const references = first.original_references || {};
    const originalNotification = references.notification_payload && typeof references.notification_payload === "object"
      ? references.notification_payload
      : {};
    // Use the exact pending payment, not a retained notification from a sibling.
    const resource = `/collections/${first.payment_id}`;
    const sellerId = String(account.seller_id || account.account_id || "");
    const result = await processPayment({
      ...originalNotification,
      topic: "payments",
      user_id: sellerId,
      resource
    }, account, `orders-reconciliation:${orderActivityId}`, {}, orderId, {
      origin: "orders_v2_reconciliation",
      orderActivityId,
      originalPaymentActivityId: first.source_activity_id || undefined,
      requireCompleteCapture: true
    });

    const finalStatus = await finish(db, account.id, orderId, orderActivityId, Boolean(result.persisted && result.saleId), result.saleId ? null : "Captura financeira sem vinculo conclusivo.");
    owner = false;
    if (finalStatus !== "completed") return { status: "failed", reconciled: 0, error: "Pagamentos financeiros continuam sem vinculo." };
    return { status: "reconciled", reconciled: result.paymentCount, ...result };
  } catch (error) {
    if (owner) {
      await finish(db, account.id, orderId, orderActivityId, false, error instanceof Error ? error.message : String(error))
        .catch(finishError => console.error("[ml_payment_reconciliation_release]", finishError));
    }
    return {
      status: "failed",
      reconciled: 0,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function readPending(db: ReturnType<typeof supabaseAdmin>, accountId: string, orderId: string): Promise<PendingPayment[]> {
  const { data, error } = await db.rpc("read_pending_mercado_livre_payment_reconciliation", {
    p_account_id: accountId, p_order_id: orderId
  }).throwOnError();
  if (error || !Array.isArray(data)) throw new Error("Falha ao consultar pagamentos financeiros pendentes.");
  return data as PendingPayment[];
}

async function finish(
  db: ReturnType<typeof supabaseAdmin>, accountId: string, orderId: string, ownerActivityId: string,
  succeeded: boolean, error: string | null
) {
  const result = await db.rpc("finish_mercado_livre_payment_reconciliation", {
    p_account_id: accountId,
    p_order_id: orderId,
    p_owner_activity_id: ownerActivityId,
    p_succeeded: succeeded,
    p_error: error
  }).throwOnError();
  if (!result.data?.finished || !["completed", "failed"].includes(result.data.status)) {
    throw new Error("Finalizacao financeira nao confirmada.");
  }
  return result.data.status as "completed" | "failed";
}
