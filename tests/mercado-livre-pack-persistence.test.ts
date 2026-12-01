import assert from "node:assert/strict";
import test from "node:test";
import { reconcileMercadoLivrePostSaleConversationPath, persistMercadoLivrePostSale, processMercadoLivreConversationNotification, syncMercadoLivreUnreadPostSaleConversations, syncMercadoLivreConversationsIncremental } from "../lib/marketplace-conversations";

test("persists conversation without order after 404, recovers imported order, retains link and avoids repeated remote requests", async () => {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const originalKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";
  const pack = "2000018835267074", accountId = "persistence-account";
  let imported = false, packsRequested = 0, conversationsRequested = 0;
  let stored: Record<string, any> | null = null;
  const messages: Record<string, any>[] = [];
  const remote = { conversation_status: { path: `/packs/${pack}/sellers/111`, status: "active" }, messages: [{
    id: "m1", from: { user_id: "222" }, to: { user_id: "111" }, text: "original message",
    message_date: { created: "2026-01-01T10:00:00Z" }, message_resources: [{ name: "packs", id: pack }]
  }] };
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  try {
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "api.mercadolibre.com") {
        if (url.pathname.startsWith("/packs/")) { packsRequested++; return json({ error: "pack_not_found" }, 404); }
        assert.equal(url.pathname, `/messages/packs/${pack}/sellers/111`);
        assert.equal(url.searchParams.get("mark_as_read"), "false");
        conversationsRequested++;
        return json(remote);
      }
      assert.equal(url.hostname, "test.supabase.co");
      const table = url.pathname.split("/").at(-1);
      const method = init?.method || "GET";
      if (table === "venda") {
        assert.ok(!url.searchParams.get("select")?.split(",").includes("pack_id"), "nonexistent venda.pack_id queried");
        if (url.searchParams.get("select") === "order_id") {
          assert.equal(url.searchParams.get("raw_data->>marketplace_account_id"), `eq.${accountId}`);
          const exact = !!url.searchParams.get("order_id");
          return json(imported && exact ? [{ order_id: pack }] : []);
        }
        return json([]); // No product enrichment in this fixture.
      }
      if (table === "marketplace_conversations") {
        if (method === "GET") return json(stored ? [stored] : []);
        assert.equal(method, "POST");
        stored = { id: "c1", ...stored, ...JSON.parse(String(init?.body)) };
        return json(stored);
      }
      assert.equal(table, "marketplace_conversation_messages");
      if (method === "GET") return json(messages);
      const body = JSON.parse(String(init?.body));
      if (method === "POST") messages.push({ id: "msg1", ...body });
      else assert.fail(`unexpected message mutation ${method}`);
      return json([]);
    };
    const account = { id: accountId, name: "ML-ED", seller_id: "111", account_id: "111", marketplace: "mercado_livre", active: true, access_token: "test-token" } as any;
    const run = () => reconcileMercadoLivrePostSaleConversationPath(account, `/packs/${pack}/sellers/111`);
    const first = await run();
    assert.equal(first.order_id, null);
    assert.equal(first.pack_id, pack);
    assert.equal(messages.length, 1);
    const history = structuredClone(messages);
    const second = await run();
    assert.equal(second.order_id, null);
    assert.equal(packsRequested, 1);
    imported = true;
    const recovered = await run();
    assert.equal(recovered.order_id, pack);
    assert.equal(recovered.status, first.status);
    assert.deepEqual(messages, history);
    imported = false;
    assert.equal((await run()).order_id, pack);
    assert.equal(packsRequested, 1);
    assert.equal(conversationsRequested, 4, "one conversation read per reconciliation, no duplicate detail request");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
    if (originalKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalKey;
  }
});

const ownershipAccount = {
  id: "ownership-account",
  name: "ML-GI",
  seller_id: "181345701",
  account_id: "181345701",
  marketplace: "mercado_livre",
  active: true,
  access_token: "test-token"
} as any;

const ownershipPack = "2000019587679448";
const ownSeller = "181345701";
const otherSeller = "1306553696";

function ownershipPayload(seller: string) {
  return {
    conversation_status: {
      path: `/packs/${ownershipPack}/sellers/${seller}`,
      status: "active"
    },
    messages: [{
      id: "ownership-message",
      from: { user_id: seller },
      to: { user_id: ownSeller },
      text: "Synthetic test message",
      message_date: {
        created: "2026-11-17T11:27:59Z"
      },
      message_resources: [
        { name: "packs", id: ownershipPack },
        { name: "sellers", id: seller }
      ]
    }]
  };
}

