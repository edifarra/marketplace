const CANCELLED = new Set(["cancelled", "canceled", "refunded"]);

export function mercadoLivreStatusRank(value: unknown) {
  const status = String(value || "").trim().toLowerCase();
  if (CANCELLED.has(status)) return 100;
  if (status === "delivered" || status === "completed") return 90;
  if (["out_for_delivery", "first_visit", "saiu_para_entrega"].includes(status)) return 80;
  if (["shipped", "a_caminho"].includes(status)) return 70;
  if (["ready_to_ship", "handling", "pronta_para_envio"].includes(status)) return 60;
  if (["paid", "confirmed", "payment_required", "payment_in_process"].includes(status)) return 50;
  return 0;
}

export function shouldPreserveMercadoLivreStatus(existing: unknown, incoming: unknown) {
  const current = String(existing || "").trim().toLowerCase();
  const next = String(incoming || "").trim().toLowerCase();
  if (CANCELLED.has(current)) return !CANCELLED.has(next);
  if (CANCELLED.has(next)) return false;
  const currentRank = mercadoLivreStatusRank(current);
  const incomingRank = mercadoLivreStatusRank(next);
  return currentRank > 0 && incomingRank > 0 && incomingRank < currentRank;
}
