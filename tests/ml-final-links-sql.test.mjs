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

test("199TC retains inventory, other sellers and new publication across retries and retention", async (t) => {
  const { PGlite } = await import(
    pathToFileURL(process.env.PGLITE_MODULE).href
  );
  const db = new PGlite();
  t.after(() => db.close());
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
    ${migration("048_enforce_final_listing_unlink")}
    ${migration("20261229163500_ml_final_links")}
  `);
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
