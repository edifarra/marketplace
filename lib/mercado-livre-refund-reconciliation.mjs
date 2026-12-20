// Read-only projection of actual refunded-order cash movements. Commercial sale
// amounts, inventory, case status and payment observations are never modified.
const DAY=86400000, BRT=3*3600000;
export const REFUND_HISTORY_START = '2026-10-01T03:00:00.000Z';
const TYPES=new Set(['SETTLEMENT','REFUND','DISPUTE','SETTLEMENT_SHIPPING','DISPUTE_SHIPPING']);
const PAYMENT_TYPES=new Set(['SETTLEMENT','REFUND','DISPUTE']);
const id=x=>String(x??'');
const official=x=>/^\d+$/.test(id(x));
const time=x=>typeof x==='string'&&x!==''?Date.parse(x):NaN;
const day=x=>Math.floor((x-BRT)/DAY)*DAY+BRT;
export function cents(value) {
  if(value==null||value==='')return null;
  const m=String(value).match(/^(-?)(\d+)(?:\.(\d{1,2})0*)?$/);
  if(!m)return null;
  const n=Number(m[2])*100+Number((m[3]||'').padEnd(2,'0'));
  return Number.isSafeInteger(n)?(m[1]?-n:n):null;
}
const add=(a,b)=>Number.isSafeInteger(a+b)?a+b:NaN;
const sameIds=(a,b)=>a.length===b.length&&new Set(a).size===a.length&&new Set(b).size===b.length&&a.every(x=>b.includes(x));

/** Only one complete official snapshot per full BRT day. Later rediscovery
 * of an older CSV does not supersede a newer official report. A day-only
 * anchor never proves an intraday cutoff. Snapshot membership preserves
 * distinct same-value occurrences and excludes obsolete observations. */
export function refundSnapshots(runs, accountName) {
  const snapshots=[];
  for(const run of runs) {
    if(!['complete','partial'].includes(run.status)||!Number.isFinite(time(run.finished_at)))continue;
    const start=time(run.period_start),end=time(run.period_end);
    if(!Number.isFinite(start)||!Number.isFinite(end)||start>=end)continue;
    const accounts=Array.isArray(run.accounts)?run.accounts:run.summary?.accounts;
    if(!Array.isArray(accounts))continue;
    const matched=accounts.filter(a=>a.account===accountName);
    if(matched.length!==1)continue;
    const sources=matched[0].sources?.filter(s=>s.source==='mp_settlement_report')??[];
    if(sources.length!==1)continue;
    const s=sources[0], rep=s.selectedReport, ids=s.selectedEntryIds;
    const created=time(rep?.date_created);
    if(s.status!=='complete'||!official(rep?.id)||!Array.isArray(ids)||new Set(ids).size!==ids.length
      ||ids.some(x=>typeof x!=='string'||!x)
      ||time(s.coverage?.start)!==start||time(s.coverage?.end)!==end
      ||time(rep.coverage?.start)!==start||time(rep.coverage?.end)!==end
      ||!Number.isFinite(created)||created<end)continue;
    // Excluded withdrawals do not affect commercial refund movements, but
    // arbitrary/incomplete collector warnings are not silently accepted.
    if(s.coverageWarning&&!['Day-only statement cannot prove an intraday cutoff','Existing report excludes withdrawals; returned rows only, not complete account coverage.'].includes(s.coverageWarning))continue;
    snapshots.push({runId:run.id,reportId:id(rep.id),start,end,created,finished:time(run.finished_at),ids:new Set(ids)});
  }
  return snapshots.sort((a,b)=>b.created-a.created||b.reportId.localeCompare(a.reportId,undefined,{numeric:true})||b.finished-a.finished||String(b.runId).localeCompare(String(a.runId)));
}
const chooseDay=(snapshots,d)=>snapshots.find(s=>s.start<=d&&s.end>=d+DAY);
/** Resolve the canonical set only for the requested account/order, with
 * complete contiguous day coverage through the current payment observation.
 * Later complete days are considered as well (e.g. post-refund fees). */
