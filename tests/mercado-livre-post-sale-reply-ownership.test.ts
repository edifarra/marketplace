import assert from "node:assert/strict";
import test from "node:test";
import { loadPage, memoryDatabase } from "./helpers/page-harness";
import * as postSale from "../lib/mercado-livre-post-sale";
import * as conversationScope from "../lib/marketplace-conversation-scope";

import { executeConversationReply } from "../lib/marketplace-conversations";
import { processOutgoingActivities } from "../lib/outgoing-activities";

const seller = "181345701";
const foreignSeller = "1306553696";
const pack = "2000019587679448";

async function fixture(
  run: (context: {
    activity: Record<string, any>;
    calls: Array<{path: string; method: string; body: any}>;
  }) => Promise<void>,
  options: { draftError?: boolean } = {}
) {
  const originalFetch = globalThis.fetch;
  const oldUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const oldKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";

  const calls: Array<{path: string; method: string; body: any}> = [];

  const account = {
    id: "account-ownership",
    name: "ML-GI",
    marketplace: "mercado_livre",
    active: true,
    seller_id: seller,
    account_id: seller,
    access_token: "test-token"
  };

  const conversation = {
    id: "conversation-ownership",
    marketplace: "mercado_livre",
    marketplace_account_id: account.id,
    conversation_type: "post_sale",
    pack_id: pack,
    seller_id: foreignSeller,
    buyer_id: seller,
    counterparty_id: seller,
    conversation_path: `/packs/${pack}/sellers/${foreignSeller}`,
    status: "answered",
    requires_response: false,
    unread: false,
    raw_data: {
      conversation_status: {
        path: `/packs/${pack}/sellers/${foreignSeller}`
      },
      messages: [{
        id: "original-message",
        message_resources: [
          { name: "packs", id: pack },
          { name: "sellers", id: foreignSeller }
        ]
      }]
    }
  };

  const activity = {
    id: "activity-ownership",
    destination: "mercado_livre",
    activity_type: "answer_send",
    marketplace_account_id: account.id,
    attempt_count: 1,
    status: "processing",
    source_id: conversation.id,
    requested_data: {
      conversationId: conversation.id,
      draftId: "draft:ownership-test",
      text: "Synthetic reply",
      requestedAt: "2026-12-01T00:00:00Z"
    }
  };

  try {
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method || "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;

      calls.push({ path: url.pathname, method, body });

      assert.equal(url.hostname, "test.supabase.co",
        "Unexpected external marketplace request");

      if (url.pathname.endsWith("/claim_outgoing_marketplace_activity_queue")) {
        return Response.json([activity]);
      }

      if (url.pathname.endsWith("/marketplace_conversations")
        && method === "GET") {
        return Response.json(conversation);
      }

      if (url.pathname.endsWith("/config_marketplace_accounts")
        && method === "GET") {
        return Response.json(account);
      }

      if (url.pathname.endsWith("/outgoing_marketplace_activities")
        && method === "PATCH") {
        return Response.json(null);
      }

      if (url.pathname.endsWith("/marketplace_conversation_messages")
        && method === "PATCH") {
        assert.equal(
          url.searchParams.get("conversation_id"),
          `eq.${conversation.id}`
        );
        assert.equal(
          url.searchParams.get("external_message_id"),
          `eq.${activity.requested_data.draftId}`
        );
        assert.equal(url.searchParams.get("status"), "eq.queued");

        if (options.draftError) {
          return Response.json({
            message: "Synthetic draft persistence failure",
            code: "TEST"
          }, { status: 500 });
        }

        return Response.json(null);
      }

      if (url.pathname.endsWith("/outgoing_marketplace_activity_history")
        && method === "POST") {
        return Response.json(null);
      }

      throw new Error(`Unexpected offline request: ${method} ${url.pathname}`);
    };

    await run({ activity, calls });
  } finally {
    globalThis.fetch = originalFetch;

    if (oldUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = oldUrl;

    if (oldKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = oldKey;
  }
}

test("legacy queued purchase reply is blocked before any marketplace request", async () => {
  await fixture(async ({ activity, calls }) => {
    await assert.rejects(
      executeConversationReply(activity),
      {
        name: "MercadoLivrePostSaleOwnershipError",
        message: /foreign_seller/
      }
    );

    assert.equal(calls.length, 2);
    assert.ok(calls.every(call => call.method === "GET"));
  });
});

test("outgoing queue terminates foreign seller reply without retry or conversation mutation", async () => {
  await fixture(async ({ calls }) => {
    const result = await processOutgoingActivities(1);

    assert.equal(result.completed, 0);

    const activityWrites = calls.filter(call =>
      call.path.endsWith("/outgoing_marketplace_activities")
      && call.method === "PATCH"
    );

    assert.equal(activityWrites.length, 1);
    assert.equal(activityWrites[0].body.status, "error");
    assert.match(activityWrites[0].body.processing_error, /foreign_seller/);

    const draftWrites = calls.filter(call =>
      call.path.endsWith("/marketplace_conversation_messages")
      && call.method === "PATCH"
    );

    assert.equal(draftWrites.length, 1);
    assert.deepEqual(draftWrites[0].body, { status: "error" });

    assert.ok(!calls.some(call =>
      call.path.endsWith("/marketplace_conversations")
      && call.method !== "GET"
    ));

    assert.ok(!calls.some(call =>
      call.path.includes("requeue_outgoing_marketplace_activity")
    ));
  });
});

test("draft persistence failure cannot requeue a blocked purchase reply", async () => {
  await fixture(async ({ calls }) => {
    const result = await processOutgoingActivities(1);

    assert.equal(result.claimed, 1);
    assert.equal(result.completed, 0);
    assert.equal(result.failed, 1);

    const activityWrites = calls.filter(call =>
      call.path.endsWith("/outgoing_marketplace_activities")
      && call.method === "PATCH"
    );

    assert.equal(activityWrites.length, 1);
    assert.equal(activityWrites[0].body.status, "error");

    const draftWrites = calls.filter(call =>
      call.path.endsWith("/marketplace_conversation_messages")
      && call.method === "PATCH"
    );

    assert.equal(draftWrites.length, 1);

    const history = calls.filter(call =>
      call.path.endsWith("/outgoing_marketplace_activity_history")
      && call.method === "POST"
    );

    assert.equal(history.length, 1);
    assert.equal(history[0].body.status, "error");
    assert.equal(history[0].body.details.retryable, false);

    assert.ok(!calls.some(call =>
      call.path.includes("requeue_outgoing_marketplace_activity")
    ));

    assert.ok(!calls.some(call =>
      call.path.endsWith("/marketplace_conversations")
      && call.method !== "GET"
    ));
  }, { draftError: true });
});

test("queue blocks foreign seller before creating draft or activity", async () => {
  const conversation = {
    id: "foreign-conversation",
    marketplace: "mercado_livre",
    marketplace_account_id: "account-test",
    conversation_type: "post_sale",
    seller_id: foreignSeller,
    conversation_path: `/packs/${pack}/sellers/${foreignSeller}`,
    raw_data: {
      seller_id: foreignSeller
    }
  };

  const db = memoryDatabase({
    marketplace_conversations: [conversation]
  });

  let accountReads = 0;
  let enqueued = 0;
  let revalidated = 0;

  const module = loadPage("lib/marketplace-conversations.ts", {
    "crypto": {},
    "next/cache": {
      revalidatePath: () => { revalidated++; }
    },
    "./auth": {
      getCurrentUser: async () => ({
        id: "operator-test",
        name: "Synthetic operator",
        active: true
      })
    },
    "./supabase-admin": {
      supabaseAdmin: () => db
    },
    "./marketplace-conversation-scope": conversationScope,
    "./mercado-livre-post-sale": postSale,
    "./mercado-livre": {
      getMercadoLivreAccountById: async (id: string) => {
        assert.equal(id, "account-test");
        accountReads++;

        return {
          id,
          name: "ML-GI",
          marketplace: "mercado_livre",
          seller_id: seller,
          account_id: seller
        };
      }
    },
    "./outgoing-activities": {
      enqueueOutgoingActivity: async () => {
        enqueued++;
        throw new Error("Unexpected queue write");
      }
    }
  });

  await assert.rejects(
    module.queueConversationReply(
      conversation.id,
      "Synthetic reply"
    ),
    {
      name: "MercadoLivrePostSaleOwnershipError",
      message: /foreign_seller/
    }
  );

  assert.equal(accountReads, 1);
  assert.equal(enqueued, 0);
  assert.equal(revalidated, 0);

  assert.ok(db.calls.every(call =>
    call.table === "marketplace_conversations"
    && ["from", "select", "eq", "single", "throwOnError"]
      .includes(call.method)
  ));
});
