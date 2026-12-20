/**
 * Shopee production read-only probe. Run from /opt/gestao-marketplace:
 * node --input-type=module < /tmp/validate-shopee-invoice-values.mjs
 * No token refresh, no database writes, no POST, no customer data or secrets in stdout.
 */
import crypto from 'node:crypto';
import nextEnv from '@next/env';
import { createClient } from '@supabase/supabase-js';
nextEnv.loadEnvConfig(process.cwd());
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {auth:{persistSession:false}});
const {data:accounts,error}=await db.from('config_marketplace_accounts')
  .select('id,name,shop_id,account_id,client_id,client_secret,access_token,token_expires_at,api_base_url')
  .eq('marketplace','shopee').in('name',['SP-ED','SP-GI']);
if(error || !accounts || accounts.length!==2) throw Error('Unable to load two Shopee accounts');
const invoiceFields=['original_price','seller_discount','shopee_discount','buyer_paid_shipping_fee','buyer_transaction_fee','buyer_service_fee','insurance_premium','bulky_handling_fee','voucher_from_shopee','voucher_from_seller','coins','payment_promotion','pix_discount_shopee','pix_discount_seller','buyer_total_amount','comission_service_fee','commission_service_fee','service_fee','commision_fee','commission_fee','installation_price','invoice_expected_value','invoice_calculation'];
const escrowFields=['escrow_amount','escrow_amount_after_adjustment','original_price','seller_discount','shopee_discount','voucher_from_seller','voucher_from_shopee','buyer_total_amount','buyer_paid_shipping_fee','actual_shipping_fee','final_shipping_fee','shopee_shipping_rebate','seller_shipping_discount','commission_fee','service_fee','net_commission_fee','net_service_fee','seller_transaction_fee','seller_return_refund','reverse_shipping_fee','total_adjustment_amount','order_adjusted_amount','currency','seller_lost_compensation','affiliate_commission','ams_commission_fee'];
function pick(obj,fields) {
  if(!obj || typeof obj!=='object' || Array.isArray(obj))return null;
  return Object.fromEntries(Object.entries(obj).filter(([k,v])=>fields.includes(k.toLowerCase()) && (typeof v==='number'||typeof v==='string'||v===null)).map(([k,v])=>[k,typeof v==='string' ? v.slice(0,350) : v]));
}
async function get(a,path,query) {
  const host=new URL(a.api_base_url||process.env.SHOPEE_API_BASE_URL||'https://partner.shopeemobile.com');
  if(host.origin!=='https://partner.shopeemobile.com'||host.pathname!=='/')throw Error('Unexpected Shopee host; no request sent');
  const shop=String(a.shop_id||a.account_id||'');
  const partner=String(a.client_id||process.env.SHOPEE_PARTNER_ID||'');
  const key=a.client_secret||process.env.SHOPEE_PARTNER_KEY;
  if(!/^\d+$/.test(shop)||!/^\d+$/.test(partner)||!key||!a.access_token)throw Error('Missing Shopee credentials');
  if(!a.token_expires_at||Date.parse(a.token_expires_at)<=Date.now()+60000)throw Error('Token expired/near expiry; wait for normal token refresh');
  const time=Math.floor(Date.now()/1000);
  const sign=crypto.createHmac('sha256',key).update(partner+path+time+a.access_token+shop).digest('hex');
  const u=new URL(path,host.origin);
  u.search=new URLSearchParams({partner_id:partner,timestamp:String(time),access_token:a.access_token,shop_id:shop,sign,...query});
  let res;try{res=await fetch(u,{method:'GET',redirect:'error',signal:AbortSignal.timeout(20000)});}catch{throw Error('Shopee GET network failure');}
  const j=await res.json().catch(()=>null);
  // Return only a restricted error code, never the server message or request URL.
  const code=typeof j?.error==='string'&&/^[A-Za-z0-9_.-]{1,100}$/.test(j.error)?j.error:null;
  return {http:res.status, code, ok:res.ok&&!!j&&!j.error, response:j?.response};
}
for(const a of accounts){
  const out={account:a.name,read_only:true,requests:0,samples:[],missing_statuses:[]};
  try{
    const {data:sales,error:e}=await db.from('venda').select('order_id,status_original,data_venda')
      .eq('marketplace','shopee').eq('raw_data->>marketplace_account_id',a.id)
      .order('data_venda',{ascending:false}).limit(200);
    if(e)throw Error('Unable to read local sale references');
    const statuses=['UNPAID','READY_TO_SHIP','PROCESSED','SHIPPED','COMPLETED','CANCELLED'];
    const samples=[];
    for(const status of statuses){
      const row=sales?.find(x=>String(x.status_original).toUpperCase()===status);
      if(row)samples.push(String(row.order_id));else out.missing_statuses.push(status);
    }
    // One bounded discovery request for unpaid orders absent locally.
    if(out.missing_statuses.includes('UNPAID')){
      const end=Math.floor(Date.now()/1000);
      const list=await get(a,'/api/v2/order/get_order_list',{time_range_field:'create_time',time_from:String(end-7*86400),time_to:String(end),page_size:'10',order_status:'UNPAID'});
      out.requests++;out.unpaid_discovery={http:list.http,error:list.code};
      const unpaid=list.ok&&list.response?.order_list?.find(x=>x.order_status==='UNPAID'&&x.order_sn);
      if(unpaid){samples.push(String(unpaid.order_sn));out.missing_statuses=out.missing_statuses.filter(x=>x!=='UNPAID');}
    }
    if(!samples.length)throw Error('No order samples');
    const orderResult=await get(a,'/api/v2/order/get_order_detail',{order_sn_list:[...new Set(samples)].join(','),request_order_status_pending:'true',response_optional_fields:'invoice_values,item_list,total_amount,actual_shipping_fee,actual_shipping_fee_confirmed,pay_time'});
    out.requests++;out.order_detail={http:orderResult.http,error:orderResult.code};
    if(!orderResult.ok)throw Error('get_order_detail did not accept the requested fields');
    const received=orderResult.response?.order_list;
    if(!Array.isArray(received))throw Error('Missing order_list');
    for(const o of received){
      if(!samples.includes(String(o.order_sn)))throw Error('Unexpected order identity');
      const inv=o.invoice_values;
      const sample={order_sn:o.order_sn,status:o.order_status,create_time:o.create_time,pay_time:o.pay_time??null,update_time:o.update_time,total_amount:o.total_amount,actual_shipping_fee:o.actual_shipping_fee??null,actual_shipping_fee_confirmed:o.actual_shipping_fee_confirmed??null,invoice_shape:Array.isArray(inv)?'array':inv===null?'null':typeof inv,invoice_keys:inv&&typeof inv==='object'?(Array.isArray(inv)?inv.map(x=>Object.keys(x||{})):Object.keys(inv)):[],invoice_values:Array.isArray(inv)?inv.map(x=>pick(x,invoiceFields)):pick(inv,invoiceFields)};
      // Per-shop at most five targeted comparisons; never query unpaid escrow.
      if(o.order_status!=='UNPAID'){
        const esc=await get(a,'/api/v2/payment/get_escrow_detail',{order_sn:String(o.order_sn)});
        out.requests++;sample.escrow={http:esc.http,error:esc.code,fields:pick(esc.response?.order_income,escrowFields),keys:esc.response?.order_income&&typeof esc.response.order_income==='object'?Object.keys(esc.response.order_income):[]};
      }
      out.samples.push(sample);
    }
    out.not_returned=samples.filter(x=>!received.some(o=>String(o.order_sn)===x));
  }catch(e){out.error=e instanceof Error?e.message:'Probe failed';process.exitCode=1;}
  console.log(JSON.stringify(out));
}