async function withOwnershipFetch(
  handler: typeof fetch,
  run: () => Promise<void>
) {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const originalKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";

  try {
    globalThis.fetch = handler;
    await run();
  } finally {
    globalThis.fetch = originalFetch;

    if (originalUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;

    if (originalKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalKey;
  }
}

test("foreign seller path blocks all external requests", async () => {
  let requests = 0;

  await withOwnershipFetch(async () => {
    requests++;
    throw new Error("Unexpected external request");
  }, async () => {
    await assert.rejects(
      reconcileMercadoLivrePostSaleConversationPath(
        ownershipAccount,
        `/packs/${ownershipPack}/sellers/${otherSeller}`
      ),
      { name: "MercadoLivrePostSaleOwnershipError",
        message: /foreign_seller/ }
    );

    assert.equal(requests, 0);
  });
});

test("direct persistence rejects foreign seller before any database request", async () => {
  let requests = 0;

  await withOwnershipFetch(async () => {
    requests++;
    throw new Error("Unexpected external request");
  }, async () => {
    await assert.rejects(
      persistMercadoLivrePostSale(
        ownershipPayload(otherSeller),
        ownershipAccount
      ),
      { name: "MercadoLivrePostSaleOwnershipError",
        message: /foreign_seller/ }
    );

    assert.equal(requests, 0);
  });
});

test("conflicting context cannot override foreign seller evidence", async () => {
  let requests = 0;

  await withOwnershipFetch(async () => {
    requests++;
    throw new Error("Unexpected external request");
  }, async () => {
    await assert.rejects(
      persistMercadoLivrePostSale(
        ownershipPayload(otherSeller),
        ownershipAccount,
        { sellerId: ownSeller }
      ),
      { name: "MercadoLivrePostSaleOwnershipError",
        message: /conflict/ }
    );

    assert.equal(requests, 0);
  });
});

test("foreign historical context blocks otherwise legitimate remote payload", async () => {
  let requests = 0;

  await withOwnershipFetch(async () => {
    requests++;
    throw new Error("Unexpected external request");
  }, async () => {
    await assert.rejects(
      persistMercadoLivrePostSale(
        ownershipPayload(ownSeller),
        ownershipAccount,
        {
          seller_id: otherSeller,
          conversation_path:
            `/packs/${ownershipPack}/sellers/${otherSeller}`
        }
      ),
      { name: "MercadoLivrePostSaleOwnershipError",
        message: /conflict/ }
    );

    assert.equal(requests, 0);
  });
});

test("foreign remote payload stops reconciliation after one message GET", async () => {
  let requests = 0;

  await withOwnershipFetch(async (input, init) => {
    requests++;
    const url = new URL(String(input));

    assert.equal(url.hostname, "api.mercadolibre.com");
    assert.equal(url.pathname,
      `/messages/packs/${ownershipPack}/sellers/${ownSeller}`);
    assert.equal(url.searchParams.get("mark_as_read"), "false");
    assert.equal(init?.method || "GET", "GET");

    return new Response(
      JSON.stringify(ownershipPayload(otherSeller)),
      { status: 200, headers: {
        "content-type": "application/json"
      }}
    );
  }, async () => {
    await assert.rejects(
      reconcileMercadoLivrePostSaleConversationPath(
        ownershipAccount,
        `/packs/${ownershipPack}/sellers/${ownSeller}`
      ),
      { name: "MercadoLivrePostSaleOwnershipError",
        message: /conflict/ }
    );

    assert.equal(requests, 1);
  });
});

test("moderated or agent messages cannot bypass explicit ownership conflict", async () => {
  let requests = 0;
  const payload = ownershipPayload(ownSeller);

  payload.messages.push({
    ...payload.messages[0],
    id: "agent-message",
    from: { user_id: "3037675074" },
    message_resources: [
      { name: "packs", id: ownershipPack },
      { name: "sellers", id: otherSeller }
    ]
  });

  await withOwnershipFetch(async () => {
    requests++;
    throw new Error("Unexpected external request");
  }, async () => {
    await assert.rejects(
      persistMercadoLivrePostSale(payload, ownershipAccount),
      { name: "MercadoLivrePostSaleOwnershipError",
        message: /conflict/ }
    );

    assert.equal(requests, 0);
  });
});

test("real webhook ignores foreign seller before pack resolution", async () => {
  let accountReads = 0;

  await withOwnershipFetch(async (input, init) => {
    const url = new URL(String(input));

    assert.equal(url.hostname, "test.supabase.co");
    assert.equal(init?.method || "GET", "GET");
    assert.ok(url.pathname.endsWith("/config_marketplace_accounts"));

    accountReads++;

    return Response.json([ownershipAccount]);
  }, async () => {
    const result = await processMercadoLivreConversationNotification(
      {},
      {
        topic: "messages",
        user_id: ownSeller,
        actions: ["created"],
        ...ownershipPayload(otherSeller)
      }
    );

    assert.equal(result?.ignored, true);
    assert.equal(result?.reason, "foreign_seller");
    assert.ok(accountReads > 0);
  });
});

test("real webhook propagates ownership conflict without persistence", async () => {
  const payload = ownershipPayload(ownSeller);
  payload.messages[0].message_resources[1].id = otherSeller;

  await withOwnershipFetch(async (input, init) => {
    const url = new URL(String(input));

    assert.equal(url.hostname, "test.supabase.co");
    assert.equal(init?.method || "GET", "GET");
    assert.ok(url.pathname.endsWith("/config_marketplace_accounts"));

    return Response.json([ownershipAccount]);
  }, async () => {
    await assert.rejects(
      processMercadoLivreConversationNotification({}, {
        topic: "messages",
        user_id: ownSeller,
        actions: ["created"],
        ...payload
      }),
      {
        name: "MercadoLivrePostSaleOwnershipError",
        message: /conflict/
      }
    );
  });
});

test("read notification does not trigger marketplace or database requests", async () => {
  let requests = 0;

  await withOwnershipFetch(async () => {
    requests++;
    throw new Error("Unexpected request");
  }, async () => {
    const result = await processMercadoLivreConversationNotification({}, {
      topic: "messages",
      user_id: ownSeller,
      actions: ["read"],
      resource: "/messages/test"
    });

    assert.ok(result?.description);
    assert.equal(requests, 0);
  });
});

test("webhook resource fetch ignores own purchase after a single message GET", async () => {
  const calls: string[] = [];

  await withOwnershipFetch(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method || "GET";

    calls.push(`${method} ${url.hostname}${url.pathname}`);

    assert.equal(method, "GET");

    if (url.hostname === "test.supabase.co"
      && url.pathname.endsWith("/config_marketplace_accounts")) {
      return Response.json([ownershipAccount]);
    }

    if (url.hostname === "api.mercadolibre.com") {
      assert.equal(url.pathname, "/messages/ownership-message");
      assert.equal(url.searchParams.get("tag"), "post_sale");

      return Response.json(ownershipPayload(otherSeller));
    }

    throw new Error(`Unexpected request: ${method} ${url.pathname}`);
  }, async () => {
    const result = await processMercadoLivreConversationNotification({}, {
      topic: "messages",
      user_id: ownSeller,
      actions: ["created"],
      resource: "/messages/ownership-message"
    });

    assert.equal(result?.ignored, true);
    assert.equal(result?.reason, "foreign_seller");

    assert.equal(calls.filter(call =>
      call.includes("api.mercadolibre.com")
    ).length, 1);

    assert.ok(!calls.some(call =>
      call.includes("api.mercadolibre.com/packs/")
    ));

    assert.ok(calls.every(call => call.startsWith("GET ")));
  });
});

test("unread synchronization skips foreign seller paths without detail or pack requests", async () => {
  const calls: string[] = [];

  await withOwnershipFetch(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method || "GET";

    calls.push(`${method} ${url.hostname}${url.pathname}`);

    assert.equal(method, "GET");

    if (url.hostname === "test.supabase.co"
      && url.pathname.endsWith("/config_marketplace_accounts")) {
      return Response.json([ownershipAccount]);
    }

    if (url.hostname === "api.mercadolibre.com"
      && url.pathname === "/messages/unread") {
      assert.equal(url.searchParams.get("role"), "seller");
      assert.equal(url.searchParams.get("tag"), "post_sale");

      return Response.json({
        results: [{
          resource: `/packs/${ownershipPack}/sellers/${otherSeller}`
        }]
      });
    }

    throw new Error(`Unexpected request: ${method} ${url.pathname}`);
  }, async () => {
    const result = await syncMercadoLivreUnreadPostSaleConversations();

    assert.equal(result.length, 1);
    assert.equal(result[0].ok, true);
    assert.equal(result[0].count, 0);

    assert.equal(calls.filter(call =>
      call.includes("api.mercadolibre.com")
    ).length, 1);

    assert.ok(calls.every(call => call.startsWith("GET ")));
  });
});

