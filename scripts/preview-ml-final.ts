import { createClient } from "@supabase/supabase-js";
import { mercadoLivreModerationClass } from "../lib/marketplace-moderations";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const db = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
);
const ml = "mercado_livre";
async function collectRows() {
  const rows = [];
  const accounts = await db
    .from("config_marketplace_accounts")
    .select("id,name,seller_id,access_token")
    .eq("marketplace", ml)
    .throwOnError();
  for (const a of accounts.data) {
    if (!a.seller_id || !a.access_token)
      throw Error("Conta incompleta: " + a.name);
    const candidates = await db
      .from("product_marketplaces")
      .select(
        "id,sku,product_id,marketplace_product_id,status_anuncio,existe_no_marketplace,raw_data->sub_status,raw_data->seller_id,raw_data->status,ml_title:titulo_marketplace",
      )
      .eq("marketplace", ml)
      .eq("marketplace_account_id", a.id)
      .in("status_anuncio", ["under_review", "closed", "inactive"])
      .limit(1000)
      .throwOnError();
    if (candidates.data.length === 1000)
      throw Error("Paginar candidatos antes de continuar");
    const residual = new Set<string>();
    for (let offset = 0; offset < candidates.data.length; offset += 40) {
      const subset = candidates.data
        .slice(offset, offset + 40)
        .map((x) => x.marketplace_product_id);
      for (const [table, key] of [
        ["listings", "external_listing_id"],
        ["product_marketplace_variations", "parent_listing_id"],
      ]) {
        const matches = await db
          .from(table)
          .select(key)
          .eq("marketplace", ml)
          .eq("marketplace_account_id", a.id)
          .in(key, subset)
          .throwOnError();
        for (const match of matches.data) residual.add((match as any)[key]);
      }
    }
    const links = candidates.data.filter(
      (x) =>
        x.product_id ||
        x.existe_no_marketplace ||
        residual.has(x.marketplace_product_id),
    );
    const ids = links.map((x) => x.marketplace_product_id);
    if (!ids.length) continue;
    const related = await Promise.all([
      db
        .from("listings")
        .select("id,product_id,external_listing_id")
        .eq("marketplace", ml)
        .eq("marketplace_account_id", a.id)
        .in("external_listing_id", ids)
        .throwOnError(),
      db
        .from("product_marketplace_variations")
        .select("id,product_id,parent_listing_id")
        .eq("marketplace", ml)
        .eq("marketplace_account_id", a.id)
        .in("parent_listing_id", ids)
        .throwOnError(),
      db
        .from("products")
        .select("id,mercado_livre_parent_listing_id")
        .in("mercado_livre_parent_listing_id", ids)
        .throwOnError(),
      db
        .from("marketplace_listing_moderations")
        .select("listing_id,classification,status,reason")
        .eq("marketplace", ml)
        .eq("marketplace_account_id", a.id)
        .in("listing_id", ids)
        .throwOnError(),
      db
        .from("outgoing_marketplace_activities")
        .select("id,listing_id,status,activity_type")
        .eq("destination", ml)
        .eq("marketplace_account_id", a.id)
        .in("listing_id", ids)
        .in("activity_type", ["stock_update", "listing_update"])
        .neq("status", "completed")
        .throwOnError(),
    ]);
    for (let i = 0; i < ids.length; i += 10) {
      const batch = ids.slice(i, i + 10);
      const results = await Promise.all(
        batch.map(async (id) => {
          const response = await fetch(
            "https://api.mercadolibre.com/items/" + encodeURIComponent(id),
            { headers: { Authorization: "Bearer " + a.access_token } },
          );
          return {
            code: response.status,
            body: response.ok ? await response.json() : {},
          };
        }),
      );
      for (const [j, id] of batch.entries()) {
        const { code, body } = results[j];
        if (![200, 404].includes(code)) throw Error(a.name + " HTTP " + code);
        const verified =
          code === 200 &&
          body.id === id &&
          String(body.seller_id) === String(a.seller_id);
        const classification = verified
          ? mercadoLivreModerationClass(body.status, body.sub_status)
          : null;
        const [listings, variations, legacy, history, queue] = related.map(
          (r) => r.data.filter((x) => Object.values(x).includes(id)),
        );
        rows.push({
          account: a.name,
          accountId: a.id,
          link: links[i + j],
          storedSellerMatches:
            String(links[i + j].seller_id) === String(a.seller_id),
          code,
          verified,
          status: body.status,
          subs: body.sub_status,
          action: classification === "final" ? "desvincular" : "preservar",
          classification: classification || "indeterminate",
          listings,
          variations,
          legacy,
          history,
          queue,
        });
      }
    }
  }
  return rows;
}
async function audit() {
  const approval =
    process.argv[2] === "--apply-approved" ? process.argv[3] : undefined;
  const rows = await collectRows();
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const key = [row.account, row.classification, row.code].join("/");
    counts[key] = (counts[key] || 0) + 1;
  }
  console.log(counts);
  const finals = rows.filter((r) => r.classification === "final");
  if (!approval) {
    mkdirSync("tmp", { recursive: true });
    writeFileSync(
      "tmp/ml-preview.local.json",
      JSON.stringify({ date: new Date(), rows }, null, 2),
    );
    return;
  }
  // Revalidate against the reviewed snapshot. Any change in scope requires a new preview.
  const approved = JSON.parse(readFileSync(approval, "utf8"))
    .rows as typeof rows;
  const scope = (items: typeof rows) =>
    items
      .filter((r) => r.classification === "final")
      .map((r) =>
        JSON.stringify([
          r.accountId,
          r.link.id,
          r.link.marketplace_product_id,
          r.link.product_id,
          r.status,
          r.subs,
          r.listings,
          r.variations,
          r.legacy,
          r.queue,
        ]),
      )
      .sort();
  if (!finals.length) return;
  if (JSON.stringify(scope(approved)) !== JSON.stringify(scope(rows)))
    throw Error("Escopo divergente. Gere outro preview.");
  await db
    .from("product_marketplaces")
    .select("ml_finalized_at")
    .limit(1)
    .throwOnError();
  await db
    .from("marketplace_listing_moderations")
    .upsert(
      finals.map((r) => ({
        marketplace: ml,
        marketplace_account_id: r.accountId,
        store_name: r.account,
        listing_id: r.link.marketplace_product_id,
        product_name: r.link.ml_title || r.link.marketplace_product_id,
        sku: r.link.sku,
        status: r.status,
        classification: "final",
        raw_data: { status: r.status, sub_status: r.subs },
        reason: "Finalização confirmada pela API do Mercado Livre",
        event_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })),
      { onConflict: "marketplace,marketplace_account_id,listing_id" },
    )
    .throwOnError();
}
audit().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
