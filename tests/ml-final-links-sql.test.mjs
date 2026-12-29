import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import {
  mercadoLivreModerationClass as classify,
  shopeeModerationClass,
} from "../lib/marketplace-moderations.ts";

test("ML moderation distinguishes image repair, pause and terminal states", () => {
  for (const subs of [
    undefined,
    [],
    ["waiting_for_patch"],
    ["picture_download_pending"],
  ])
    assert.equal(classify("under_review", subs), "review");
  for (const status of ["active", "paused"])
    assert.equal(classify(status, ["out_of_stock", "forbidden"]), null);
  assert.equal(classify("under_review", ["forbidden"]), "final");
  for (const status of ["inactive", "closed"])
    assert.equal(classify(status, []), "final");
  assert.equal(shopeeModerationClass("BANNED"), "final");
  assert.equal(shopeeModerationClass("REVIEWING"), "review");
});

// Reuse the WASM engine while isolating each fixture in its own transaction.
let engine;
test.after(async () => engine?.close());
async function setup(t, beforeMigration = "") {
  const { PGlite } = await import(
    pathToFileURL(process.env.PGLITE_MODULE).href
  );
  const db = (engine ??= new PGlite());
  await db.exec("begin");
  t.after(() => db.exec("rollback"));
  const migration = (file) =>
    readFileSync("supabase/migrations/" + file + ".sql", "utf8");
  await db.exec(`
    create role anon; create role authenticated;
    create type marketplace_code as enum ('mercado_livre','shopee');
    create table config_marketplace_accounts(id uuid primary key);
    create table products(id uuid primary key,sku text,stock int,status text,sent_at timestamptz,sent_target text,tiny_product_id text,
      updated_at timestamptz,mercado_livre_parent_listing_id text,mercado_livre_variation_id bigint);
    create table listings(marketplace marketplace_code,marketplace_account_id uuid,external_listing_id text,product_id uuid);
    ${migration("007_migration_stock").split(");")[0]});
    ${migration("061_product_marketplace_variations").split(");")[0]});
    ${migration("044_marketplace_listing_moderations").split(");")[0]});
    ${migration("037_outgoing_marketplace_activities").split(");")[0]});
    alter table outgoing_marketplace_activities add column remote_execution_state text not null default 'not_started';
    ${migration("048_enforce_final_listing_unlink")}
    ${beforeMigration}
    ${migration("20261229163500_ml_final_links")}
  `);
  return db;
}

test("199TC retains inventory, other sellers and new publication across retries and retention", async (t) => {
  const db = await setup(t);
  const gi = "'00000000-0000-4000-8000-000000000001'",
    p = "'4dd75497-f596-49e6-a6ca-1ffd67ba064f'",
    id = "'MLB4648961072'";
  const finalize = `insert into marketplace_listing_moderations(marketplace,marketplace_account_id,store_name,listing_id,product_name,status,classification)
    values ('mercado_livre',${gi},'ML-GI',${id},'199TC','under_review','final')
    on conflict(marketplace,marketplace_account_id,listing_id) do update set classification='final';`;
  const replay = `insert into listings values ('mercado_livre',${gi},${id},${p});
    insert into product_marketplace_variations(product_id,marketplace_account_id,marketplace,parent_listing_id,variation_id,sku)
    values (${p},${gi},'mercado_livre',${id},'9','199TC');
    update product_marketplaces set product_id=${p},existe_no_marketplace=true where marketplace_account_id=${gi};`;
  await db.exec(`
    insert into config_marketplace_accounts values (${gi}),(gen_random_uuid()),(gen_random_uuid());
    insert into products values (${p},'199TC',7,'sent',null,null,null,null,${id},9);
    insert into product_marketplaces(product_id,sku,marketplace,marketplace_account_id,marketplace_product_id)
      select ${p},'199TC','mercado_livre',id,case when id=${gi} then ${id} else 'MLB777' end from config_marketplace_accounts;
    ${replay}
    insert into outgoing_marketplace_activities(destination,activity_type,sku,marketplace_account_id,listing_id)
      select 'mercado_livre',kind,'199TC',${gi},${id} from unnest(array['listing_update','stock_update','listing_create']) kind;
    ${finalize} ${finalize} ${replay}
    delete from marketplace_listing_moderations;
    ${replay}
    insert into listings values ('mercado_livre',${gi},'MLB999',${p});
  `);
  const rows = async (sql) => (await db.query(sql)).rows;
  assert.deepEqual(
    await rows(
      "select sku,stock,status,mercado_livre_parent_listing_id from products",
    ),
    [
      {
        sku: "199TC",
        stock: 7,
        status: "sent",
        mercado_livre_parent_listing_id: null,
      },
    ],
  );
  assert.equal(
    (
      await rows(
        "select * from product_marketplaces where existe_no_marketplace and product_id is not null",
      )
    ).length,
    2,
  );
  assert.deepEqual(await rows("select external_listing_id from listings"), [
    { external_listing_id: "MLB999" },
  ]);
  assert.deepEqual(
    await rows("select * from product_marketplace_variations"),
    [],
  );
  assert.deepEqual(
    await rows(
      "select activity_type from outgoing_marketplace_activities where status='queued'",
    ),
    [{ activity_type: "listing_create" }],
  );

  // A residual listing can be the only surviving link after an older sync.
  await db.exec(`
    delete from product_marketplaces where marketplace_account_id <> ${gi};
    insert into marketplace_listing_moderations(marketplace,marketplace_account_id,store_name,listing_id,product_name,status,classification)
      values ('mercado_livre',${gi},'ML-GI','MLB999','199TC','closed','final');
    insert into outgoing_marketplace_activities(destination,activity_type,sku,marketplace_account_id,listing_id)
      values ('mercado_livre','stock_update','199TC',${gi},'MLB999');
  `);
  assert.deepEqual(await rows("select * from listings"), []);
  assert.deepEqual(await rows("select sku,status,stock from products"), [
    { sku: "199TC", status: "draft", stock: 7 },
  ]);
  assert.deepEqual(
    await rows(
      "select status,confirmed_data->>'reason' as reason from outgoing_marketplace_activities where listing_id='MLB999'",
    ),
    [{ status: "completed", reason: "listing_finalized" }],
  );
});