test("historical ownership conflicts do not block legitimate reconciliation", async () => {
  const calls: Array<{
    host: string;
    path: string;
    method: string;
    id: string | null;
    body: any;
  }> = [];

  const legitimatePack = "2000019999999999";

  const legitimateRemote = {
    conversation_status: {
      path: `/packs/${legitimatePack}/sellers/${ownSeller}`,
      status: "active"
    },
    messages: [{
      id: "legitimate-message",
      from: { user_id: "222" },
      to: { user_id: ownSeller },
      text: "Synthetic legitimate message",
      message_date: { created: "2026-11-17T10:00:00Z" },
      message_resources: [
        { name: "packs", id: legitimatePack },
        { name: "sellers", id: ownSeller }
      ]
    }]
  };

  const rows = [
    {
      id: "foreign-history",
      marketplace_account_id: ownershipAccount.id,
      order_id: null,
      pack_id: ownershipPack,
      seller_id: otherSeller,
      conversation_path: `/packs/${ownershipPack}/sellers/${otherSeller}`,
      raw_data: ownershipPayload(otherSeller)
    },
    {
      id: "conflict-history",
      marketplace_account_id: ownershipAccount.id,
      order_id: null,
      pack_id: ownershipPack,
      seller_id: ownSeller,
      conversation_path: `/packs/${ownershipPack}/sellers/${ownSeller}`,
      raw_data: ownershipPayload(otherSeller)
    },
    {
      id: "legitimate-history",
      marketplace_account_id: ownershipAccount.id,
      order_id: legitimatePack,
      pack_id: legitimatePack,
      seller_id: ownSeller,
      conversation_path: `/packs/${legitimatePack}/sellers/${ownSeller}`,
      raw_data: legitimateRemote
    }
  ];

  await withOwnershipFetch(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method || "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;

    calls.push({
      host: url.hostname,
      path: url.pathname,
      method,
      id: url.searchParams.get("id"),
      body
    });

    if (url.hostname === "api.mercadolibre.com") {
      assert.equal(method, "GET");

      if (url.pathname === "/questions/search") {
        return Response.json({ questions: [] });
      }

      if (url.pathname === "/messages/unread") {
        return Response.json({ results: [] });
      }

      assert.equal(url.pathname,
        `/messages/packs/${legitimatePack}/sellers/${ownSeller}`);

      assert.equal(url.searchParams.get("mark_as_read"), "false");

      return Response.json(legitimateRemote);
    }

    assert.equal(url.hostname, "test.supabase.co");

    if (url.pathname.endsWith("/config_marketplace_accounts")) {
      assert.equal(method, "GET");
      return Response.json([ownershipAccount]);
    }

    if (url.pathname.endsWith("/marketplace_conversations")) {
      if (method === "GET") {
        const type = url.searchParams.get("conversation_type");

        if (type === "eq.question") return Response.json([]);

        assert.equal(type, "eq.post_sale");
        assert.equal(url.searchParams.get("limit"), "5");

        return Response.json(rows);
      }

      assert.equal(method, "PATCH");
      assert.deepEqual(Object.keys(body), ["last_reconciled_at"]);

      return Response.json(null);
    }

    if (url.pathname.endsWith("/marketplace_conversation_messages")) {
      assert.equal(method, "GET");
      assert.equal(url.searchParams.get("conversation_id"),
        "eq.legitimate-history");

      return Response.json([
        { external_message_id: "legitimate-message" }
      ]);
    }

    throw new Error(`Unexpected request: ${method} ${url.pathname}`);
  }, async () => {
    const result = await syncMercadoLivreConversationsIncremental();

    assert.equal(result.length, 1);
    assert.equal(result[0].ok, true);

    const rotations = calls.filter(call =>
      call.path.endsWith("/marketplace_conversations")
      && call.method === "PATCH"
    );

    assert.deepEqual(rotations.map(call => call.id), [
      "eq.foreign-history",
      "eq.conflict-history",
      "eq.legitimate-history"
    ]);

    assert.ok(!calls.some(call => call.path.endsWith("/venda")));

    assert.ok(!calls.some(call =>
      call.host === "api.mercadolibre.com"
      && call.path.startsWith("/packs/")
    ));

    assert.equal(calls.filter(call =>
      call.host === "api.mercadolibre.com"
      && call.path.startsWith("/messages/packs/")
    ).length, 1);
  });
});
