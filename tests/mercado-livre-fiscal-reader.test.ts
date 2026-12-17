import assert from "node:assert/strict";
import { test } from "node:test";
import { createMercadoLivreFiscalReader, fiscalSkuPath, isMlMeiAccountName, MercadoLivreFiscalHttpError } from "../lib/mercado-livre-fiscal-reader";

const account = {name:"ML MEI",marketplace:"mercado_livre",active:true,seller_id:"123"};

test("somente ML-MEI ativa e identificada", () => {
  assert.equal(isMlMeiAccountName("ML-MEI"), true);
  assert.equal(isMlMeiAccountName("ML MEI"), true);
  for (const other of [{...account,name:"ML-ED"},{...account,name:"ML-GI"},{...account,active:false},{...account,marketplace:"shopee"},{...account,seller_id:""}]) {
    assert.throws(() => createMercadoLivreFiscalReader(other, async () => "token"));
  }
});

test("consulta SKU, anúncio, variação, nota e preferências sem escrita", async () => {
  const paths: string[] = [];
  const mock: typeof fetch = async (url, init) => {
    paths.push(String(url));
    assert.equal(init?.method,"GET");
    assert.equal(new Headers(init?.headers).get("authorization"),"Bearer token");
    assert.equal(init?.redirect,"error");
    return Response.json({status:true});
  };
  const reader = createMercadoLivreFiscalReader(account, async () => "token", mock);
  await reader.getSku("1374PP");
  await reader.getListingFiscal("MLB123");
  await reader.getListingReadiness("MLB123","456");
  await reader.getInvoiceByOrder("789");
  await reader.getInvoiceByShipment("987");
  await reader.getShippingPreferences();
  assert.deepEqual(paths.map(path => new URL(path).pathname), [
    "/items/fiscal_information/1374PP", "/items/MLB123/fiscal_information/detail",
    "/can_invoice/items/MLB123/variations/456", "/users/123/invoices/orders/789",
    "/users/123/invoices/shipments/987", "/users/123/shipping_preferences"
  ]);
  assert.throws(() => reader.getInvoiceByOrder("../1"));
  assert.throws(() => fiscalSkuPath(".."));
  assert.equal(fiscalSkuPath("A/B"),"/items/fiscal_information/A%2FB");
});

test("erro remoto não significa ausência confirmada da nota", async () => {
  for (const status of [401,403,404,429,500]) {
    const reader = createMercadoLivreFiscalReader(account, async () => "token", async () => new Response(null,{status}));
    await assert.rejects(reader.getInvoiceByOrder("789"), (e: unknown) => e instanceof MercadoLivreFiscalHttpError && e.status === status);
  }
});
