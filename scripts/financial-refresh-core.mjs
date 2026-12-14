// Financial refresh: date-only fields remain day labels, never real timestamps.
import { csvRecords, reportMovementDate, statementPayloadKey, inPeriod } from './financial-import-core.mjs';
export function refreshPeriod(start,end,now=Date.now()){
  if(!start||!end)throw new Error('Supply explicit --start and --end (ISO UTC)');
  const a=Date.parse(start), b=Date.parse(end);
  if(!Number.isFinite(a)||!Number.isFinite(b)||a<Date.parse('2026-10-01T03:00:00Z')||b<=a||b>now||b-a>31*86400000||new Date(a).toISOString().slice(11)!=='03:00:00.000Z')throw new Error('Invalid period: BRT midnight start, end not future, maximum 31 days');
  return {start:new Date(a).toISOString(),end:new Date(b).toISOString()};
}
export function refreshRows(text,separator){
  const [header,...records]=csvRecords(text.replace(/^\uFEFF/,''),separator);
  if(!header||(!header.fields.includes('SETTLEMENT_DATE')&&!header.fields.includes('SETTLEMENT_DATE_SHORT'))||!header.fields.includes('SOURCE_ID')||!header.fields.includes('TRANSACTION_TYPE')||!header.fields.includes('REAL_AMOUNT'))throw new Error('Missing required statement columns');
  if(new Set(header.fields).size!==header.fields.length)throw new Error('Duplicate CSV header');
  return records.map(record=>{if(record.fields.length!==header.fields.length)throw new Error('CSV width mismatch');return {payload:Object.fromEntries(header.fields.map((h,i)=>[h,record.fields[i]])),raw:record.raw};});
}
export function movement(payload){
  if(payload.SETTLEMENT_DATE)return {date:reportMovementDate(payload),dateBasis:'SETTLEMENT_DATE (statement event/approval; not effective release)',precision:'timestamp'};
  const day=payload.SETTLEMENT_DATE_SHORT;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day||'')||!Number.isFinite(Date.parse(day))||new Date(day).toISOString().slice(0,10)!==day)throw new Error('Missing/invalid statement day');
  return {date:day+'T03:00:00.000Z',dateBasis:'SETTLEMENT_DATE_SHORT (source calendar day only; BRT midnight storage anchor, NOT an observed timestamp)',precision:'day'};
}
export function reportMatches(report,window){
  const end=Date.parse(window.end), day=86400000, offset=3*3600000;
  const rounded=(Math.floor((end-offset)/day)+1)*day+offset;
  const reportEnd=Date.parse(report.end_date), created=Date.parse(report.date_created||report.generation_date||'');
  return Date.parse(report.begin_date)===Date.parse(window.start)&&reportEnd>=end-1000&&reportEnd<=rounded&&Number.isFinite(created)&&created>=end;
}
export function planRefresh(rows,previous,window){
  const used=new Set(),occurrences=new Map();
  const dayKey=(p)=>p.SETTLEMENT_DATE_SHORT||String(p.SETTLEMENT_DATE||'').slice(0,10);
  const identity=(p,m)=>{if(!p.SOURCE_ID||!p.TRANSACTION_TYPE)throw new Error('Missing statement identity');return p.SOURCE_ID+':'+p.TRANSACTION_TYPE+':'+(m.precision==='day'?'date:'+dayKey(p):new Date(m.date).toISOString());};
  const prepared=rows.map(r=>({...r,m:movement(r.payload)})).filter(r=>inPeriod(r.m.date,window)&&(r.m.precision!=='day'||Date.parse(r.m.date)+86400000<=Date.parse(window.end))).map(r=>({...r,base:identity(r.payload,r.m),hash:statementPayloadKey(r.payload)}));
  prepared.sort((a,b)=>a.base.localeCompare(b.base)||a.hash.localeCompare(b.hash));
  return prepared.map(r=>{
    const p=r.payload, sameEvent=previous.filter(e=>e.original_payload?.SOURCE_ID===p.SOURCE_ID&&e.original_payload?.TRANSACTION_TYPE===p.TRANSACTION_TYPE&&dayKey(e.original_payload)===dayKey(p));
    if(sameEvent.some(e=>Boolean(e.original_payload.SETTLEMENT_DATE_SHORT&&!e.original_payload.SETTLEMENT_DATE)!==(r.m.precision==='day')))throw new Error('Mixed date precision for existing statement event; manual snapshot review required');
    const n=(occurrences.get(r.base)||0)+1;occurrences.set(r.base,n);
    const reuse=previous.find(e=>!used.has(e.id)&&e.original_line===r.raw)||previous.find(e=>!used.has(e.id)&&statementPayloadKey(e.original_payload)===r.hash);
    if(reuse)used.add(reuse.id);
    return {payload:p,raw:r.raw,date:r.m.date,dateBasis:r.m.dateBasis,externalId:r.base+':'+n,reuseId:reuse?.id||null};
  });
}
// Only live report tasks suppress generation; a failed task is evidence of failure.
export function reportState(reports,window){
  const matches=reports.filter(r=>reportMatches(r,window));
  if(matches.some(r=>r.status==='processed'&&r.file_name))return 'ready';
  if(matches.some(r=>['pending','processing','in_process'].includes(r.status)))return 'waiting';
  return matches.length?'failed':'missing';
}
export function failureKind(error){
  if(error?.waiting)return 'waiting';
  const status=error?.httpStatus;
  if(status===429||status>=500||error?.name==='TimeoutError'||error?.name==='TypeError')return 'retryable';
  return 'definitive';
}
