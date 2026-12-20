// GMUD Shopee — explicit, bounded refresh. Dry-run default, never refreshes OAuth.
// --write persists immutable API evidence/statement rows. --apply-sales additionally
// updates only finance columns of existing sales using a compare-and-swap.
import nextEnv from '@next/env';
import { createClient } from '@supabase/supabase-js';
import { randomUUID, createHmac } from 'node:crypto';
import { sha, parseLossless, signed, amounts, decimal } from './financial-import-core.mjs';
import { historicalPaymentExpected, needsHistoricalOrderDetail, validateHistoricalOrderDetails, historicPaymentEvidence } from './shopee-historical-payments.mjs';
import { captureShopeeOrderFinance, reconcileShopeeSettlement, attachShopeeSettlement,
  moneyCents, planShopeeSaleWrite, mayReuseShopeeEscrowDetail, shopeeFinanceProjection, shouldFetchShopeePreview, makeShopeePreview, attachShopeePreview, reconcileShopeePreviewRelease } from '../lib/shopee-finance.mjs';

nextEnv.loadEnvConfig(process.cwd(), false, {info(){},error(){}});
const args=process.argv.slice(2);
const flag=k=>args.includes(k);
const param=k=>args.find(x=>x.startsWith(k+'='))?.slice(k.length+1);
if(args.some(x=>!['--dry-run','--write','--apply-sales','--stored-only'].includes(x)&&!['--start=','--end=','--accounts='].some(p=>x.startsWith(p))))throw Error('Unknown option');
if(new Set(args.map(x=>x.split('=')[0])).size!==args.length)throw Error('Duplicate argument');
const write=flag('--write'), apply=flag('--apply-sales'), stored=flag('--stored-only');
if(write&&flag('--dry-run')||apply&&!write||stored&&write)throw Error('Choose dry-run or --write [--apply-sales]; stored-only is read-only');
const parseDate=(str)=>str&&/(Z|[+-]\d{2}:\d{2})$/.test(str)?Date.parse(str):NaN;
const start=parseDate(param('--start')),end=parseDate(param('--end'));
if(!Number.isFinite(start)||!Number.isFinite(end)||start<Date.parse('2026-10-01T03:00:00Z')||end<=start||end-start>31*86400000||end>Date.now()||start%1000||end%1000)throw Error('Explicit zoned second-precision period required, <=31 days, not future');
const window={start:new Date(start).toISOString(),end:new Date(end).toISOString()};
const names=(param('--accounts')||'SP-ED,SP-GI').split(',');
if(!names.length||new Set(names).size!==names.length||names.some(n=>!['SP-ED','SP-GI'].includes(n)))throw Error('Invalid account list');
const expectedProject='ukfefrdaivqzxeeknmqr.supabase.co';
if(new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname!==expectedProject)throw Error('Unexpected Supabase project');
const db=createClient(process.env.NEXT_PUBLIC_SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
const runId=randomUUID();
const summary={runId,mode:stored?'stored_only':write?'write':'dry-run',applySales:apply,window,accounts:[],collectorVersion:'shopee-refresh-v3-historical-payment'};
const host='https://partner.shopeemobile.com';
const read=async q=>{const r=await q;if(r.error)throw Error('Database failure: '+r.error.code);return r.data;};
const chunk=(rows,size)=>Array.from({length:Math.ceil(rows.length/size)},(_,i)=>rows.slice(i*size,(i+1)*size));
const unix=x=>{const n=Number(x);if(!Number.isSafeInteger(n)||n<=0||n>=1e10)throw Error('Invalid timestamp');return new Date(n*1000).toISOString();};
const inWindow=d=>Date.parse(d)>=start&&Date.parse(d)<end;
const newer=(a,b)=>!b||Date.parse(a.collected_at)>Date.parse(b.collected_at)||(a.collected_at===b.collected_at&&a.id>b.id);
function selectLatest(rows,key) {
  const map=new Map();for(const row of rows){const k=key(row);if(!k)throw Error('Missing identity');if(newer(row,map.get(k)))map.set(k,row);}return map;
}
async function pages(build){
  const all=[];for(let offset=0;;offset+=500){const rows=await read(build().order('id').range(offset,offset+499));all.push(...rows);if(rows.length<500)return all;if(offset>=50000)throw Error('Pagination limit');}
}
async function request(a,source,path,params,out) {
  const credentials=()=>({shop:String(a.shop_id||a.account_id||''),partner:String(a.client_id||process.env.SHOPEE_PARTNER_ID||''),key:a.client_secret||process.env.SHOPEE_PARTNER_KEY});
  if(!a.access_token||Date.parse(a.token_expires_at)<=Date.now()+60000) {
    // The regular worker owns token renewal. Reload only, no OAuth mutation.
    const fresh=await read(db.from('config_marketplace_accounts').select('access_token,token_expires_at').eq('id',a.id).single());Object.assign(a,fresh);
  }
  const {shop,partner,key}=credentials();
  if(!/^\d+$/.test(shop)||!/^\d+$/.test(partner)||!key||!a.access_token||!(Date.parse(a.token_expires_at)>Date.now()+60000))throw Error('Missing/expired Shopee credentials');
  if(new URL(a.api_base_url||host).origin!==host)throw Error('Unexpected Shopee host');
  const now=Math.floor(Date.now()/1000);
  const url=new URL(path,host);
  if(url.origin!==host)throw Error('Unexpected API origin');
  const sign=createHmac('sha256',key).update(partner+path+now+a.access_token+shop).digest('hex');
  url.search=new URLSearchParams({...Object.fromEntries(Object.entries(params).map(([k,v])=>[k,String(v)])),partner_id:partner,timestamp:String(now),access_token:a.access_token,shop_id:shop,sign});
  out.requests[source]=(out.requests[source]||0)+1;
  let res;try{res=await fetch(url,{method:'GET',redirect:'error',signal:AbortSignal.timeout(45000)});}catch{throw Error(source+' network failure');}
  const body=Buffer.from(await res.arrayBuffer());
  const evidence={id:randomUUID(),run_id:runId,account_id:a.id,source,endpoint:host+path,request_parameters:{method:'GET',query:params},http_status:res.status,collected_at:new Date().toISOString(),response_headers:Object.fromEntries(['content-type','x-request-id','date'].map(k=>[k,res.headers.get(k)])),body_base64:body.toString('base64'),body_sha256:sha(body)};
  if(write)await read(db.from('financial_api_responses').insert(evidence));
  let json;try{json=parseLossless(body.toString('utf8'));}catch{throw Error(source+' invalid JSON');}
  if(!res.ok||json?.error)throw Error(source+' HTTP '+res.status+' API error');
  if(!json?.response)throw Error(source+' missing response');
  return {response:json.response,evidence};
}
function rowFor(a,source,semantic,id,date,basis,currency,amount,sign,payload,evidence) {
  if(!id||Date.parse(date)>Date.parse(evidence.collected_at))throw Error('Invalid financial identity/time');
  if(decimal(amount)===null||sign!==null&&decimal(sign)===null)throw Error('Invalid amount');
  // Keep NULL transaction_type for compatibility with original Shopee imports.
  return {id:randomUUID(),account_id:a.id,account_name:a.name,source,semantic,external_id:String(id),transaction_type:null,occurred_at:date,date_basis:basis,currency:currency||null,currency_basis:currency?'API field':'not supplied by source; not inferred',amount:decimal(amount),signed_amount:decimal(sign),direction:sign===null?'unknown':Number(sign)>0?'credit':Number(sign)<0?'debit':'zero',amounts:amounts(payload),original_payload:payload,original_line:null,payload_sha256:sha(JSON.stringify(payload)),response_id:evidence.id,collected_at:evidence.collected_at};
}
async function preserve(rows,out) {
  if(!write)return rows;
  const result=[];
  for(const part of chunk(rows,100)){
    const saved=await read(db.from('financial_statement_entries').upsert(part,{onConflict:'account_id,source,semantic,external_id,transaction_type,payload_sha256',ignoreDuplicates:true}).select('*'));
    out.inserted+=saved.length;
    const byId=new Map(saved.map(x=>[x.id,x]));
    const missing=part.filter(r=>!byId.has(r.id));
    if(missing.length){
      const existing=await read(db.from('financial_statement_entries').select('*').eq('account_id',part[0].account_id).eq('source',part[0].source).in('external_id',[...new Set(missing.map(x=>x.external_id))]));
      for(const r of missing){
        const match=existing.find(x=>x.external_id===r.external_id&&x.semantic===r.semantic&&x.transaction_type===null&&x.payload_sha256===r.payload_sha256);
        if(!match)throw Error('Snapshot replay not verified');
        // Keep canonical stored IDs; fresh observation time remains in API evidence.
        // A new response identical to the saved payload proves the observation now.
        byId.set(r.id,{...match,reobservedAt:r.collected_at,reobservedResponseId:r.response_id});out.replayed++;
      }
    }
    result.push(...part.map(r=>byId.get(r.id)));
  }
  return result;
}
async function list(a,kind,out){
  const wallet=kind==='wallet',source=wallet?'shopee_wallet':'shopee_escrow', listKey=wallet?'transaction_list':'escrow_list';
  const selected=[],seen=new Map();
  for(let from=start/1000;from<end/1000;from+=7*86400) {
    const to=Math.min(end/1000,from+7*86400)-1;
    let previousPageHash=null;
    for(let page=1;page<=1000;page++) {
      const query={page_size:100,page_no:page,...(wallet?{create_time_from:from,create_time_to:to}:{release_time_from:from,release_time_to:to})};
      const {response:r,evidence}=await request(a,source,'/api/v2/payment/get_'+(wallet?'wallet_transaction':'escrow')+'_list',query,out);
      const rows=r[listKey];
      if(!Array.isArray(rows))throw Error('Unrecognized '+source+' result');
      const pageHash=sha(JSON.stringify(rows));
      if(page>1&&pageHash===previousPageHash&&rows.length)throw Error('Pagination did not advance');
      previousPageHash=pageHash;
      for(const payload of rows){
        const date=unix(wallet?payload.create_time:payload.escrow_release_time);
        if(!inWindow(date))continue;
        const value=wallet?payload.amount:payload.payout_amount;
        const sign=wallet?(['MONEY_IN','MONEY_OUT'].includes(payload.money_flow)?signed(value,payload.money_flow):null):decimal(value);
        const id=wallet?payload.transaction_id:(payload.order_sn?payload.order_sn+':'+payload.escrow_release_time:null);
        const row=rowFor(a,source,wallet?'wallet_movement':'escrow_release',id,date,wallet?'create_time':'escrow_release_time',payload.currency,value,sign,payload,evidence);
        if(seen.has(row.external_id)&&seen.get(row.external_id)!==row.payload_sha256)throw Error('Conflicting list item in same collection');
        if(!seen.has(row.external_id)){seen.set(row.external_id,row.payload_sha256);selected.push(row);}
      }
      const more=r.more??r.has_more??r.more_page;
      if(more===false) break;
      if(more!==true&&rows.length!==100)throw Error('Unverified pagination flag');
      if(!rows.length||page===1000)throw Error('Pagination incomplete');
    }
  }
  return preserve(selected,out);
}
async function storedList(a,source) {
  const entries=await pages(()=>db.from('financial_statement_entries').select('*').eq('account_id',a.id).eq('source',source).gte('occurred_at',window.start).lt('occurred_at',window.end));
  return [...selectLatest(entries,r=>r.external_id).values()];
}
async function detailsFor(a,orders) {
  const rows=[];for(const part of chunk([...orders],50))rows.push(...await pages(()=>db.from('financial_statement_entries').select('*').eq('account_id',a.id).eq('source','shopee_escrow_detail').in('external_id',part)));
  return selectLatest(rows,r=>r.external_id);
}
async function priorReleases(a,orders) {
  const rows=[];for(const part of chunk([...orders],50))rows.push(...await pages(()=>db.from('financial_statement_entries').select('*').eq('account_id',a.id).eq('source','shopee_escrow').lt('occurred_at',window.start).in('original_payload->>order_sn',part)));
  const unique=selectLatest(rows,r=>r.external_id),result=new Map();
  for(const r of unique.values()){
    const sn=r.original_payload?.order_sn;
    if(!sn||result.has(sn))throw Error('Ambiguous prior release identity');
    result.set(sn,r);
  }
  return result;
}
async function financeAccount(a,out) {
  const wallet=stored?await storedList(a,'shopee_wallet'):await list(a,'wallet',out);
  const releaseRows=stored?await storedList(a,'shopee_escrow'):await list(a,'escrow',out);
  const releases=new Map();
  for(const r of releaseRows){const sn=r.original_payload?.order_sn;if(!sn)throw Error('Release lacks order');if(releases.has(sn)&&releases.get(sn).external_id!==r.external_id)throw Error('Multiple releases: review instead of aggregating');releases.set(sn,r);}
  // A post-release wallet adjustment can concern a sale outside the requested release period.
  const outside=new Set(wallet.filter(w=>w.original_payload?.order_sn&&/ADJUSTMENT|REFUND|RETURN/i.test(w.original_payload.transaction_type||'')).map(w=>w.original_payload.order_sn).filter(sn=>!releases.has(sn)));
  const linkedPrior=new Map();
  if(outside.size){for(const [sn,r] of await priorReleases(a,outside)){releases.set(sn,r);linkedPrior.set(sn,r);}}
  // A refund after escrow verification must join its original release.
  // Use the corresponding historical wallet credit, without re-importing
  // or counting it as a new December movement.
  const priorWallet=[];
  for(const part of chunk([...linkedPrior.keys()],50)){
    priorWallet.push(...await pages(()=>db.from('financial_statement_entries').select('*').eq('account_id',a.id).eq('source','shopee_wallet').lt('occurred_at',window.start).in('original_payload->>order_sn',part)));
  }
  const walletReconciliation=[...selectLatest([...priorWallet,...wallet],w=>w.external_id).values()];
  out.linkedPriorReleases=linkedPrior.size;
  out.wallet=wallet.length;out.releases=releaseRows.length;
  const positiveRelease=sn=>(moneyCents(releases.get(sn)?.original_payload?.payout_amount)??0)>0;
  const unmatchedAdjustments=[...outside].filter(sn=>!releases.has(sn));
  out.adjustmentsWithoutRelease=unmatchedAdjustments.length;
  out.adjustmentExceptions=wallet.filter(w=>unmatchedAdjustments.includes(w.original_payload?.order_sn)&&/ADJUSTMENT|REFUND|RETURN/i.test(w.original_payload?.transaction_type||'')).slice(0,100).map(w=>({
    orderSn:w.original_payload.order_sn,transactionId:w.external_id,type:w.original_payload.transaction_type,occurredAt:w.occurred_at,signedAmount:w.signed_amount
  }));
  // Count wallet reconciliation separately from official escrow-detail
  // verification; a zero/refund release is not a positive wallet credit.
  out.positiveEscrowReleases=0;out.walletCreditMatched=0;out.walletCreditMatchedPrior=0;out.walletCreditPending=0;out.walletCreditAmbiguous=0;
  out.walletCreditExceptions=[];
  for(const [sn,r] of releases){
    if(!positiveRelease(sn))continue;
    out.positiveEscrowReleases++;
    const expected=moneyCents(r.original_payload.payout_amount);
    const credits=walletReconciliation.filter(w=>w.original_payload?.order_sn===sn&&w.original_payload?.transaction_type==='ESCROW_VERIFIED_ADD');
    const exact=credits.filter(w=>w.account_id===a.id&&w.original_payload.money_flow==='MONEY_IN'&&moneyCents(w.signed_amount)===expected&&moneyCents(w.original_payload.amount)===expected);
    if(credits.length===1&&exact.length===1){out.walletCreditMatched++;if(linkedPrior.has(sn))out.walletCreditMatchedPrior++;}
    else {
      const kind=credits.length?'ambiguous':'pending';
      if(credits.length)out.walletCreditAmbiguous++;else out.walletCreditPending++;
      if(out.walletCreditExceptions.length<100)out.walletCreditExceptions.push({orderSn:sn,release:r.occurred_at,payout:r.signed_amount,credits:credits.map(w=>({id:w.external_id,amount:w.signed_amount,at:w.occurred_at})),state:kind});
    }
  }
  // Correct existing sales only. Include release-linked sales created before the window.
  const saleSelect='id,order_id,raw_data,updated_at,valor_produtos,valor_frete,valor_taxas,valor_descontos,valor_liquido,data_pagamento,data_liberacao';
  const sales=await pages(()=>db.from('venda').select(saleSelect).eq('marketplace','shopee').eq('raw_data->>marketplace_account_id',a.id).gte('data_venda',window.start).lt('data_venda',window.end));
  const existing=new Map(sales.map(s=>[s.order_id,s]));
  for(const part of chunk([...releases.keys()].filter(sn=>!existing.has(sn)),50)){
    const found=await read(db.from('venda').select(saleSelect).eq('marketplace','shopee').eq('raw_data->>marketplace_account_id',a.id).in('order_id',part));
    for(const s of found)existing.set(s.order_id,s);
  }
  out.releasesWithoutSale=[...releases.keys()].filter(sn=>!existing.has(sn)).length;
  const cache=await detailsFor(a,releases.keys());const settlements=new Map();
  for(const [sn,release] of releases){
    let detail=cache.get(sn);
    const sale=existing.get(sn);
    if(!stored&&!detail&&sale?.raw_data?.marketplace_account_id===a.id&&sale.raw_data.shopee_finance){
      const capture=sale.raw_data.shopee_finance;
      if(capture.accountId===a.id&&capture.orderSn===sn){
        const reused=reconcileShopeePreviewRelease(capture,release,wallet,window);
        if(reused){settlements.set(sn,reused);out.previewReleaseReused++;continue;}
      }
    }
    if(!stored&&!mayReuseShopeeEscrowDetail(a.id,sn,release,detail,wallet)){
      const {response:r,evidence}=await request(a,'shopee_escrow_detail','/api/v2/payment/get_escrow_detail',{order_sn:sn},out);
      if(String(r.order_sn??'')!==sn||!r.order_income)throw Error('Escrow detail identity/shape mismatch');
      const income=r.order_income;
      [detail]=await preserve([rowFor(a,'shopee_escrow_detail','order_income_snapshot_at_release',sn,release.occurred_at,
        'escrow_list.escrow_release_time (detail snapshot, not a new movement)',income.currency||r.currency,income.escrow_amount_after_adjustment??income.escrow_amount,null,r,evidence)],out);
    }else if(detail)out.detailReused++;
    if(detail&&stored&&!mayReuseShopeeEscrowDetail(a.id,sn,release,detail,wallet)){
      // Stored-only audit can report the old observation but not claim it is current.
      out.staleDetails++;continue;
    }
    const s=reconcileShopeeSettlement(a.id,sn,release,detail);
    if(s.state==='detail_conflict')out.conflicts++;
    settlements.set(sn,s);
  }
  const observations=new Map();
  const invoiceEnabled=process.env.SHOPEE_INVOICE_VALUES_ENABLED==='1';
  if(!stored){
    const need=[...existing.values()].filter(s=>needsHistoricalOrderDetail(s,positiveRelease(s.order_id),invoiceEnabled));
    out.orderDetailRequested=need.length;
    // One order-detail request for up to 50 explicit local IDs. Keep invoice
    // rollout independent from recovery of the authoritative pay_time.
    for(const batch of chunk(need,50)){
      const refs=batch.map(s=>s.order_id);
      const optional=['item_list','total_amount','actual_shipping_fee','actual_shipping_fee_confirmed','pay_time','update_time',...(invoiceEnabled?['invoice_values']:[])];
      const {response:r,evidence}=await request(a,'shopee_order_finance','/api/v2/order/get_order_detail',{order_sn_list:refs.join(','),...(invoiceEnabled?{request_order_status_pending:'true'}:{}),response_optional_fields:optional.join(',')},out);
      const validated=validateHistoricalOrderDetails(refs,r);
      for(const [sn,order] of validated.orders) {
        if(observations.has(sn))throw Error('Duplicate historical order in financial detail');
        observations.set(sn,{order,evidenceId:evidence.id,observedAt:evidence.collected_at});
      }
      out.orderDetailMissing+=validated.missing.length;
      if(invoiceEnabled)out.invoiceMissing+=validated.missing.length;
    }
  }
  for(const sale of existing.values()){
    const raw=sale.raw_data||{};
    if(raw.marketplace_account_id!==a.id)throw Error('Cross-account sale');
    const captureEvidence=observations.get(sale.order_id);
    const order=captureEvidence?.order||raw.payload?.order;
    if(!order){out.missingOrder++;continue;}
    let finance=captureShopeeOrderFinance(a.id,sale.order_id,order,raw.shopee_finance);
    const paymentExpected=historicalPaymentExpected(finance.order.status,positiveRelease(sale.order_id));
    if(paymentExpected&&!finance.order.paidAt){
      out.paymentTimeMissing++;
      if(out.paymentTimeExceptions.length<100)out.paymentTimeExceptions.push({orderSn:sale.order_id,status:finance.order.status});
    }
    const paymentProof=captureEvidence?historicPaymentEvidence(finance,order,captureEvidence):null;
    if(paymentProof&&!raw.shopee_payment_time_evidence&&!(raw.shopee_finance?.order?.paidAt||raw.payload?.order?.pay_time))out.paymentTimeRecovered++;
    if(captureEvidence&&write&&finance.invoice.updateTime===Number(order.update_time)&&finance.invoice.status==="verified_formula")
      finance={...finance,invoice:{...finance.invoice,evidenceId:captureEvidence.evidenceId,observedAt:captureEvidence.observedAt}};
    const settlement=settlements.get(sale.order_id);
    if(settlement){
      finance=attachShopeeSettlement(finance,settlement);
    }
    // Existing historical paid sales without a release can be enriched without
    // invoking inventory/order recovery. Cap the per-account requests.
    if(!stored&&!settlement&&shouldFetchShopeePreview(finance)){
      if(out.previewRequests>=100){out.previewDeferred++;}
      else {
        out.previewRequests++;
        const attemptedAt=new Date().toISOString();
        let preview;
        try {
          const {response:r,evidence}=await request(a,'shopee_escrow_preview','/api/v2/payment/get_escrow_detail',{order_sn:sale.order_id},out);
          preview=makeShopeePreview(finance,r,attemptedAt);
          if(write)preview={...preview,evidenceId:evidence.id};
        } catch {preview=makeShopeePreview(finance,null,attemptedAt);}
        if(preview.state!=='observed')out.previewFailed++;
        finance=attachShopeePreview(finance,preview);
      }
    }
    const plan=planShopeeSaleWrite(finance,sale),columns=plan.columns,p=shopeeFinanceProjection(finance);
    if(p.expectedNet!==null)out.previewAvailable++;
    if(plan.protectedLegacy)out.protectedLegacy++;
    if(p.confirmed)out.confirmed++;else out.pending++;
    if(finance.invoice.status==='verified_formula')out.invoiceVerified++;
    if(sale.valor_frete===1&&typeof raw.payload?.order?.actual_shipping_fee_confirmed==='boolean'&&raw.payload.order.actual_shipping_fee_confirmed)out.falseFreightCandidates++;
    const changes=Object.entries(columns).some(([k,v])=>k.startsWith('valor_')?(v==null?sale[k]!=null:sale[k]==null||Number(sale[k])!==v):Date.parse(sale[k])!==Date.parse(v))||
      JSON.stringify(raw.shopee_finance)!==JSON.stringify(finance)||(write&&!!paymentProof&&!raw.shopee_payment_time_evidence);
    if(!changes)continue;
    out.plannedUpdates++;
    if(apply){
      const saved=await read(db.from('venda').update({...columns,raw_data:{...raw,shopee_finance:finance,...(plan.legacy?{shopee_finance_legacy:plan.legacy}:{}),...(paymentProof&&!raw.shopee_payment_time_evidence?{shopee_payment_time_evidence:paymentProof}:{})},updated_at:new Date().toISOString()})
        .eq('id',sale.id).eq('updated_at',sale.updated_at).eq('marketplace','shopee').eq('raw_data->>marketplace_account_id',a.id).select('id'));
      if(saved.length!==1){out.concurrent++;continue;}out.salesUpdated++;
    }
  }
  out.status=out.conflicts||out.concurrent||out.adjustmentsWithoutRelease||out.staleDetails||out.missingOrder||out.invoiceMissing||out.releasesWithoutSale||out.previewDeferred||out.previewFailed||out.orderDetailMissing||out.paymentTimeMissing||out.walletCreditPending||out.walletCreditAmbiguous?'partial':'complete';
}
const accounts=await read(db.from('config_marketplace_accounts').select(stored?'id,name,marketplace,shop_id,account_id':'id,name,marketplace,shop_id,account_id,client_id,client_secret,access_token,token_expires_at,api_base_url').eq('marketplace','shopee').in('name',names));
if(accounts.length!==names.length||new Set(accounts.map(a=>a.name)).size!==names.length)throw Error('Account selection mismatch');
if(write)await read(db.from('financial_import_runs').insert({id:runId,period_start:window.start,period_end:window.end,collector_version:summary.collectorVersion,status:'running'}));
for(const a of accounts){
  const out={account:a.name,status:'running',requests:{},inserted:0,replayed:0,detailReused:0,previewReleaseReused:0,previewRequests:0,previewDeferred:0,previewFailed:0,previewAvailable:0,orderDetailRequested:0,orderDetailMissing:0,paymentTimeRecovered:0,paymentTimeMissing:0,paymentTimeExceptions:[],staleDetails:0,conflicts:0,confirmed:0,pending:0,invoiceVerified:0,invoiceMissing:0,missingOrder:0,falseFreightCandidates:0,plannedUpdates:0,protectedLegacy:0,salesUpdated:0,concurrent:0};
  summary.accounts.push(out);
  try{await financeAccount(a,out);}catch(e){out.status='partial';out.error=e instanceof Error?e.message:'Unexpected failure';}
  console.log(JSON.stringify(out));
}
summary.status=summary.accounts.every(a=>a.status==='complete')?'complete':'partial';
if(write)await read(db.from('financial_import_runs').update({status:summary.status,finished_at:new Date().toISOString(),summary}).eq('id',runId));
console.log(JSON.stringify(summary));
if(summary.status!=='complete')process.exitCode=1;
