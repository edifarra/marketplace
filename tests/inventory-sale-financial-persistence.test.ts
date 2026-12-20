import test from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import {loadPage} from './helpers/page-harness';
import {persistMercadoLivreSale} from '../lib/mercado-livre-sale-write';
import {shouldPreserveMercadoLivreStatus} from '../lib/mercado-livre-status';
import {captureShopeeOrderFinance,makeShopeePreview,shopeeFinanceProjection} from '../lib/shopee-finance.mjs';

test('sale registration preserves commercial values and leaves payment snapshots out of sale writes',async()=>{
 const writes:any[]=[],rpcs:any[]=[];let previous:any={id:'sale',updated_at:'2026-01-01T00:00:00Z',raw_data:{marker:'keep',financial_capture:{state:'legacy'}}};
 const db:any={from(table:string){let op='select',single=false,body:any;const q:any=new Proxy({}, {get(_t,key:string){
   const result=()=>({data:table==='venda' ? ['insert','update'].includes(op)?{id:'sale'}:previous : table==='status_venda'?{id:'status',reserves_stock:true,releases_stock:false,deducts_physical_stock:false} : table==='listings' || table==='product_marketplaces'?{product_id:'product',products:{sku:'SKU'}}:single?null:table==='venda_item'?[{id:'item',sku:'SKU'}]:[],error:null});
   if(key==='then')return (resolve:any,reject:any)=>Promise.resolve(result()).then(resolve,reject);
   if(key==='throwOnError')return async()=>result();
   return (...args:any[])=>{if(['insert','update','upsert','delete'].includes(key)){op=key;body=args[0];if(table==='venda'){assert.equal(key,previous?'update':'insert');assert.equal(body.order_id,'order');writes.push(structuredClone(body));}}if(['single','maybeSingle'].includes(key))single=true;return q;};
 }});return q;},rpc(name:string,args:any){rpcs.push({name,args});return {throwOnError:async()=>({data:[],error:null})};}};
 const mod=loadPage('lib/inventory.ts',{
  crypto,'./mercado-livre-sale-write':{persistMercadoLivreSale},'./supabase-admin':{supabaseAdmin:()=>db},
  './mercado-livre-status':{shouldPreserveMercadoLivreStatus},
  './sales-fulfillment':{salePostedAt:()=>null},'./marketplace-activity-labels':{activityDescription:()=>''},'./telegram-notifications':{notifyNewSale:async()=>{}},
  './outgoing-activities':{drainOutgoingActivities:async()=>{},enqueueOutgoingActivity:async()=>{}},'./direct-marketplace-publisher':{enqueueDirectListingUpdates:async()=>{}}
 });
 const input={activityId:'event',marketplace:'mercado_livre',externalOrderId:'order',externalEventId:'event',status:'paid',marketplaceAccountId:'account',externalListingId:'listing',items:[{sku:'SKU',quantity:1,unitPrice:29,totalPrice:29}],value:29,shipping:25.99,fees:3.77,soldAt:'2026-01-01T00:00:00Z',paidAt:'2026-01-01T00:00:01Z',finance:{state:'complete',commercial_net:15.02},rawPayload:{order:{id:'order'}}};
 await mod.registerMarketplaceSale(input);
 assert.equal(writes.length,1);assert.equal(writes[0].valor_liquido,input.value + input.shipping - input.fees);assert.equal('data_pagamento' in writes[0],false);assert.equal('data_liberacao' in writes[0],false);assert.equal(writes[0].raw_data.marker,'keep');assert.equal(writes[0].raw_data.financial_capture.state,'legacy');
 assert.equal(rpcs.filter(r=>r.name==='reconcile_sale_inventory').length,1);assert.equal(rpcs[0].args.p_reserve,true);
 previous={id:'sale',updated_at:writes[0].updated_at,raw_data:writes[0].raw_data};
 await mod.registerMarketplaceSale({...input,paidAt:null,finance:{state:'partial',commercial_net:null,errors:[{code:'payment_unavailable'}]}});
 assert.equal(writes[1].valor_liquido,input.value + input.shipping - input.fees);assert.equal('data_pagamento' in writes[1],false);assert.equal(writes[1].raw_data.financial_capture.state,'legacy');
 // Shopee is now an independent finance source, not the legacy buyer-total formula.
 // The ML assertions above remain unchanged.
 const shopeeOrder={order_sn:'order',order_status:'READY_TO_SHIP',update_time:1797723681,pay_time:1797723681,total_amount:122.04,actual_shipping_fee_confirmed:false,
  item_list:[{model_discounted_price:110,model_quantity_purchased:1}]};
 const shopeeInput={...input,marketplace:'shopee',status:'READY_TO_SHIP',value:110,shipping:undefined,fees:undefined,finance:undefined,
  items:[{sku:'SKU',quantity:1,unitPrice:110,totalPrice:110}],rawPayload:{order:shopeeOrder}};
 const snapshot=captureShopeeOrderFinance('account','order',shopeeOrder);
 const preview=makeShopeePreview(snapshot,{order_sn:'order',order_income:{order_original_price:110,order_discounted_price:110,order_seller_discount:0,
  seller_return_refund:0,total_adjustment_amount:0,buyer_paid_shipping_fee:12.04,final_shipping_fee:-12.04,net_commission_fee:13.86,net_service_fee:21.54,
  escrow_amount:74.6,escrow_amount_after_adjustment:74.6}},'2026-12-19T23:45:00Z');
 previous=null;
 await mod.registerMarketplaceSale({...shopeeInput,shopeePreview:preview});
 assert.equal(writes[2].valor_produtos,110);
 assert.equal(writes[2].valor_frete,0);assert.equal(writes[2].valor_taxas,35.4);
 assert.equal(writes[2].valor_liquido,null);assert.equal('data_liberacao' in writes[2],false);
 assert.equal(writes[2].raw_data.financial_capture,undefined);
 assert.equal(shopeeFinanceProjection(writes[2].raw_data.shopee_finance).expectedNet,74.6);
 assert.equal(writes[2].data_pagamento,new Date(shopeeOrder.pay_time*1000).toISOString());
 previous={...writes[2],id:'sale'};
 const shipped={...shopeeOrder,order_status:'SHIPPED',update_time:shopeeOrder.update_time+1,pay_time:undefined};
 await mod.registerMarketplaceSale({...shopeeInput,status:'SHIPPED',rawPayload:{order:shipped}});
 assert.equal(writes[3].valor_liquido,null);assert.equal(writes[3].valor_frete,0);
 assert.equal(shopeeFinanceProjection(writes[3].raw_data.shopee_finance).expectedNet,74.6);
 // Unverified historic manual values are archived, not overwritten.
 previous={id:'sale',valor_produtos:110,valor_frete:0,valor_taxas:35.4,valor_descontos:0,valor_liquido:13.2,
  updated_at:writes[3].updated_at,raw_data:{marketplace_account_id:'account',payload:{order:shopeeOrder}}};
 await mod.registerMarketplaceSale(shopeeInput);
 assert.equal(writes[4].valor_liquido,13.2);
 assert.equal(writes[4].raw_data.shopee_finance_legacy.columns.valor_liquido,13.2);
 assert.equal(writes[4].raw_data.shopee_finance_legacy.protected,true);
 assert.equal(shopeeFinanceProjection(writes[4].raw_data.shopee_finance).net,null);
});
