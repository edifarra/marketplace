type OperationalAccount = {
  status?: string | null;
  access_token?: string | null;
  refresh_token?: string | null;
};

// Commercial publication eligibility is independent of the integration's auth state.
export function isOperationalMarketplaceAccount(account: OperationalAccount) {
  return account.status !== "disconnected" && account.status !== "inactive"
    && Boolean(account.access_token || account.refresh_token);
}

export function assertMarketplacePublicationAllowed(account: { active?: boolean | null }) {
  if (account.active !== true) throw new Error("Conta marketplace inativa: publicacao de novos anuncios bloqueada.");
}

export function recoveryRecordBelongsToAccount(
  account: { id: string; marketplace: string; seller_id?: string | null; shop_id?: string | null; account_id?: string | null },
  raw: Record<string, any>
) {
  if (raw.marketplace_account_id) return String(raw.marketplace_account_id) === account.id;
  const notification = raw.notification || raw;
  const owner = account.marketplace === "mercado_livre"
    ? notification.user_id || raw.order?.seller?.id || raw.order?.seller_id
    : notification.shop_id || notification.data?.shop_id;
  const expected = account.marketplace === "mercado_livre" ? account.seller_id || account.account_id : account.shop_id || account.account_id;
  return Boolean(owner && expected && String(owner) === String(expected));
}
