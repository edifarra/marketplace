import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyMercadoLivrePostSaleOwnership as classify
} from "../lib/mercado-livre-post-sale";

const seller = "181345701";
const foreignSeller = "1306553696";
const pack = "2000019587679448";

const path = (id: string) =>
  `/packs/${pack}/sellers/${id}`;

const resource = (id: string | number) => ({
  name: "sellers",
  id
});

test("real purchase payload identifies foreign seller", () => {
  const payload = {
    conversation_status: {
      path: path(foreignSeller)
    },
    messages: [{
      from: { user_id: Number(foreignSeller) },
      to: { user_id: Number(seller) },
      message_resources: [
        { name: "packs", id: pack },
        resource(foreignSeller)
      ]
    }]
  };

  assert.equal(classify(payload, seller), "foreign_seller");
});

test("legitimate incoming seller conversation", () => {
  assert.equal(classify({
    conversation_status: { path: path(seller) },
    messages: [{
      from: { user_id: "222" },
      to: { user_id: seller },
      message_resources: [resource(seller)]
    }]
  }, seller), "seller");
});

test("legitimate outgoing seller conversation", () => {
  assert.equal(classify({
    messages: [{
      from: { user_id: seller },
      to: { user_id: "222" },
      message_resources: [resource(seller)]
    }]
  }, seller), "seller");
});

test("numeric and string seller identities are equivalent", () => {
  assert.equal(classify({
    seller_id: Number(seller),
    message_resources: [resource(seller)]
  }, seller), "seller");
});

test("seller path alone is sufficient", () => {
  assert.equal(classify({
    conversation_status: { path: path(seller) }
  }, seller), "seller");
});

test("foreign seller path alone is sufficient", () => {
  assert.equal(classify({
    conversation_path: path(foreignSeller)
  }, seller), "foreign_seller");
});

test("legacy message without explicit seller remains unknown", () => {
  assert.equal(classify({
    resource: "orders",
    resource_id: pack,
    from: { user_id: "222" },
    to: { user_id: seller }
  }, seller), "unknown");
});

test("message direction alone never proves ownership", () => {
  for (const payload of [
    {
      from: { user_id: seller },
      to: { user_id: "222" }
    },
    {
      from: { user_id: "222" },
      to: { user_id: seller }
    }
  ]) {
    assert.equal(classify(payload, seller), "unknown");
  }
});

test("ML messaging agent does not change seller ownership", () => {
  assert.equal(classify({
    messages: [{
      from: { user_id: "3037675074" },
      to: { user_id: seller },
      message_resources: [resource(seller)]
    }]
  }, seller), "seller");
});

test("conflicting seller resource and conversation path", () => {
  assert.equal(classify({
    conversation_status: { path: path(seller) },
    message_resources: [resource(foreignSeller)]
  }, seller), "conflict");
});

test("conflicting sellers across multiple messages", () => {
  assert.equal(classify({
    messages: [
      { message_resources: [resource(seller)] },
      { message_resources: [resource(foreignSeller)] }
    ]
  }, seller), "conflict");
});

test("duplicate seller resources remain unambiguous", () => {
  assert.equal(classify({
    seller_id: seller,
    messages: [
      { message_resources: [resource(seller)] },
      { message_resources: [resource(seller)] }
    ]
  }, seller), "seller");
});

test("duplicate contradictory resources are detected", () => {
  assert.equal(classify({
    message_resources: [
      resource(seller),
      resource(foreignSeller)
    ]
  }, seller), "conflict");
});

test("missing seller and empty payload remain unknown", () => {
  assert.equal(classify({}, seller), "unknown");
  assert.equal(classify({ messages: [] }, seller), "unknown");
});

test("missing account seller cannot establish ownership", () => {
  assert.equal(classify({
    seller_id: seller
  }, ""), "unknown");
});

test("classification is isolated between marketplace accounts", () => {
  const payload = {
    message_resources: [resource(seller)]
  };

  assert.equal(classify(payload, seller), "seller");
  assert.equal(classify(payload, foreignSeller), "foreign_seller");
});

test("classification does not mutate original payload", () => {
  const payload = {
    conversation_status: { path: path(seller) },
    messages: [{
      message_resources: [resource(seller)]
    }]
  };

  const before = structuredClone(payload);

  classify(payload, seller);

  assert.deepEqual(payload, before);
});

test("query parameters do not alter seller identity", () => {
  assert.equal(classify({
    conversation_path: `${path(seller)}?tag=post_sale`
  }, seller), "seller");

  assert.equal(classify({
    conversation_path: `${path(foreignSeller)}?tag=post_sale`
  }, seller), "foreign_seller");
});

test("malformed seller metadata is not treated as positive foreign evidence", () => {
  for (const value of [
    {},
    true,
    false,
    [],
    "invalid",
    "",
    null,
    Number.MAX_SAFE_INTEGER + 1
  ]) {
    assert.equal(classify({
      seller_id: value
    }, seller), "unknown");
  }
});
