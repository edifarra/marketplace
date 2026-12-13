import test from "node:test";
import assert from "node:assert/strict";
import * as policy from "../lib/marketplace-account-policy";
import { loadPage } from "./helpers/page-harness";
import { readFileSync } from "node:fs";

for (const marketplace of ["mercado_livre", "shopee"]) {
  test(`${marketplace}: inactive accounts receive operations but cannot publish`, async () => {
    const rows = [
      { id: "inactive", marketplace, active: false, status: "active", access_token: "token", seller_id: "123" },
      { id: "active", marketplace, active: true, status: "active", refresh_token: "refresh" },
      { id: "disconnected", marketplace, active: false, status: "disconnected", access_token: "old" },
      { id: "revoked", marketplace, active: true, status: "inactive", access_token: "old" },
      { id: "no-credentials", marketplace, active: true, status: "active" }
    ];
    const filters: any[] = [];
    const query: any = { select() { return this; }, eq(...args: any[]) { filters.push(args); return this; },
      order: async () => ({ data: rows, error: null }) };
    const module = loadPage(`lib/${marketplace === "shopee" ? "shopee" : "mercado-livre"}.ts`, {
      "./supabase-admin": { supabaseAdmin: () => ({ from: () => query }) },
      "./marketplace-account-policy": policy
    });
    const getter = marketplace === "shopee" ? module.getOperationalShopeeAccounts : module.getOperationalMercadoLivreAccounts;
    const accounts = await getter();
    assert.deepEqual(Array.from(accounts, (a: any) => a.id), ["inactive", "active"]);
    assert.equal(filters.some(([name]) => name === "active"), false);
    assert.throws(() => policy.assertMarketplacePublicationAllowed(rows[0]), /bloqueada/);
    policy.assertMarketplacePublicationAllowed(rows[1]);
    if (marketplace === "mercado_livre") assert.equal((await module.getMercadoLivreAccountForNotification("123")).id, "inactive");
  });
}

test("publication permission fails closed for missing/null state", () => {
  for (const active of [undefined, null, false]) assert.throws(() => policy.assertMarketplacePublicationAllowed({ active }), /bloqueada/);
});

test("recovery isolates ML/Shopee accounts even when only one account is selected", () => {
  const ml = { id: "ml-ed", marketplace: "mercado_livre", seller_id: "123" };
  const shopee = { id: "sp-ed", marketplace: "shopee", shop_id: "456" };
  assert.equal(policy.recoveryRecordBelongsToAccount(ml, { marketplace_account_id: "ml-gi", user_id: "123" }), false);
  assert.equal(policy.recoveryRecordBelongsToAccount(ml, { notification: { user_id: 123 } }), true);
  assert.equal(policy.recoveryRecordBelongsToAccount(ml, { user_id: "999" }), false);
  assert.equal(policy.recoveryRecordBelongsToAccount(ml, {}), false);
  assert.equal(policy.recoveryRecordBelongsToAccount(shopee, { shop_id: 456 }), true);
  assert.equal(policy.recoveryRecordBelongsToAccount(shopee, { data: { shop_id: "999" } }), false);
  assert.equal(policy.recoveryRecordBelongsToAccount(shopee, { marketplace_account_id: "sp-ed" }), true);
});

test("queued ML/Shopee creation rechecks current state before publishing", async () => {
  let published = 0;
  const account = { id: "account", active: false, shop_id: "123" };
  const query: any = { select() { return this; }, eq() { return this; }, single() { return this; },
    throwOnError: async () => ({ data: account }) };
  const source = readFileSync("lib/outgoing-activities.ts", "utf8");
  const module = loadPage("lib/outgoing-activities.ts", {
    "./marketplace-account-policy": policy,
    "./supabase-admin": { supabaseAdmin: () => ({ from: () => query }) },
    "./mercado-livre": { getMercadoLivreAccountById: async () => account, getValidMercadoLivreAccessToken: async () => "token" },
    "./shopee": { getValidShopeeAccessToken: async () => "token" },
    "./shopee-oauth": { getShopeeOAuthConfig: async () => ({}), createShopeeClient: () => ({
      getLogisticsChannels: async () => ({ response: { logistics_channel_list: [] } }),
      createProduct: async () => { published++; throw new Error("must not publish"); }
    }) }
  }, "const structuredClone = (value: any) => JSON.parse(JSON.stringify(value));\n" + source + "\nexport { createAndConfirmMercadoLivre, createAndConfirmShopee };\n");
  for (const destination of ["mercado_livre", "shopee"]) {
    const activity = { destination, marketplace_account_id: account.id, activity_type: "listing_create", requested_data: {} };
    await assert.rejects(module.enqueueOutgoingActivity({ destination, accountId: account.id, activityType: "listing_create" }), /bloqueada/);
    const execute = destination === "shopee" ? module.createAndConfirmShopee : module.createAndConfirmMercadoLivre;
    await assert.rejects(execute(activity), /bloqueada/);
  }
  assert.equal(published, 0);
});
