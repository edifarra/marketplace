import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { saleMobileNet,saleMobileThumbnail } from "../lib/sales-mobile-presentation";
import { groupMercadoLivrePackageRows } from "../lib/mercado-livre-packages";
import { elements,loadPage,textContent } from "./helpers/page-harness";
import type { SaleGridRow } from "../app/vendas/sales-grid";

function sale(patch:Partial<SaleGridRow>={}):SaleGridRow{
 return {id:"sale-1",accountId:"ML-ED",packId:null,orderIds:["123"],shipmentIds:["shipping-1"],numericTotals:{products:89.9,shipping:0,fees:25.4,discounts:0,net:64.5},financeConfirmed:true,date:"20/12/2026, 13:29:45",marketplaceCode:"mercado_livre",marketplace:"Mercado Livre",nickname:"ML ED",totalItems:1,inventoryAudit:{status:"success",title:"Estoque conferido",items:[]},value:"R$ 89,90",status:"Aguardando impressão",unpaid:false,shippingOverdue:false,flex:false,shippingAction:"print_label",shippingActionText:null,sortGroup:0,shopRank:1,saleTimestamp:Date.parse("2026-12-20T16:29:45Z"),deferredTimestamp:0,details:[{label:"Líquido comercial",value:"R$ 64,50"}],customer:{name:"Cliente"},deliveryCode:"shipping-1",items:[{sku:"1374PP",description:"Produto",variations:[],quantity:1,unitValue:"R$ 89,90",totalValue:"R$ 89,90",imageUrl:"/api/vendas/sale-1/imagem?sku=1374PP",mobileThumbnailUrl:"https://http2.mlstatic.com/item.jpg"}],shippingHistory:[],...patch};
}
test("mobile thumbnails reuse only matching SKU snapshots and approved HTTPS marketplace CDNs",()=>{
 const raw={payload:{order:{order_items:[
  {item:{seller_sku:"A",secure_thumbnail:"https://http2.mlstatic.com/a.jpg"}},
  {item:{seller_sku:"B",secure_thumbnail:"http://http2.mlstatic.com/b.jpg"}}
 ]}}};
 assert.equal(saleMobileThumbnail(raw," b ","mercado_livre"),"https://http2.mlstatic.com/b.jpg");
 assert.equal(saleMobileThumbnail(raw,"C","mercado_livre"),null);
 assert.equal(saleMobileThumbnail(raw,"A","shopee"),null);
 for(const url of ["https://mlstatic.com.evil.example/x","https://user@http2.mlstatic.com/x","javascript:alert(1)","https://http2.mlstatic.com:444/x"]) {
  assert.equal(saleMobileThumbnail({payload:{order:{order_items:[{item:{seller_sku:"A",secure_thumbnail:url}}]}}},"A","mercado_livre"),null);
 }
 assert.equal(saleMobileThumbnail({payload:{order:{item_list:[{model_sku:"S",image_info:{image_url:"https://cf.shopee.com.br/s.jpg"}}]}}},"S","shopee"),"https://cf.shopee.com.br/s.jpg");
});
test("mobile net preserves confirmed zero, official Shopee forecast and unknown reconciliation",()=>{
 assert.equal(saleMobileNet(sale()).kind,"confirmed");
 const zero=sale({numericTotals:{products:0,shipping:0,fees:0,discounts:0,net:0}});
 assert.match(saleMobileNet(zero).value,/0,00/);
 assert.equal(saleMobileNet({...zero,financeConfirmed:false}).kind,"pending");
 const sp=sale({marketplaceCode:"shopee",financeConfirmed:false,details:[{label:"Líquido previsto do vendedor (escrow)",value:"R$ 74,60"}]});
 assert.deepEqual(saleMobileNet(sp),{kind:"expected",label:"Líquido previsto",value:"R$ 74,60"});
 assert.equal(saleMobileNet({...sp,details:[]}).kind,"pending");
 const group=groupMercadoLivrePackageRows([sale({packId:"pack"}),sale({id:"sale-2",packId:"pack",orderIds:["456"],financeConfirmed:false})],v=>String(v));
 assert.equal(group.length,1);assert.equal(saleMobileNet(group[0]).kind,"pending");
});

