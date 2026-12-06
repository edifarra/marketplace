import assert from "node:assert/strict";
import test from "node:test";
import { reconcileUnlinkedMercadoLivrePayments } from "../lib/mercado-livre-payment-reconciliation";

const account: any = { id: "account-ed", name: "ML-ED", marketplace: "mercado_livre", seller_id: "seller-ed" };
const orderId = "2000019763546780";

function harness(options: { initial?: any[]; afterClaim?: any[]; claimed?: boolean; paymentError?: Error; saleId?: string | null; finishStatus?: "completed" | "failed" } = {}) {
  let reads = 0;
  const rpcCalls: any[] = [];
  const paymentCalls: any[] = [];
  const finished: any[] = [];
  const rows = options.initial || [];
  const afterClaim = options.afterClaim;
  const database: any = () => ({
    rpc(name: string, args: any) {
      if (name === "read_pending_mercado_livre_payment_reconciliation") return { throwOnError: async () => ({ data: reads++ === 0 ? rows : (afterClaim ?? rows), error: null }) };
      rpcCalls.push({ name, args });
      return { throwOnError: async () => {
        if (name === "claim_mercado_livre_payment_reconciliation") return { data: { claimed: options.claimed ?? true }, error: null };
        finished.push(args);
        return { data: { finished: true, status: options.finishStatus ?? (args.p_succeeded ? "completed" : "failed") }, error: null };
      }};
    }
  });
  const processPayment: any = async (...args: any[]) => {
    paymentCalls.push(args);
    if (options.paymentError) throw options.paymentError;
    return { persisted: true, paymentCount: 2, paymentId: "190410138533", saleId: options.saleId === undefined ? "sale-1" : options.saleId };
  };
  return { database, processPayment, rpcCalls, paymentCalls, finished };
}

const pending = [
  { payment_id: "190410138533", source_activity_id: "original-pay-activity", original_references: { resource: "/collections/190410138533", notification_payload: { topic: "payments", resource: "/collections/190410138533", user_id: "seller-ed" } } },
  { payment_id: "190410138534", source_activity_id: "original-pay-activity-2", original_references: { resource: "/collections/190410138534" } }
];

test("does not query APIs or claim a run when the order has no pending finance", async () => {
  const f = harness({ initial: [] });
  const result = await reconcileUnlinkedMercadoLivrePayments(account, orderId, "orders-1", f);
  assert.equal(result.status, "no_pending_payments");
  assert.equal(f.rpcCalls.length, 0);
  assert.equal(f.paymentCalls.length, 0);
});

test("claims once per account/order, rechecks pending rows, and captures all payments once", async () => {
  const f = harness({ initial: pending });
  const result = await reconcileUnlinkedMercadoLivrePayments(account, orderId, "orders-1", f);
  assert.equal(result.status, "reconciled");
  assert.equal(result.reconciled, 2);
  assert.equal(f.rpcCalls[0].name, "claim_mercado_livre_payment_reconciliation");
  assert.deepEqual(f.rpcCalls[0].args, { p_account_id: account.id, p_order_id: orderId, p_owner_activity_id: "orders-1" });
  assert.equal(f.paymentCalls.length, 1);
  assert.equal(f.paymentCalls[0][0].resource, "/collections/190410138533");
  assert.equal(f.paymentCalls[0][4], orderId);
  assert.deepEqual(f.paymentCalls[0][5], {
    origin: "orders_v2_reconciliation", orderActivityId: "orders-1",
    originalPaymentActivityId: "original-pay-activity", requireCompleteCapture: true
  });
  assert.equal(f.finished[0].p_succeeded, true);
});

test("concurrent delivery skips a claimed run and does not duplicate official API queries", async () => {
  const f = harness({ initial: pending, claimed: false });
  const result = await reconcileUnlinkedMercadoLivrePayments(account, orderId, "orders-duplicate", f);
  assert.equal(result.status, "already_running_or_completed");
  assert.equal(f.paymentCalls.length, 0);
  assert.equal(f.finished.length, 0);
});

test("a Payments event that linked the rows during sale creation is noticed after claiming", async () => {
  const f = harness({ initial: pending, afterClaim: [] });
  const result = await reconcileUnlinkedMercadoLivrePayments(account, orderId, "orders-1", f);
  assert.equal(result.status, "already_linked");
  assert.equal(f.paymentCalls.length, 0);
  assert.equal(f.finished[0].p_succeeded, true);
});

test("financial API or integrity failure releases the claim without failing commercial processing", async () => {
  const f = harness({ initial: pending, paymentError: new Error("API indisponivel") });
  const result = await reconcileUnlinkedMercadoLivrePayments(account, orderId, "orders-1", f);
  assert.equal(result.status, "failed");
  assert.match(String(result.error), /indisponivel/);
  assert.equal(f.finished[0].p_succeeded, false);
  assert.match(f.finished[0].p_error, /indisponivel/);
});


test("financial persistence without a sale is not reported as reconciliation success", async () => {
  const f = harness({ initial: pending, saleId: null });
  const result = await reconcileUnlinkedMercadoLivrePayments(account, orderId, "orders-1", f);
  assert.equal(result.status, "failed");
  assert.equal(result.reconciled, 0);
  assert.equal(f.finished.length, 1);
  assert.equal(f.finished[0].p_succeeded, false);
});

test("atomic finish rejects completion while any sibling remains pending", async () => {
  const f = harness({ initial: pending, finishStatus: "failed" });
  const result = await reconcileUnlinkedMercadoLivrePayments(account, orderId, "orders-1", f);
  assert.equal(result.status, "failed");
  assert.equal(result.reconciled, 0);
  assert.equal(f.finished.length, 1);
});

test("reconciliation targets exact pending payment even when notification resource is from a sibling", async () => {
  const f = harness({ initial: [{ ...pending[0], original_references: { resource: "/collections/999999" } }] });
  const result = await reconcileUnlinkedMercadoLivrePayments(account, orderId, "orders-1", f);
  assert.equal(result.status, "reconciled");
  assert.equal(f.paymentCalls[0][0].resource, "/collections/190410138533");
});
