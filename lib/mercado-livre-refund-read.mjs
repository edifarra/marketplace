// Used only by the explicit Devoluções financial view. No marketplace API,
// writes, scheduler, or per-order remote requests. Bounded batched reads.
import {REFUND_HISTORY_START,refundSnapshots,reconcileRefund} from './mercado-livre-refund-reconciliation.mjs';
const PAGE=250,BATCH=50,DAY=86400000;
const STATUS=['refunded','in_mediation','charged_back'];
const PAYMENT='account_id,payment_id,sale_id,order_id_official,currency,status,approved_at,effective_release_at,api_updated_at,transaction_amount_refunded,net_received_amount';
const SALE='id,marketplace,order_id,shipment_id,data_venda,account_id:raw_data->>marketplace_account_id,order_status:raw_data->payload->order->>status,order_payments:raw_data->payload->order->payments';
const KEYS=['SOURCE_ID','ORDER_ID','SHIPPING_ID','TRANSACTION_TYPE','TRANSACTION_AMOUNT','FEE_AMOUNT','SHIPPING_FEE_AMOUNT','MKP_FEE_AMOUNT','FINANCING_FEE_AMOUNT','TAXES_AMOUNT','REAL_AMOUNT','SETTLEMENT_NET_AMOUNT','TRANSACTION_CURRENCY','SETTLEMENT_CURRENCY'];
const ENTRY='id,account_id,source,currency,occurred_at,signed_amount,'+KEYS.map(k=>`f_${k.toLowerCase()}:original_payload->>${k}`).join(',');
const isoDate=x=>/^\d{4}-\d{2}-\d{2}$/.test(String(x??''))&&Number.isFinite(Date.parse(x+'T03:00:00Z'))&&new Date(x+'T03:00:00Z').toISOString().slice(0,10)===x;
const todayBrt=now=>new Date(now.getTime()-3*3600000).toISOString().slice(0,10);
const official=x=>/^\d+$/.test(String(x??''));
const chunks=values=>Array.from({length:Math.ceil(values.length/BATCH)},(_,i)=>values.slice(i*BATCH,(i+1)*BATCH));
const unique=values=>[...new Set(values)];
async function checked(query){const r=await query;if(r.error||!Array.isArray(r.data))throw new Error('Consulta financeira indisponível');return r.data;}
async function pages(query,order) {
  const out=[];
  for(let offset=0;;offset+=PAGE){
    let q=query();for(const field of order)q=q.order(field);
    const rows=await checked(q.range(offset,offset+PAGE-1));out.push(...rows);
    if(rows.length<PAGE)return out;
    if(offset>=10000)throw new Error('Período excede o limite seguro. Reduza o período da consulta.');
  }
}
export function refundWindow(input={},now=new Date()){
  const today=todayBrt(now),earliest=REFUND_HISTORY_START.slice(0,10);
  const defaultStart=new Date(Date.parse(today+'T03:00:00Z')-365*DAY).toISOString().slice(0,10);
  const from=input.from||(defaultStart>earliest?defaultStart:earliest),to=input.to||today;
  if(!isoDate(from)||!isoDate(to)||from<earliest||to>today||from>to)
    throw new Error('Período inválido. Use datas de venda de 01/10/2026 até hoje.');
  const start=new Date(from+'T03:00:00Z'),end=new Date(Date.parse(to+'T03:00:00Z')+DAY);
  if(end-start>366*DAY)throw new Error('Selecione um período de até 366 dias.');
  return {from,to,start:start.toISOString(),end:end.toISOString(),today};
}
export async function loadMercadoLivreRefunds(db,input={},now=new Date()){
  const window=refundWindow(input,now);
  const accounts=await pages(()=>db.from('config_marketplace_accounts').select('id,name').eq('marketplace','mercado_livre'),['id']);
  const chosen=input.account?accounts.filter(a=>a.id===input.account):accounts;
  if(input.account&&!chosen.length)throw new Error('Conta do Mercado Livre inválida.');
  if(!chosen.length)return {window,accounts,rows:[]};
  const accountIds=chosen.map(a=>a.id);
  const seeds=await pages(()=>db.from('marketplace_payment_finance')
    .select(PAYMENT+`,sale:venda!marketplace_payment_finance_sale_id_fkey!inner(${SALE})`)
    .in('account_id',accountIds).in('status',STATUS).gte('sale.data_venda',window.start).lt('sale.data_venda',window.end),['account_id','payment_id']);
  const orphaned=await pages(()=>db.from('marketplace_payment_finance').select(PAYMENT)
    .in('account_id',accountIds).in('status',STATUS).is('sale_id',null)
    .or(`approved_at.is.null,and(approved_at.gte.${window.start},approved_at.lt.${window.end})`),['account_id','payment_id']);
  const sales=new Map();
  for(const p of seeds){
    if(!p.sale||p.sale.id!==p.sale_id)throw new Error('Vínculo de pagamento não retornado pela consulta.');
    sales.set(p.sale_id,p.sale);
  }
  const payments=[];
  for(const ids of chunks([...sales.keys()]))payments.push(...await pages(()=>db.from('marketplace_payment_finance').select(PAYMENT).in('sale_id',ids),['account_id','payment_id']));
  const pBySale=new Map();
  for(const p of payments){const list=pBySale.get(p.sale_id)||[];list.push(p);pBySale.set(p.sale_id,list);}
  const groups=[...sales.values()].map(sale=>({sale,payments:pBySale.get(sale.id)||[]}));
  // Keep unlinked payments separate, rather than creating synthetic sales or
  // post-sale cases. Missing date is shown as pending, not silently excluded.
  groups.push(...orphaned.map(payment=>({sale:null,payments:[payment]})));
  const out=[];
  for(const account of chosen){
    const targets=groups.filter(g=>g.sale?g.sale.account_id===account.id:g.payments[0]?.account_id===account.id);
    if(!targets.length)continue;
    const refundTargets=targets.filter(g=>g.payments.some(p=>p.status==='refunded'));
    const snapshots=refundTargets.length?refundSnapshots(await pages(()=>db.from('financial_import_runs')
      .select('id,period_start,period_end,finished_at,status,accounts:summary->accounts')
      .in('status',['complete','partial']).gte('period_end',REFUND_HISTORY_START)
      .contains('summary',{accounts:[{account:account.name,sources:[{source:'mp_settlement_report',status:'complete'}]}]}),['id']),account.name):[];
    const orderIds=unique(refundTargets.map(g=>g.sale?.order_id??g.payments[0]?.order_id_official).filter(official));
    const paymentIds=unique(refundTargets.flatMap(g=>g.payments.map(p=>p.payment_id)).filter(official));
    const entries=new Map();
    for(const [key,ids] of [['ORDER_ID',orderIds],['SOURCE_ID',paymentIds]])for(const batch of chunks(ids)){
      const rows=await pages(()=>db.from('financial_statement_entries').select(ENTRY)
        .eq('account_id',account.id).eq('source','mp_settlement_report').eq('semantic','account_transaction').gte('occurred_at',REFUND_HISTORY_START)
        .in('original_payload->>'+key,batch),['id']);
      for(const r of rows)if(!entries.has(r.id))entries.set(r.id,{
        id:r.id,account_id:r.account_id,source:r.source,currency:r.currency,occurred_at:r.occurred_at,signed_amount:r.signed_amount,
        original_payload:Object.fromEntries(KEYS.map(k=>[k,r['f_'+k.toLowerCase()]]))
      });
    }
    for(const group of targets)out.push(reconcileRefund({...group,account,entries:[...entries.values()],snapshots}));
  }
  if(out.length!==groups.length)throw new Error('Identidade da conta divergente na leitura financeira.');
  return {window,accounts,rows:out.sort((a,b)=>String(b.date??'').localeCompare(String(a.date??''))||a.orderId.localeCompare(b.orderId))};
}