function selectEvidence(snapshots, entries, accountId, from, through) {
  const first=day(from),last=day(through);
  if(!Number.isFinite(first)||!Number.isFinite(last)||last<first||last-first>366*DAY)return {reason:'periodo_sem_cobertura'};
  const days=new Map();
  for(let d=first;d<=last;d+=DAY){
    const snapshot=chooseDay(snapshots,d);
    if(!snapshot)return {reason:'periodo_sem_cobertura'};
    days.set(d,snapshot);
  }
  // Continue only while coverage is contiguous, stopping before an intraday
  // gap. Never use movements beyond a gap to manufacture a zero balance.
  for(let d=last+DAY;d<=first+366*DAY;d+=DAY){
    const snapshot=chooseDay(snapshots,d);if(!snapshot)break;days.set(d,snapshot);
  }
  const rows=[],seen=new Set();
  const coveredThrough=new Date(Math.max(...days.keys())+DAY).toISOString();
  for(const e of entries){
    if(e.account_id!==accountId||e.source!=='mp_settlement_report')continue;
    const d=day(time(e.occurred_at)),snapshot=days.get(d);
    if(!snapshot?.ids.has(e.id))continue;
    if(seen.has(e.id))return {reason:'identidade_duplicada'};
    seen.add(e.id);rows.push({...e,reportId:snapshot.reportId,runId:snapshot.runId});
  }
  return {rows,coveredThrough};
}
const base=(x,state,reason)=>({...x,state,reason,netCents:null,shippingCents:null,marketplaceFeeCents:null,feeCents:null,evidence:[]});
function nonReceiving(p) {
  return ['cancelled','rejected'].includes(p.status)&&cents(p.net_received_amount)===0&&cents(p.transaction_amount_refunded)===0&&!p.approved_at&&!p.effective_release_at;
}
function payloadFields(e) {
  const p=e.original_payload||{};
  const monetary={net:cents(e.signed_amount),gross:cents(p.TRANSACTION_AMOUNT),fee:cents(p.FEE_AMOUNT),shipping:cents(p.SHIPPING_FEE_AMOUNT),mkp:cents(p.MKP_FEE_AMOUNT),financing:cents(p.FINANCING_FEE_AMOUNT),tax:cents(p.TAXES_AMOUNT)};
  // ED CSV lacks currency in some official configurations; payment identity
  // and BRL are independently verified. Any explicit other currency blocks.
  if((e.currency&&e.currency!=='BRL')||[p.TRANSACTION_CURRENCY,p.SETTLEMENT_CURRENCY].some(c=>c&&c!=='BRL')
    ||Object.values(monetary).some(v=>v===null)
    ||(cents(p.REAL_AMOUNT||p.SETTLEMENT_NET_AMOUNT)!==monetary.net))return null;
  return monetary;
}
function sums(rows) {
  const result={net:0,gross:0,fee:0,shipping:0,mkp:0,financing:0,tax:0};
  for(const row of rows) {
    const m=payloadFields(row);if(!m)return null;
    for(const k of Object.keys(result))result[k]=add(result[k],m[k]);
  }
  return Object.values(result).every(Number.isSafeInteger)?result:null;
}
export function reconcileRefund({account,sale,payments,entries,snapshots}) {
  const accountId=id(account.id),saleId=sale?id(sale.id):null,orderId=sale?id(sale.order_id):id(payments[0]?.order_id_official);
  const x={accountId,accountName:account.name,saleId,orderId,date:sale?.data_venda??payments[0]?.approved_at??null,linked:Boolean(sale),paymentIds:payments.map(p=>id(p.payment_id)).sort()};
  if(!payments.length||!official(orderId)||new Set(x.paymentIds).size!==x.paymentIds.length||x.paymentIds.some(p=>!official(p))
    ||payments.some(p=>p.account_id!==accountId||p.currency!=='BRL'||id(p.order_id_official)!==orderId||(sale?id(p.sale_id)!==saleId:p.sale_id!=null)))
    return base(x,'pending','identidade_pagamento');
  if(sale&&(sale.marketplace!=='mercado_livre'||sale.account_id!==accountId||
    !Array.isArray(sale.order_payments)||!sameIds(sale.order_payments.map(p=>id(p.id)),x.paymentIds)))
    return base(x,'pending','identidade_pedido');
  if(payments.some(p=>['in_mediation','charged_back'].includes(p.status)))return base(x,'mediation','mediacao');
  const refunded=payments.filter(p=>p.status==='refunded');
  if(!refunded.length||payments.some(p=>p.status!=='refunded'&&!nonReceiving(p))
    ||(sale&&sale.order_status!=='cancelled')||refunded.some(p=>cents(p.transaction_amount_refunded)<=0||cents(p.transaction_amount_refunded)===null))
    return base(x,'pending','reembolso_nao_integral');
  if(sale&&sale.order_payments.some(raw=>{const current=payments.find(p=>id(p.payment_id)===id(raw.id));return raw.status!==current.status||cents(raw.transaction_amount_refunded)!==cents(current.transaction_amount_refunded);}))
    return base(x,'pending','pedido_pagamento_divergentes');
  const saleDate=time(x.date), versions=refunded.map(p=>time(p.api_updated_at));
  const allIds=new Set(x.paymentIds),paymentIds=new Set(refunded.map(p=>id(p.payment_id)));
  const candidateEntries=entries.filter(e=>e.account_id===accountId&&e.source==='mp_settlement_report'
    &&(allIds.has(id(e.original_payload?.SOURCE_ID))||id(e.original_payload?.ORDER_ID)===orderId));
  const dates=candidateEntries.map(e=>time(e.occurred_at));
  // A report calendar date can precede the recorded sale day (e.g. a
  // midnight boundary and a day-only source). Official identity, not a guessed
  // timestamp, determines membership. Include both observed dates.
  const from=Math.min(saleDate,...dates),through=Math.max(saleDate,...versions,...dates);
  if(!versions.every(Number.isFinite)||!dates.every(Number.isFinite)||!Number.isFinite(saleDate)
    ||saleDate<time(REFUND_HISTORY_START)||day(from)<time(REFUND_HISTORY_START))
    return base(x,'pending','data_indisponivel');
  const selection=selectEvidence(snapshots,candidateEntries,accountId,from,through);
  if(!selection.rows)return base(x,'pending',selection.reason);
  const relevant=[];
  for(const e of selection.rows) {
    const p=e.original_payload||{},pid=id(p.SOURCE_ID),oid=id(p.ORDER_ID),kind=id(p.TRANSACTION_TYPE);
    const direct=allIds.has(pid),order=oid===orderId;
    if(!direct&&!order)continue;
    // Account-yield SETTLEMENT rows have no sale identity. Never coerce them
    // into this projection. Non-attributed commercial movements fail closed.
    if(!TYPES.has(kind))return base(x,'pending','movimento_nao_classificado');
    if(PAYMENT_TYPES.has(kind)){
      if(!paymentIds.has(pid)||!order)return base(x,'pending','movimento_sem_vinculo');
      if(sale?.shipment_id&&id(p.SHIPPING_ID)!==id(sale.shipment_id))return base(x,'pending','envio_divergente');
    }else{
      if(!sale||!order||!sale.shipment_id||id(p.SHIPPING_ID)!==id(sale.shipment_id))return base(x,'pending','frete_sem_vinculo');
    }
    relevant.push(e);
  }
  // Same economic observation on different days of different report
  // versions can be a re-dated row. Do not double count or infer identity.
  // Distinct occurrences in a single official snapshot remain intact.
  const shapes=new Map();
  for(const e of relevant){
    const p=e.original_payload,m=payloadFields(e);
    if(!m)return base(x,'pending','saldo_residual_nao_explicado');
    const k=JSON.stringify([p.SOURCE_ID,p.TRANSACTION_TYPE,p.ORDER_ID,p.SHIPPING_ID,m]);
    const previous=shapes.get(k)||[];
    if(previous.some(x=>x.reportId!==e.reportId&&day(time(x.occurred_at))!==day(time(e.occurred_at))))
      return base(x,'pending','identidade_duplicada');
    previous.push(e);shapes.set(k,previous);
  }
  for(const p of refunded) {
    const ps=relevant.filter(e=>PAYMENT_TYPES.has(e.original_payload.TRANSACTION_TYPE)&&id(e.original_payload.SOURCE_ID)===id(p.payment_id));
    const initial=ps.filter(e=>e.original_payload.TRANSACTION_TYPE==='SETTLEMENT'),reverse=ps.filter(e=>['REFUND','DISPUTE'].includes(e.original_payload.TRANSACTION_TYPE));
    const orig=sums(initial),rev=sums(reverse),all=sums(ps);
    if(!initial.length||!reverse.length||!orig||!rev||!all||orig.gross<=0||rev.gross>=0||all.gross!==0)
      return base(x,'pending','credito_estorno_sem_prova');
  }
  const total=sums(relevant);
  if(!total||total.gross!==0||total.tax!==0||total.net!==total.fee||total.fee!==total.shipping+total.mkp+total.financing||total.net>0)
    return base(x,'pending','saldo_residual_nao_explicado');
  return {...x,state:'confirmed',reason:null,netCents:total.net,shippingCents:total.shipping,marketplaceFeeCents:total.mkp,feeCents:total.fee,financingCents:total.financing,coveredThrough:selection.coveredThrough,
    evidence:relevant.map(e=>({id:e.id,reportId:e.reportId,runId:e.runId,type:e.original_payload.TRANSACTION_TYPE,paymentId:id(e.original_payload.SOURCE_ID),date:e.occurred_at,cents:cents(e.signed_amount)})).sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id))};
}