test("946 historical finals survive retention, legacy upserts and legacy cleanup", async (t) => {
  const db = await setup(
    t,
    `
    insert into config_marketplace_accounts select gen_random_uuid() from generate_series(1,3);
    insert into marketplace_listing_moderations(marketplace,marketplace_account_id,store_name,listing_id,product_name,status,classification)
      select 'mercado_livre',id,'seller','MLB'||n,'historical',
        case when n<=21 then 'under_review' when n<=621 then 'closed' else 'inactive' end,'final'
      from (select id,row_number() over(order by id) as seller from config_marketplace_accounts) a
      join generate_series(1,946) n on a.seller=case when n<=504 then 1 when n<=943 then 2 else 3 end;
    insert into product_marketplaces(marketplace,marketplace_account_id,marketplace_product_id,sku,status_anuncio,raw_data,existe_no_marketplace)
      select marketplace,marketplace_account_id,listing_id,'preserve',status,'{"original":true}',false
      from marketplace_listing_moderations where substring(listing_id from 4)::int not between 484 and 522;
  `,
  );
  const count = async (where) =>
    (
      await db.query(
        "select count(*)::int n from product_marketplaces where " + where,
      )
    ).rows[0].n;
  assert.equal(
    await count(
      "ml_finalized_at is not null and product_id is null and not existe_no_marketplace",
    ),
    946,
  );
  assert.equal(
    await count("sku='preserve' and raw_data->>'original'='true'"),
    907,
  );
  await db.exec(`
    delete from marketplace_listing_moderations;
    delete from product_marketplaces;
    update product_marketplaces set existe_no_marketplace=true,status_anuncio='active';
    insert into product_marketplaces(marketplace,marketplace_account_id,marketplace_product_id,sku,existe_no_marketplace)
      select marketplace,marketplace_account_id,marketplace_product_id,'stale',true from product_marketplaces
      on conflict(marketplace_account_id,marketplace_product_id) do update set existe_no_marketplace=true;
    insert into listings select marketplace,marketplace_account_id,marketplace_product_id,null from product_marketplaces;
    insert into product_marketplace_variations(marketplace,marketplace_account_id,parent_listing_id,variation_id,sku)
      select marketplace,marketplace_account_id,marketplace_product_id,'1','stale' from product_marketplaces;
    insert into product_marketplaces(marketplace,marketplace_account_id,marketplace_product_id,sku)
      select 'mercado_livre',id,'MLB1','other account' from config_marketplace_accounts order by id desc limit 1;
  `);
  assert.equal(
    await count("ml_finalized_at is not null and not existe_no_marketplace"),
    946,
  );
  assert.equal(await count("existe_no_marketplace and sku='other account'"), 1);
  assert.deepEqual((await db.query("select * from listings")).rows, []);
  assert.deepEqual(
    (await db.query("select * from product_marketplace_variations")).rows,
    [],
  );
});

