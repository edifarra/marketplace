import {loadPage,elements,memoryDatabase} from './helpers/page-harness';
import {linkedSalePaymentFinance,loadAllSalesRows} from '../lib/sales-data';
import * as salesData from '../lib/sales-data';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {captureSaleFinance,confirmedSaleFinance,approvedOrderShipping,saleNetTotal,observedShopeeSaleFinance} from '../lib/mercado-livre-sale-finance';
import {captureShopeeOrderFinance,makeShopeePreview,attachShopeePreview,attachShopeeSettlement} from '../lib/shopee-finance.mjs';
const order={id:'2000019059510612',currency_id:'BRL',payments:[{id:'ok'},{id:'cancel'},{id:'reject'},{id:'ok'}]};
const approved={id:'ok',collector_id:'seller',order:{id:order.id,type:'mercadolibre'},currency_id:'BRL',status:'approved',transaction_amount:79,shipping_amount:27.99,transaction_details:{net_received_amount:68.73},date_last_updated:'2026-11-20T12:00:00Z',charges_details:[
 {id:'shipping',accounts:{from:'collector',to:'carrier'},amounts:{original:27.99}},
 {id:'ml',accounts:{from:'collector',to:'ml'},amounts:{original:10.19}},
 {id:'mp',accounts:{from:'collector',to:'mp'},amounts:{original:0.08}}
]};
test('proven ML-ED case excludes failed attempts and deduplicates payments',async()=>{
 const calls:string[]=[];
 const f=await captureSaleFinance(order,'seller',async id=>{calls.push(id);return id==='ok'?approved:{...approved,id,status:id==='cancel'?'cancelled':'rejected',shipping_amount:11.99};});
 assert.equal(f.state,'complete');assert.equal(f.commercial_net,68.73);assert.equal(calls.length,3);
 assert.equal(f.commercial_net,68.73);
});
test('partial or failed captures never become sale values, including legacy fallback',()=>{
 for(const finance of [undefined,{state:'partial',commercial_net:108.71},{state:'complete',commercial_net:'NaN'},{state:'complete',commercial_net:108.71,errors:[{code:'unavailable'}]}]) {
  assert.equal(confirmedSaleFinance(finance),undefined);
 }
});
test('multiple approved payments are aggregated once as a payment observation',async()=>{
 const f=await captureSaleFinance({...order,payments:[{id:'ok'},{id:'second'},{id:'second'}]},'seller',async id=>({...approved,id}));
 assert.equal(f.commercial_net,137.46);
 assert.equal(f.payments.length,2);
});
test('no approved payment has no computed payment net, while zero remains a real value',async()=>{
 const f=await captureSaleFinance({...order,payments:[{id:'cancel'}]},'seller',async()=>({...approved,id:'cancel',status:'cancelled'}));
 assert.equal(f.commercial_net,null);
 assert.equal(confirmedSaleFinance({state:'complete',commercial_net:0})?.commercial_net,0);
});
test('sale registration has no financial capture write and sales preserve the legacy fallback',()=>{
 const ui=readFileSync('app/vendas/page.tsx','utf8');
 assert.match(ui,/confirmedSaleFinance\(financial\)/);assert.match(ui,/Aguardando conciliação/);assert.match(ui,/: money\(sale.valor_liquido\)/);
 const inventory=readFileSync('lib/inventory.ts','utf8');assert.doesNotMatch(inventory,/saleFinancialPatch|financialColumns|financialCapture/);
 const reprocess=readFileSync('scripts/reprocess-mercado-livre-sales.mjs','utf8');assert.ok(reprocess.indexOf('throw new Error')<(reprocess.indexOf('loadEnvConfig(process.cwd())') < 0 ? Infinity : reprocess.indexOf('loadEnvConfig(process.cwd())')));
 const audit=readFileSync('scripts/audit-mercado-livre-sales-30d.mjs','utf8');assert.match(audit,/async function saveOrder[^]*?throw new Error/);
 for(const s of [reprocess,audit])assert.doesNotMatch(s,/valor_liquido: value \+/);
});

test('order shipping excludes rejected/cancelled attempts and duplicate approved payments',()=>{
 assert.equal(approvedOrderShipping([{id:'ok',status:'approved',shipping_cost:27.99},{id:'ok',status:'approved',shipping_cost:27.99},{id:'cancel',status:'cancelled',shipping_cost:11.99},{id:'reject',status:'rejected',shipping_cost:11.99}]),27.99);
});
const shopeeOrder={order_sn:'shopee',order_status:'READY_TO_SHIP',update_time:1797723681,pay_time:1797723681,total_amount:122.04,
 item_list:[{model_discounted_price:110,model_quantity_purchased:1}]};