function hooks(){
 let stateChanges:unknown[]=[];
 return {stateChanges,react:{useState:(initial:unknown)=>[typeof initial==="function"?initial():initial,(next:unknown)=>stateChanges.push(next)],useEffect:()=>{}}};
}
test("both table and mobile row share the original shipping action; mobile expands existing sale details",()=>{
 const h=hooks();
 const {SalesGrid}=loadPage("app/vendas/sales-grid.tsx",{react:h.react,"next/navigation":{useRouter:()=>({refresh(){}})}});
 const row=sale();
 const root=SalesGrid({rows:[row]});
 const nodes=elements(root);
 const entry=nodes.find(n=>n.props.row===row);
 assert.ok(entry);
 const tree=entry.type({...entry.props,expanded:true});
 const parts=elements(tree);
 const desktop=parts.find(n=>String(n.props.className).includes("sale-desktop-row"));
 const mobile=parts.find(n=>String(n.props.className).includes("sale-mobile-row"));
 assert.ok(desktop&&mobile);
 assert.match(textContent(mobile),/ML ED/);assert.match(textContent(mobile),/1374PP/);assert.match(textContent(mobile),/64,50/);
 const originalButton=elements(desktop).find(n=>n.type==="button"&&textContent(n)==="Imprimir etiqueta");
 const mobileButton=elements(mobile).find(n=>n.type==="button"&&textContent(n)==="Imprimir etiqueta");
 assert.equal(originalButton.props.onClick,mobileButton.props.onClick);
 const disclosure=elements(mobile).find(n=>n.type==="button"&&n.props["aria-expanded"]===true);
 assert.ok(disclosure);assert.ok(parts.some(n=>n.props.id===disclosure.props["aria-controls"]&&textContent(n).includes("Histórico de Envio")));
 const photo=elements(mobile).find(n=>n.props.imageUrl===row.items[0].mobileThumbnailUrl);
 assert.ok(photo);
 const photoNodes=elements(photo.type(photo.props));
 assert.equal(photoNodes.find(n=>n.type==="source").props.media,"(max-width: 900px)");
 assert.equal(photoNodes.find(n=>n.type==="img").props.loading,"lazy");
 assert.ok(!photoNodes.find(n=>n.type==="img").props.src.startsWith("http"));
 for(const action of ["emit_dce","arrange_shipment"] as const){
  const current=entry.type({...entry.props,row:{...row,shippingAction:action}});
  const mobileRow=elements(current).find(n=>String(n.props.className).includes("sale-mobile-row"));
  assert.match(textContent(mobileRow),action==="emit_dce"?/Emitir DC-e/:/Organizar envio/);
 }
 const css=readFileSync("app/globals.css","utf8");
 assert.match(css,/\.mobile-filter-toggle,\.sale-mobile-row,\.sales-pagination-mobile,\.sales-list-mobile-count\s*\{\s*display:none/);
 assert.match(css,/\.sales-grid thead,\.sales-grid \.sale-desktop-row\s*\{\s*display:none/);
 assert.match(css,/\.sales-grid \.sale-details\s*\{\s*max-height:none/);
});
test("shared mobile disclosure starts closed, keeps filter form mounted and can expand without submitting",()=>{
 const h=hooks();
 const {MobileFilterPanel}=loadPage("app/components/mobile-filter-panel.tsx",{react:h.react});
 const form={type:"form",props:{method:"get",children:"Campos"}};
 const tree=MobileFilterPanel({children:form,id:"chat-filter-form",activeCount:2});
 const nodes=elements(tree);
 const button=nodes.find(n=>n.type==="button");
 assert.equal(button.props.type,"button");
 assert.equal(button.props["aria-expanded"],false);
 assert.equal(button.props["aria-controls"],"chat-filter-form");
 assert.match(textContent(button),/2 ativos/);
 assert.ok(nodes.some(n=>n.type==="form"&&n.props.method==="get"));
 button.props.onClick();assert.deepEqual(h.stateChanges,[true]);
 const chats=readFileSync("app/chats-perguntas/page.tsx","utf8");
 assert.match(chats,/<MobileFilterPanel id="chat-filter-form" activeCount=\{Object.values\(filters\).filter\(Boolean\).length\}>/);
 for(const field of ["tab","marketplace","store","status","sla","search","from","to","unread"])assert.match(chats,new RegExp(`name="${field}"`));
 const css=readFileSync("app/globals.css","utf8");
 assert.match(css,/\.mobile-filter-panel:not\(\.open\) \.mobile-filter-body\s*\{\s*display:none/);
});

test("expanded sale item includes brand and exact destination links with safe external target",()=>{
 const h=hooks();
 const {SalesGrid}=loadPage("app/vendas/sales-grid.tsx",{react:h.react,"next/navigation":{useRouter:()=>({refresh(){}})}});
 const row=sale();
 row.items[0]={...row.items[0],brand:"Semp TCL",productDetailUrl:"/produtos/test-product",listingUrl:"https://produto.mercadolivre.com.br/MLB-123-_JM"};
 const entry=elements(SalesGrid({rows:[row]})).find(n=>n.props.row===row);
 const parts=elements(entry.type({...entry.props,expanded:true}));
 const audit=parts.find(n=>n.props.className==="sale-item-audit");
 assert.match(textContent(audit),/MARCA: Semp TCL/);
 const links=elements(audit).filter(n=>n.type==="a");
 assert.equal(links.length,2);
 assert.equal(links[0].props.href,row.items[0].productDetailUrl);
 assert.equal(links[0].props.target,undefined);
 assert.equal(links[1].props.href,row.items[0].listingUrl);
 assert.equal(links[1].props.target,"_blank");
 assert.equal(links[1].props.rel,"noopener noreferrer");
 const missing=elements(entry.type({...entry.props,expanded:true,row:{...row,items:[{...row.items[0],brand:null,productDetailUrl:null,listingUrl:null}]}}));
 const missingAudit=missing.find(n=>n.props.className==="sale-item-audit");
 assert.match(textContent(missingAudit),/MARCA: Não informada/);
 assert.equal(elements(missingAudit).filter(n=>n.type==="button"&&n.props.disabled).length,2);
});

test("a Mercado Livre package preserves individual item listing destinations",()=>{
 const first=sale({packId:"pack"});
 const second=sale({id:"sale-2",orderIds:["456"],packId:"pack"});
 first.items[0].listingUrl="https://produto.mercadolivre.com.br/MLB-123-_JM";
 second.items[0].listingUrl="https://produto.mercadolivre.com.br/MLB-456-_JM";
 const grouped=groupMercadoLivrePackageRows([first,second],String);
 assert.equal(grouped.length,1);
 assert.deepEqual(grouped[0].items.map(item=>item.listingUrl),[first.items[0].listingUrl,second.items[0].listingUrl]);
});
