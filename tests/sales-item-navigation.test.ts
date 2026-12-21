import assert from "node:assert/strict";
import test from "node:test";
import { saleListingUrl,saleProductNavigation } from "../lib/sales-item-navigation";

test("ML link uses the original sold listing of the matching SKU, not another item",()=>{
  const raw={payload:{order:{order_items:[{item:{seller_sku:"ABC",id:"MLB123"}},{item:{seller_custom_field:"DEF",id:"MLB456"}}]}}};
  assert.equal(saleListingUrl(raw," abc ","mercado_livre"),"https://produto.mercadolivre.com.br/MLB-123-_JM");
  assert.equal(saleListingUrl(raw,"DEF","mercado_livre"),"https://produto.mercadolivre.com.br/MLB-456-_JM");
  assert.equal(saleListingUrl(raw,"XYZ","mercado_livre"),null);
  raw.payload.order.order_items.push({item:{seller_sku:"ABC",id:"MLB789"}});
  assert.equal(saleListingUrl(raw,"ABC","mercado_livre"),null);
  assert.equal(saleListingUrl({payload:{order:{order_items:[{item:{seller_sku:"ABC",id:"https://evil.example/"}}]}}},"ABC","mercado_livre"),null);
});

test("Shopee uses variant SKU and exact original shop, never a guessed account",()=>{
  const raw={marketplace_account_id:"account-ed",payload:{order:{item_list:[{model_sku:"ABC",item_sku:"PARENT",item_id:12345678}]}}};
  const account={id:"account-ed",marketplace:"shopee",shop_id:12345};
  assert.equal(saleListingUrl(raw,"ABC","shopee",account),"https://shopee.com.br/product/12345/12345678");
  assert.equal(saleListingUrl(raw,"PARENT","shopee",account),null);
  assert.equal(saleListingUrl(raw,"ABC","shopee",{...account,id:"account-gi"}),null);
  assert.equal(saleListingUrl(raw,"ABC","shopee",{...account,marketplace:"mercado_livre"}),null);
  const snapshot={...raw,payload:{...raw.payload,shop_id:98765}};
  assert.equal(saleListingUrl(snapshot,"ABC","shopee",account),null);
  assert.equal(saleListingUrl(snapshot,"ABC","shopee"),"https://shopee.com.br/product/98765/12345678");
  assert.equal(saleListingUrl({...snapshot,payload:{...snapshot.payload,notification:{shop_id:11111}}},"ABC","shopee"),null);
  assert.equal(saleListingUrl(raw,"ABC","shopee",{...account,shop_id:Number.MAX_SAFE_INTEGER+1}),null);
});

test("catalog brand and product detail appear only for an unambiguous SKU",()=>{
  const id="0dd03852-9c29-423e-a3c7-16b341f50286";
  const product={id,sku:"662PF.040125",config_brands:{name:"Semp TCL"}};
  assert.deepEqual(saleProductNavigation([product]).get("662PF.040125"),{brand:"Semp TCL",productDetailUrl:"/produtos/"+id});
  assert.equal(saleProductNavigation([product,{...product,sku:"662pf.040125"}]).get("662PF.040125"),null);
  assert.deepEqual(saleProductNavigation([{...product,id:"../out",config_brands:null}]).get("662PF.040125"),{brand:null,productDetailUrl:null});
});