const shopeeCapture=captureShopeeOrderFinance('sp-ed','shopee',shopeeOrder);
const shopeePreview=attachShopeePreview(shopeeCapture,makeShopeePreview(shopeeCapture,{order_sn:'shopee',order_income:{
 order_original_price:110,order_discounted_price:110,order_seller_discount:0,seller_return_refund:0,total_adjustment_amount:0,
 buyer_paid_shipping_fee:12.04,final_shipping_fee:-12.04,escrow_amount:74.6,escrow_amount_after_adjustment:74.6,net_commission_fee:13.86,net_service_fee:21.54
}},'2026-12-19T23:45:00Z'));
const shopeeRaw={marketplace_account_id:'sp-ed',payload:{order:shopeeOrder},shopee_finance:shopeePreview};

test('dashboard uses official Shopee paid forecast or confirmed release, not a legacy formula or technical zero',()=>{
 const ml={marketplace:'mercado_livre',valor_liquido:108.71,raw_data:{financial_capture:{state:'complete',commercial_net:68.73}}};
 const legacy={marketplace:'shopee',order_id:'shopee',valor_produtos:122.04,valor_taxas:0,valor_descontos:0,valor_frete:1};
 const shopee={...legacy,raw_data:shopeeRaw};
 assert.equal(saleNetTotal([ml]),68.73);assert.equal(saleNetTotal([legacy]),null);
 assert.equal(saleNetTotal([shopee]),74.6);
 assert.equal(saleNetTotal([ml,shopee]),68.73+74.6);
 assert.equal(saleNetTotal([{...shopee,order_id:'other'}]),null);
 assert.equal(saleNetTotal([{...shopee,raw_data:{...shopeeRaw,marketplace_account_id:'other'}}]),null);
 const settled=attachShopeeSettlement(shopeePreview,{state:'confirmed',releaseTime:1798000000,netCents:7000,buyerShippingCents:1204,finalShippingCents:-1204,netFeesCents:4000,payoutCents:7000});
 assert.equal(saleNetTotal([{...shopee,raw_data:{...shopeeRaw,shopee_finance:settled}}]),70);
 assert.equal(observedShopeeSaleFinance(shopee)?.netShipping,0);
 assert.equal(saleNetTotal([{...ml,raw_data:{financial_capture:{state:'partial',commercial_net:null}}},shopee]),null);
 assert.equal(saleNetTotal([{...ml,raw_data:{financial_capture:{state:'partial',previous_success:{state:'complete',commercial_net:68.73}}}}]),68.73);
});

test('legacy financial capture remains readable without being rewritten into the sale',()=>{
 const legacy={commercial_net:68.73,basis:'original collector charges; snapshot is not a statement movement',collected_at:'2026-11-20T12:00:00Z'};
 assert.equal(confirmedSaleFinance({state:'partial',previous_success:legacy})?.commercial_net,68.73);
 assert.equal(confirmedSaleFinance({previous_success:{commercial_net:108.71}}),undefined);
});

