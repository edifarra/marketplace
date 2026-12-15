import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { pathToFileURL } from "node:url";

test("pending selection and guarded persistence use the real PostgreSQL functions", async () => {
  const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create type public.marketplace_code as enum ('mercado_livre', 'shopee');
      create table config_marketplace_accounts (
        id uuid primary key default gen_random_uuid(), name text, marketplace public.marketplace_code, status text,
        account_id text, seller_id text, shop_id text, access_token text, token_expires_at timestamptz,
        client_id text, client_secret text, redirect_uri text, api_base_url text
      );
      create table products(id uuid primary key);
      create table settings(key text primary key,value jsonb,description text);
      create table outgoing_marketplace_activities(activity_type text);
    `);
    const migration = name => readFileSync(new URL("../supabase/migrations/" + name, import.meta.url), "utf8");
    await db.exec(migration("068_marketplace_chats_questions.sql"));
    await db.exec(`
      alter table marketplace_conversations add conversation_path text, add pack_id text, add seller_id text,
        add shopee_deleted_at timestamptz, add shopee_last_message_id text;
      alter table marketplace_conversation_messages add marketplace_account_id uuid, add external_message_key text;
      insert into config_marketplace_accounts(name,marketplace)
      values ('SP-ED','shopee'),('SP-GI','shopee'),('ML-ED','mercado_livre'),('ML-GI','mercado_livre'),('ML-MEI','mercado_livre');
      insert into marketplace_conversations(marketplace,marketplace_account_id,external_conversation_id,conversation_type,external_status,shopee_deleted_at)
      select a.marketplace::text,a.id,a.name,case when a.marketplace='shopee' then 'chat' else 'question' end,
        case when a.name='ML-ED' then 'UNANSWERED' else 'ANSWERED' end,
        case when a.name='SP-GI' then now() end
      from config_marketplace_accounts a;
    `);
    await db.exec(migration("20261215030000_apply_pending_message_reconciliation.sql"));
    const select = async () => (await db.query("select select_pending_message_reconciliation() as rows")).rows[0].rows;
    const initial = await select();
    assert.deepEqual(initial.map(row => row.external_conversation_id).sort(), ["ML-ED", "SP-ED"]);
    const chat = initial.find(row => row.marketplace === "shopee");
    const now = Date.now();
    const messages = [
      { external_message_id: "100", direction: "outgoing", message_type: "text", text: "old", sent_at: new Date(now - 3_700_000), status: "sent", raw_data: {} },
      { external_message_id: "101", direction: "outgoing", message_type: "text", text: "recent", sent_at: new Date(now - 1000), status: "sent", raw_data: {} }
    ];
    const apply = async (row, version = row.updated_at) => (await db.query(
      "select apply_pending_message_reconciliation($1,$2,$3,'answered','ANSWERED',$4,$5) as applied",
      [row.id,row.marketplace_account_id,version,new Date(now - 3_600_000),JSON.stringify(messages)]
    )).rows[0].applied;
    await db.query("update marketplace_conversations set updated_at = clock_timestamp(), shopee_deleted_at=clock_timestamp() where id=$1", [chat.id]);
    assert.equal(await apply(chat), false);
    await db.query("update marketplace_conversations set shopee_deleted_at=null, updated_at=clock_timestamp() where id=$1", [chat.id]);
    const snapshot = (await select()).find(row => row.id === chat.id);
    await db.query("update marketplace_conversations set last_incoming_at=clock_timestamp(), updated_at=clock_timestamp() where id=$1", [chat.id]);
    assert.equal(await apply(snapshot), false);
    assert.equal((await db.query("select count(*)::int as count from marketplace_conversation_messages")).rows[0].count, 0);
    const fresh = (await select()).find(row => row.id === chat.id);
    const attempts = await Promise.all([apply(fresh), apply(fresh)]);
    assert.deepEqual(attempts.sort(), [false, true]);
    assert.deepEqual((await db.query("select external_message_id from marketplace_conversation_messages")).rows, [{ external_message_id: "101" }]);
    assert.deepEqual((await select()).map(row => row.external_conversation_id), ["ML-ED"]);
    assert.equal((await db.query("select has_function_privilege('authenticated','select_pending_message_reconciliation()','execute') as allowed")).rows[0].allowed, false);
  } finally {
    await db.close();
  }
});