test("finalization skips only unsent updates and preserves processing, external receipts and legacy writes", async (t) => {
  const db = await setup(t);
  await db.exec(`
    insert into config_marketplace_accounts values(gen_random_uuid());
    insert into outgoing_marketplace_activities(destination,activity_type,sku,marketplace_account_id,listing_id,status,confirmed_data,remote_execution_state)
      select 'mercado_livre','listing_update',s,id,'MLB42',
        case when s in ('inflight','claimed') then 'processing' else 'retry' end,
        case when s='accepted' then '{"itemUpdateAccepted":{"id":"MLB42"}}'::jsonb end,
        case when s='uncertain' then s else 'not_started' end
      from config_marketplace_accounts cross join unnest(array['inflight','claimed','pending','accepted','uncertain']) s;
    update outgoing_marketplace_activities set ml_dispatch_started_at=now() where sku='inflight';
    insert into marketplace_listing_moderations(marketplace,marketplace_account_id,store_name,listing_id,product_name,status,classification)
      select 'mercado_livre',id,'shop','MLB42','test','closed','final' from config_marketplace_accounts;
    update product_marketplaces set product_id=null,existe_no_marketplace=false where marketplace_product_id='MLB42';
    delete from listings where external_listing_id='MLB42';
  `);
  const states = async () =>
    Object.fromEntries(
      (
        await db.query("select sku,status from outgoing_marketplace_activities")
      ).rows.map((x) => [x.sku, x.status]),
    );
  assert.deepEqual(await states(), {
    pending: "completed",
    claimed: "processing",
    inflight: "processing",
    accepted: "retry",
    uncertain: "retry",
  });
  await db.exec(`
    update outgoing_marketplace_activities set status='processing' where status='retry';
    update outgoing_marketplace_activities set ml_dispatch_started_at=clock_timestamp() where sku in ('claimed','accepted','uncertain');
    update outgoing_marketplace_activities set status='completed',confirmed_data='{"response":200}' where sku='inflight';
  `);
  assert.deepEqual(await states(), {
    pending: "completed",
    claimed: "completed",
    inflight: "completed",
    accepted: "error",
    uncertain: "error",
  });
  assert.deepEqual(
    (
      await db.query(
        "select sku from outgoing_marketplace_activities where confirmed_data->>'skipped'='true' order by sku",
      )
    ).rows,
    [{ sku: "claimed" }, { sku: "pending" }],
  );
  assert.equal(
    (
      await db.query(
        "select confirmed_data from outgoing_marketplace_activities where sku='inflight'",
      )
    ).rows[0].confirmed_data.response,
    200,
  );
});

test("410 fallback isolates an unavailable listing, keeps reviews, and propagates systemic errors", async (t) => {
  const { getMlBatch } = await import("../lib/mercado-livre.ts");
  const ids = ["MLB1", "MLB2", "MLB3", "MLB4"];
  const params = new URLSearchParams({ ids: ids.join(",") });
  const responses = [410, 200, 404, 410, 200, 429, 410, 401];
  t.mock.method(globalThis, "fetch", async (url) => {
    const status = responses.shift();
    const id = new URL(url).pathname.split("/").at(-1);
    return Response.json(
      {
        id,
        status: status === 200 ? "under_review" : "closed",
        sub_status: ["waiting_for_patch"],
      },
      { status },
    );
  });
  const entries = await getMlBatch(ids, params, "fixture");
  assert.deepEqual(
    entries.map((x) => x.code),
    [200, 404, 410, 200],
  );
  assert.deepEqual(
    entries
      .filter((x) => x.body)
      .map((x) => classify(x.body.status, x.body.sub_status)),
    ["review", "review"],
  );
  await assert.rejects(getMlBatch(ids, params, "fixture"), { status: 429 });
  await assert.rejects(getMlBatch(ids, params, "fixture"), { status: 401 });
});

test("point sync leaves absent and unavailable ML links untouched", async (t) => {
  const { synchronizeProductById } =
    await import("../lib/product-point-sync.ts");
  const original = { ...process.env };
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://local.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "fixture";
  t.after(() => {
    for (const key of [
      "NEXT_PUBLIC_SUPABASE_URL",
      "SUPABASE_SERVICE_ROLE_KEY",
    ]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
  const writes = [],
    requests = [];
  const account = {
    id: "seller",
    name: "test",
    marketplace: "mercado_livre",
    seller_id: "42",
    access_token: "fixture",
    token_expires_at: "2099-01-01",
  };
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(input);
    const table = url.pathname.split("/").at(-1);
    requests.push(url.pathname);
    if (url.hostname === "api.mercadolibre.com") {
      if (table === "search") return Response.json({ results: ["MLB404"] });
      return Response.json(
        { status: "closed" },
        { status: table === "items" ? 410 : 404 },
      );
    }
    if (init.method === "HEAD")
      return new Response(null, { headers: { "content-range": "*/1" } });
    if (init.method !== "GET") writes.push(table);
    if (table === "config_marketplace_accounts")
      return Response.json([account]);
    if (table === "products")
      return Response.json({ id: "p", sku: "199TC", type_code: "OT" });
    if (table === "listings" || table === "product_marketplaces")
      return Response.json(
        ["MLB404", "MLBABSENT"].map((id) => ({
          id,
          marketplace: "mercado_livre",
          marketplace_product_id: id,
          external_listing_id: id,
        })),
      );
    return Response.json([]);
  });
  const result = await synchronizeProductById("p", { skipTiny: true });
  assert.deepEqual(result.errors, []);
  assert.ok(requests.includes("/items/MLB404"));
  assert.deepEqual(result.removedLinks, []);
  assert.deepEqual(writes.sort(), [
    "config_marketplace_accounts",
    "pipeline_logs",
    "sync_product_marketplace_metadata",
  ]);
});