test('sales page uses linked Mercado Pago net and shipping charges without an imported statement',async()=>{
 const base={status_original:'paid',created_at:'2026-11-20',updated_at:'2026-11-20',valor_produtos:79,valor_frete:27.99,valor_taxas:10.27};
 const raw=(type:string,id:string)=>({marketplace_account_id:'store',payload:{
  order:{status:'paid',payments:[{id}]},shipment:{logistic:{type}}
 }});
 const charge=(id:string,type:string,original:number)=>({id,type,accounts:{from:'collector',to:'ml'},amounts:{original,refunded:0}});
 const payment=(sale:string,id:string,products:number,shipping:number,net:number,charges:unknown[])=>({
  account_id:'store',sale_id:sale,order_id_official:sale,payment_id:id,currency:'BRL',status:'approved',
  transaction_amount:products,transaction_amount_refunded:'0.00',shipping_amount:shipping,net_received_amount:net,charges,
  approved_at:'2026-11-20T10:00:00Z',effective_release_at:null
 });
 const db=memoryDatabase({venda:[
  {...base,id:'pending',order_id:'pending',marketplace:'mercado_livre',valor_liquido:0,raw_data:{financial_capture:{state:'partial',reconciliation_status:'pending'}}},
  {...base,id:'confirmed',order_id:'confirmed',marketplace:'mercado_livre',valor_liquido:68.73,raw_data:{financial_capture:{state:'partial',previous_success:{state:'complete',commercial_net:68.73}}}},
  {...base,id:'conventional',order_id:'conventional',marketplace:'mercado_livre',valor_liquido:47.43,raw_data:raw('xd_drop_off','payment-1')},
  {...base,id:'flex',order_id:'flex',marketplace:'mercado_livre',valor_liquido:43.40,raw_data:raw('self_service','payment-2')},
  {...base,id:'shopee',order_id:'shopee',marketplace:'shopee',valor_liquido:50,raw_data:shopeeRaw},
  {...base,id:'shopee-legacy',order_id:'shopee-legacy',marketplace:'shopee',valor_liquido:50,raw_data:{}}
 ],marketplace_payment_finance:[
  payment('conventional','payment-1',34.99,16.99,19.94,[charge('shipping','shipping',27.49),charge('commission','fee',4.52),charge('processing','fee',0.03)]),
  payment('flex','payment-2',44.90,10.99,43.40,[charge('fees','fee',12.49)])
 ]});
 const page=loadPage('app/vendas/page.tsx',{
  '@/lib/supabase-admin':{supabaseAdmin:()=>db},'@/lib/sales-data':salesData,
  '@/lib/mercado-livre-sale-finance':{confirmedSaleFinance},
  '@/lib/sales-fulfillment':{deferredShipping:()=>null,overduePrintedLabel:()=>false,saleShippingAction:()=>null,saleLabelPrintedAt:()=>null,extractSaleShipping:(raw:any)=>raw.payload?.shipment ?? {}}
 }).default;
 const tree=await page({});const rows=elements(tree).find(n=>Array.isArray(n.props.rows))!.props.rows;
 const net=(id:string)=>rows.find((r:any)=>r.id===id).details.find((d:any)=>/Líquido|líquido/.test(d.label));
 assert.equal(net('pending').value,'Aguardando conciliação');
 assert.match(net('confirmed').value,/68,73/);
 const shopeeDetail=(id:string,label:string)=>rows.find((r:any)=>r.id===id).details.find((d:any)=>d.label===label)?.value;
 assert.match(shopeeDetail('shopee','Líquido previsto do vendedor (escrow)'),/74,60/);
 assert.match(shopeeDetail('shopee','Frete pago pelo comprador'),/12,04/);
 assert.match(shopeeDetail('shopee','Frete líquido do vendedor'),/0,00/);
 assert.equal(shopeeDetail('shopee','Líquido confirmado na liquidação'),'Aguardando conciliação Shopee');
 assert.equal(shopeeDetail('shopee-legacy','Líquido confirmado na liquidação'),'Aguardando conciliação Shopee');
 assert.equal(rows.find((r:any)=>r.id==='shopee').financeConfirmed,false);
 assert.match(net('conventional').value,/19,94/);assert.match(net('flex').value,/43,40/);
 const logistics=(id:string)=>rows.find((r:any)=>r.id===id).details.find((d:any)=>d.label==='Despesa logística nos pagamentos').value;
 assert.match(logistics('conventional'),/^-.*27,49/);assert.match(logistics('flex'),/0,00/);
 assert.ok(!db.calls.some(call=>call.table==='financial_statement_entries'));
 assert.deepEqual(db.calls.filter(call=>call.table==='marketplace_payment_finance' && call.method==='in').map(call=>call.args),
  [['sale_id',['conventional','flex']]]);
 db.calls.length=0;
 await page({searchParams:Promise.resolve({orderId:'conventional'})});
 assert.deepEqual(db.calls.filter(call=>call.table==='marketplace_payment_finance' && call.method==='in').map(call=>call.args),
  [['sale_id',['conventional']]]);
 db.calls.length=0;
 await page({searchParams:Promise.resolve({orderId:'shopee'})});
 assert.ok(!db.calls.some(call=>call.table==='marketplace_payment_finance'));
 const sale={id:'conventional',order_id:'conventional',marketplace:'mercado_livre',raw_data:raw('xd_drop_off','payment-1')};
 const linked=payment('conventional','payment-1',34.99,16.99,19.94,[]);
 assert.equal(linkedSalePaymentFinance(sale,'xd_drop_off',[{...linked,account_id:'other-store'}]),null);
 assert.equal(linkedSalePaymentFinance(sale,'xd_drop_off',[{...linked,status:'in_mediation'}]),null);
 assert.equal(linkedSalePaymentFinance(sale,'xd_drop_off',[{...linked,transaction_amount_refunded:1}]),null);
 assert.equal(linkedSalePaymentFinance(sale,'xd_drop_off',[linked,linked]),null);
});
