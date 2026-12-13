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
