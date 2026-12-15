import assert from "node:assert/strict";
import test from "node:test";
import { reconcileEligibleMarketplaceMessages } from "../lib/marketplace-conversations";

const question = {
  id: "local-question", marketplace: "mercado_livre", marketplace_account_id: "ml", conversation_type: "question",
  external_conversation_id: "10", external_status: "UNANSWERED", updated_at: "2026-12-15T02:00:00Z",
  account: { id: "ml", marketplace: "mercado_livre", access_token: "test", seller_id: "111" }
};
const postSale = {
  ...question, conversation_type: "post_sale", external_status: "active", conversation_path: "/packs/99/sellers/111"
};
const chat = {
  ...question, id: "local-chat", marketplace: "shopee", marketplace_account_id: "sp",
  conversation_type: "chat", external_conversation_id: "20", external_status: "NOT_INFORMED",
  account: {
    id: "sp", name: "test", marketplace: "shopee", access_token: "test", shop_id: "222",
    client_id: "123", client_secret: "test", redirect_uri: "https://fixture.invalid/callback",
    api_base_url: "https://shopee.fixture.invalid"
  }
};

test("actual worker adapter emits only the expected requests and writes", async (t) => {
  const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const originalKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://supabase.fixture.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "fixture.key";
  t.after(() => {
    if (originalUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
    if (originalKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalKey;
  });
  const current = Math.floor(Date.now() / 1000);
  const history = Array.from({ length: 300 }, (_, index) => ({
    message_id: String(1000 - index), created_timestamp: current - (index < 3 ? (index + 1) * 10 : 3700 + index),
    from_id: index === 1 ? "222" : "333",
    message_type: index === 1 ? "text" : "out_of_stock_reminder_card",
    source: index === 1 ? "buyer" : "server",
    content: index === 1 ? { text: "answered" } : { seller_user_id: "222", product_info: { item_id: "7" } }
  }));
  for (const scenario of [
    { rows: [], gets: 0, writes: 0 },
    { rows: [question], gets: 1, writes: 0 },
    { rows: [question], gets: 1, writes: 1, status: "ANSWERED", messages: 1 },
    { rows: [question], gets: 1, writes: 1, status: "CLOSED", messages: 0 },
    { rows: [question], gets: 1, writes: 0, fails: true },
    { rows: [postSale], gets: 1, writes: 0 },
    { rows: [postSale], gets: 1, writes: 1, closedChat: true, messages: 0 },
    { rows: [chat], gets: 4, writes: 1, messages: 3 },
    { rows: [chat], gets: 1, writes: 0, old: true },
    { rows: [chat], gets: 1, writes: 0, badCursor: true }
  ]) {
    let selects = 0, gets = 0, writes = 0;
    const mock = t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/select_pending_message_reconciliation")) {
        selects++;
        return Response.json(scenario.rows);
      }
      if (url.pathname.endsWith("/apply_pending_message_reconciliation")) {
        writes++;
        const body = JSON.parse(String(init?.body));
        assert.equal(body.p_messages.length, scenario.messages);
        assert.ok(body.p_messages.every((message: { sent_at: string }) => Date.parse(message.sent_at) >= Date.parse(body.p_cutoff)));
        return Response.json(true);
      }
      assert.equal(init?.method ?? "GET", "GET");
      gets++;
      if (scenario.fails) return Response.json({}, { status: 503 });
      if (url.hostname === "api.mercadolibre.com") {
        if (url.pathname.startsWith("/messages/")) {
          assert.equal(url.pathname, "/messages/packs/99/sellers/111");
          assert.equal(url.searchParams.get("mark_as_read"), "false");
          assert.equal(url.searchParams.get("limit"), "1");
          return Response.json({
            conversation_status: { path: "/packs/99/sellers/111", status: scenario.closedChat ? "blocked" : "active" },
            paging: { limit: 1, offset: 0, total: 300 },
            messages: [{ id: "ml-1", from: { user_id: "333" }, date_created: new Date((current - 3700) * 1000) }]
          });
        }
        assert.equal(url.pathname, "/questions/10");
        assert.equal(url.searchParams.get("api_version"), "4");
        return Response.json({
          id: 10, status: scenario.status ?? "UNANSWERED",
          ...(scenario.status === "ANSWERED" && { answer: { text: "ok", date_created: new Date().toISOString() } })
        });
      }
      assert.equal(url.pathname, "/api/v2/sellerchat/get_message");
      assert.equal(url.searchParams.get("page_size"), "1");
      const offset = Number(url.searchParams.get("offset"));
      const message = history[scenario.old ? 3 : offset];
      return Response.json({ response: { messages: [message], page_result: {
        next_offset: scenario.badCursor ? "0" : String(offset + 1)
      } } });
    });
    try {
      const result = await reconcileEligibleMarketplaceMessages();
      assert.deepEqual({ selects, gets, writes }, { selects: 1, gets: scenario.gets, writes: scenario.writes });
      assert.equal(result.failed, Number(Boolean(scenario.fails || scenario.badCursor)));
      assert.equal(result.changed, scenario.writes);
    } finally {
      mock.mock.restore();
    }
  }
});
