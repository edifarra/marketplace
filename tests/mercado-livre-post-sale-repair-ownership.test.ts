import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadPage } from "./helpers/page-harness";
import * as postSale from "../lib/mercado-livre-post-sale";

async function scenario(apply: boolean) {
  const seller = "181345701";
  const foreign = "1306553696";

  const rows = [
    {
      id: "1",
      marketplace_account_id: "account",
      pack_id: "pack-1",
      seller_id: seller,
      raw_data: { seller_id: seller }
    },
    {
      id: "2",
      marketplace_account_id: "account",
      pack_id: "pack-2",
      seller_id: foreign,
      raw_data: { seller_id: foreign }
    },
    {
      id: "3",
      marketplace_account_id: "account",
      pack_id: "pack-3",
      seller_id: seller,
      raw_data: { seller_id: foreign }
    },
    {
      id: "4",
      marketplace_account_id: "inactive",
      pack_id: "pack-4",
      seller_id: seller,
      raw_data: { seller_id: seller }
    },
    {
      id: "5",
      marketplace_account_id: "account",
      pack_id: "pack-5",
      seller_id: null,
      raw_data: {}
    }
  ];

  const reports: any[] = [];
  const lookups: string[] = [];
  const links: string[] = [];
  let pages = 0;

  const db = {
    from(table: string) {
      assert.equal(table, "marketplace_conversations");

      const builder = {
        select: () => builder,
        eq: () => builder,
        is: () => builder,
        not: () => builder,
        order: () => builder,
        limit: () => builder,
        gt: () => builder,
        throwOnError: async () => ({
          data: pages++ === 0 ? rows : []
        })
      };

      return builder;
    }
  };

  const original = readFileSync(
    "scripts/repair-mercado-livre-post-sale-orders.ts",
    "utf8"
  );

  const entrypoint =
    /main\(\)\.catch\(error => \{ console\.error\(error\); process\.exitCode = 1; \}\);/;

  assert.match(original, entrypoint);

  const source = original.replace(
    entrypoint,
    "export { main };"
  );

  const prelude = `
    const process = {
      argv: ${JSON.stringify([
        "node",
        "repair",
        "--report=synthetic.json",
        ...(apply ? ["--apply"] : [])
      ])},
      cwd: () => "."
    };
    const console = { log: () => {} };
  `;

  const module = loadPage(
    "scripts/repair-mercado-livre-post-sale-orders.ts",
    {
      "@next/env": {
        loadEnvConfig: () => {}
      },
      "node:fs": {
        writeFileSync: (_path: string, value: string, options: any) => {
          assert.equal(options.flag, "wx");
          reports.push(JSON.parse(value));
        },
        appendFileSync: (_path: string, value: string) => {
          reports.push(JSON.parse(value));
        }
      },
      "../lib/supabase-admin": {
        supabaseAdmin: () => db
      },
      "../lib/mercado-livre": {
        getOperationalMercadoLivreAccounts: async () => [{
          id: "account",
          seller_id: seller
        }]
      },
      "../lib/mercado-livre-post-sale": postSale,
      "../lib/mercado-livre-pack-resolution": {
        localMercadoLivreOrderForPack: async (
          database: unknown,
          accountId: string,
          packId: string
        ) => {
          assert.equal(database, db);
          assert.equal(accountId, "account");
          lookups.push(packId);

          return {
            orderId: `order-${packId}`,
            ambiguous: false
          };
        },
        linkMercadoLivreConversationOrder: async (
          database: unknown,
          conversation: any,
          orderId: string
        ) => {
          assert.equal(database, db);
          assert.equal(conversation.marketplace_account_id, "account");
          assert.equal(orderId, `order-${conversation.pack_id}`);

          links.push(conversation.id);

          return { data: [{ id: conversation.id }] };
        }
      }
    },
    prelude + source
  );

  await module.main();

  assert.equal(pages, 2);

  assert.deepEqual(lookups, ["pack-1", "pack-5"]);

  assert.deepEqual(
    reports.filter(row => row.phase === "ignored")
      .map(row => [row.id, row.reason]),
    [
      ["2", "foreign_seller"],
      ["3", "conflict"],
      ["4", "account_unavailable"]
    ]
  );

  assert.ok(reports.every(row =>
    !Object.hasOwn(row, "raw_data")
    && !Object.hasOwn(row, "access_token")
  ));

  assert.deepEqual(links, apply ? ["1", "5"] : []);

  assert.equal(
    reports.filter(row => row.applied === true).length,
    apply ? 2 : 0
  );
}

test("repair dry-run ignores foreign and conflicting sellers without writes", async () => {
  await scenario(false);
});

test("repair apply links only eligible account-scoped conversations", async () => {
  await scenario(true);
});
