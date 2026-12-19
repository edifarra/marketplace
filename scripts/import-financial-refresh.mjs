import nextEnv from '@next/env';
import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { inPeriod, sha, parseLossless, decimal, amounts, latestProcessedReport, statementPayloadKey } from './financial-import-core.mjs';
import { refreshPeriod,refreshRows,reportMatches,planRefresh,reportState,failureKind,classifySettlementReconciliation } from './financial-refresh-core.mjs';
nextEnv.loadEnvConfig(process.cwd(), false, { info() {}, error() {} });
const args = process.argv.slice(2);
if (args.some(a => !['--write','--generate-reports','--dry-run','--replay-check'].includes(a) && !a.startsWith('--start=') && !a.startsWith('--end=') && !a.startsWith('--report=') && !a.startsWith('--accounts=') && !a.startsWith('--run-id=') && !a.startsWith('--sources='))) throw new Error('Unknown argument');
const write = args.includes('--write');
if (write && args.includes('--dry-run')) throw new Error('Choose write or dry-run');
if (args.includes('--generate-reports') && !write) throw new Error('Report creation requires --write');
const window = refreshPeriod(args.find(a=>a.startsWith('--start='))?.slice(8),args.find(a=>a.startsWith('--end='))?.slice(6));
const reportPath = args.find(a=>a.startsWith('--report='))?.slice(9);
const selectedAccounts = args.find(a=>a.startsWith('--accounts='))?.slice(11).split(',');
const sources = args.find(a=>a.startsWith('--sources='))?.slice(10).split(',') || ['mp_settlement_report','mp_payments'];
if(!sources.length||sources.some(s=>!['mp_settlement_report','mp_payments'].includes(s)))throw new Error('Unknown source');
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
if (new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname !== 'ukfefrdaivqzxeeknmqr.supabase.co') throw new Error('Unexpected Supabase project');
const requestedRunId = args.find(a=>a.startsWith('--run-id='))?.slice(9);
if (requestedRunId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedRunId)) throw new Error('Invalid run ID');
const runId = requestedRunId || randomUUID();
let pendingRows = [];
const summary = { runId, mode: write ? 'write' : 'dry-run', window, accounts: [], collectorVersion: '3-ml-refresh' };
const { data: accounts, error } = await db.from('config_marketplace_accounts').select('id,name,marketplace,active,access_token,token_expires_at,seller_id,account_id');
if (error) throw new Error(`Account read failed: ${error.code}`);
const mlAccounts=accounts.filter(a=>a.marketplace==='mercado_livre');
if(!mlAccounts.length||new Set(mlAccounts.map(a=>a.name)).size!==mlAccounts.length)throw new Error('Missing or ambiguous ML account names');
if(selectedAccounts?.some(name=>!mlAccounts.some(a=>a.name===name)))throw new Error('Unknown ML account');
if (write) await checked(db.from('financial_import_runs').insert({ id: runId, period_start: window.start, period_end: window.end, collector_version: '3-ml-refresh', status: 'running' }));
async function checked(query) { const result = await query; if (result.error) throw new Error(`Database operation failed: ${result.error.code} ${result.error.message}`); return result.data; }
async function request(a, source, path, params = {}, method = 'GET', body, retry = true, metadata = {}) {
  if (!a.access_token) throw new Error('Stored OAuth token missing');
  if (Date.parse(a.token_expires_at) <= Date.now()) {
    if (retry && await reloadToken(a)) return request(a, source, path, params, method, body, false, metadata);
    throw new Error('Stored OAuth token expired; renew through existing authorized connection flow');
  }
  const host = 'https://api.mercadopago.com';
  const url = new URL(path, host);
  if (url.origin !== host) throw new Error('Unexpected API host');
  for (const [key,value] of Object.entries(params)) url.searchParams.set(key,String(value));
  const response = await fetch(url, { method, redirect: 'error', headers: { Authorization: 'Bearer ' + a.access_token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(45000) });
  const bytes = Buffer.from(await response.arrayBuffer()), text = bytes.toString('utf8');
  const evidence = { id: randomUUID(), run_id: runId, account_id: a.id, source, endpoint: host + path, request_parameters: { method, query: params, ...metadata, ...(body ? { body } : {}) }, http_status: response.status, collected_at: new Date().toISOString(), response_headers: Object.fromEntries(['content-type','content-disposition','x-request-id','x-correlation-id','date'].map(k => [k, response.headers.get(k)])), body_base64: bytes.toString('base64'), body_sha256: sha(bytes) };
  if (write) await checked(db.from('financial_api_responses').insert(evidence));
  let json; try { json = parseLossless(text); } catch { /* CSV/binary report: exact bytes are retained. */ }
  const ok = response.ok && !json?.error;
  if (!ok && method === 'GET' && retry && [401,403].includes(response.status) && await reloadToken(a)) return request(a, source, path, params, method, body, false, metadata);
  if (!ok) throw Object.assign(new Error(`${source} ${path}: HTTP ${response.status}`),{httpStatus:response.status});
  return { json, text, evidence };
}
async function reloadToken(account) {
  const { data, error } = await db.from('config_marketplace_accounts').select('access_token,token_expires_at').eq('id', account.id).single();
  if (error || !data?.access_token || data.access_token === account.access_token) return false;
  // The existing worker may rotate tokens while a manual collection is running.
  // Reload only; this importer never renews or writes existing credentials.
  Object.assign(account, data); return true;
}
async function save(a, source, semantic, externalId, date, dateBasis, currency, amount, sign, payload, evidence, raw = null) {
  if (!inPeriod(date, window)) return { excluded: 1 };
  if (!externalId) throw new Error(`${source}: missing identity`);
  const digest = source === 'mp_settlement_report' ? statementPayloadKey(payload) : sha(JSON.stringify(payload));
  const row = { id: randomUUID(), account_id: a.id, account_name: a.name, source, semantic, external_id: String(externalId), transaction_type: source === 'mp_settlement_report' && typeof payload.TRANSACTION_TYPE === 'string' ? payload.TRANSACTION_TYPE : null, occurred_at: new Date(date).toISOString(), date_basis: dateBasis, currency: currency || null, currency_basis: currency ? 'API field' : 'not supplied by source; not inferred', amount: decimal(amount), signed_amount: decimal(sign), direction: sign === null ? 'unknown' : Number(sign) > 0 ? 'credit' : Number(sign) < 0 ? 'debit' : 'zero', amounts: amounts(payload), original_payload: payload, original_line: raw, payload_sha256: digest, response_id: evidence.id, collected_at: evidence.collected_at };
  let inserted = 0;
  if (write) {
    pendingRows.push(row);
  }
  return { eligible: 1, inserted, entryId:write ? row.id : null };
}
async function task(accountSummary, label, work) {
  const result = { source: label, coverage: window, eligible: 0, inserted: 0, excluded: 0, requests: 0 };
  accountSummary.sources.push(result);
  try { await work(result); result.status = 'complete'; }
  catch (e) { result.status = failureKind(e)==='waiting'?'waiting':'blocked'; result.failureKind = failureKind(e); result.error = e.message; pendingRows = []; result.selectedEntryIds = []; }
  try {
    while (pendingRows.length) {
      const batch = pendingRows.slice(0, 100);
      const options = { onConflict: 'account_id,source,semantic,external_id,transaction_type,payload_sha256', ignoreDuplicates: true };
      const inserted = await checked(db.from('financial_statement_entries').upsert(batch, options).select('id,external_id,payload_sha256'));
      result.inserted += inserted.length;
      if(result.selectedEntryIds && inserted.length!==batch.length) {
        const concurrent=await checked(db.from('financial_statement_entries').select('id,external_id,transaction_type,payload_sha256').eq('account_id',batch[0].account_id).eq('source',batch[0].source).in('external_id',batch.map(r=>r.external_id)));
        for(const row of batch) {
          const saved=concurrent.find(r=>r.external_id===row.external_id && r.transaction_type===row.transaction_type && r.payload_sha256===row.payload_sha256);
          if(!saved)throw new Error('Snapshot membership could not be verified');
          result.selectedEntryIds=result.selectedEntryIds.map(id=>id===row.id?saved.id:id);
        }
      }
      if (args.includes('--replay-check')) {
        const replay = await checked(db.from('financial_statement_entries').upsert(batch, options).select('id'));
        if (replay.length) throw new Error('Idempotency violation');
      }
      pendingRows.splice(0, batch.length);
    }
  } catch (e) { result.status = failureKind(e)==='waiting'?'waiting':'blocked'; result.failureKind = failureKind(e); result.error = e.message; pendingRows = []; }
  console.log(JSON.stringify({ account: accountSummary.account, ...result }));
}
const add = (result, counts) => { for (const key of ['eligible','inserted','excluded']) result[key] += counts[key] || 0; };
async function mercadoPago(a, out) {
  if(sources.includes('mp_settlement_report')) await task(out, 'mp_settlement_report', async result => {
    const configuration = (await request(a, 'mp_settlement_report', '/v1/account/settlement_report/config')).json; result.requests++;
    result.configuration = { include_withdraw: configuration.include_withdraw, scheduled: configuration.scheduled, columns: configuration.columns };
    let list = (await request(a, 'mp_settlement_report', '/v1/account/settlement_report/list')).json; result.requests++;
    if (!Array.isArray(list)) throw new Error('Unexpected report list');
    // Mercado Pago expands end_date to the end of its report day. Normalize only
    // our requested window; do not generate a second task because of this rounding.
    const matches = item => reportMatches(item,window);
    if (reportState(list,window)==='missing' && write) {
      // Accepted POST evidence survives worker crashes and delayed list visibility.
      const accepted = await checked(db.from('financial_api_responses').select('id')
        .eq('account_id',a.id).eq('source','mp_settlement_report')
        .eq('endpoint','https://api.mercadopago.com/v1/account/settlement_report')
        .eq('http_status',202).contains('request_parameters',{method:'POST',body:{begin_date:window.start,end_date:window.end}}).limit(1));
      if(accepted.length)throw Object.assign(new Error('Accepted report not yet visible in list'),{waiting:true});
    }
    if (reportState(list,window)==='missing' && args.includes('--generate-reports')) {
      const generated = (await request(a, 'mp_settlement_report', '/v1/account/settlement_report', {}, 'POST', { begin_date: window.start, end_date: window.end })).json;
      result.requests++; result.generatedTaskId = generated.id;
      result.generatedPeriod = { begin: generated.begin_date, end: generated.end_date };
      list = (await request(a, 'mp_settlement_report', '/v1/account/settlement_report/list')).json; result.requests++;
    }
    const reports = list.filter(matches); result.reports = reports.map(r => ({ id: r.id, status: r.status, file_name: r.file_name }));
    if (!reports.length) throw Object.assign(new Error('Report accepted; awaiting list visibility'),{waiting:Boolean(result.generatedTaskId)});
    const selected = latestProcessedReport(reports);
    if (!selected) throw Object.assign(new Error('Report generation '+reportState(list,window)),{waiting:reportState(list,window)==='waiting'});
    result.selectedReport = { id: selected.id, file_name: selected.file_name, date_created: selected.date_created, coverage: window };
    result.selectedEntryIds=[];
    result.limitations = ['MONEY_RELEASE_DATE is forecast; effective release is not supplied by this statement.'];
    for (const report of [selected]) {
      if (!report.file_name.endsWith('.csv')) throw new Error('Only CSV normalization supported; configure a new CSV report through official console');
      const reportVersion = `${report.date_created || report.generation_date || ''}:${String(report.id).padStart(24,'0')}`;
      const { text, evidence } = await request(a, 'mp_settlement_report', '/v1/account/settlement_report/' + encodeURIComponent(report.file_name), {}, 'GET', undefined, true, { report_version:reportVersion, coverage:window }); result.requests++;
      // Read only, including legacy identities. Replaying a historical file is
      // not an authorization to repair its old textual projection.
      const previous=[];
      for (let offset=0;;offset+=1000) {
        const page=await checked(db.from('financial_statement_entries').select('id,external_id,original_line,original_payload,response_id').eq('account_id',a.id).eq('source','mp_settlement_report').order('id').range(offset,offset+999));
        previous.push(...page); if(page.length<1000)break;
      }
      const rows=refreshRows(text,configuration.separator || ',');
      const plan=planRefresh(rows,previous,window);result.excluded+=rows.length-plan.length;
      result.reconciliation=classifySettlementReconciliation(plan);
      if(rows.some(r=>r.payload.SETTLEMENT_DATE_SHORT&&!r.payload.SETTLEMENT_DATE) && (Date.parse(window.end)-3*3600000)%86400000!==0) result.coverageWarning='Day-only statement cannot prove an intraday cutoff';
      if(plan.some(r=>r.dateBasis.includes('SHORT'))) result.limitations.push('Date-only labels: storage midnight is not an observed timestamp; intraday cutoff cannot be established from this CSV. Coverage is as of report creation.');
      for (const { payload, raw, externalId, reuseId, date, dateBasis } of plan) {
        if(reuseId) {result.selectedEntryIds.push(reuseId);result.replayed=(result.replayed||0)+1;continue;}
        const value = payload.REAL_AMOUNT || payload.SETTLEMENT_NET_AMOUNT;
        const saved=await save(a, 'mp_settlement_report', 'account_transaction', externalId, date, dateBasis, payload.SETTLEMENT_CURRENCY || payload.TRANSACTION_CURRENCY, value, decimal(value), payload, evidence, raw);
        if(saved.entryId)result.selectedEntryIds.push(saved.entryId);
        add(result,saved);
      }
    }
    if (configuration.include_withdraw !== true) result.coverageWarning = 'Existing report excludes withdrawals; returned rows only, not complete account coverage.';
  });
  // Supplemental payment observations are explicitly distinct from account statement.
  if(sources.includes('mp_payments')) await task(out, 'mp_payments', async result => {
    for (let offset = 0; ; offset += 100) {
      const { json, evidence } = await request(a, 'mp_payments', '/v1/payments/search', { range: 'date_created', begin_date: window.start, end_date: window.end, sort: 'date_created', criteria: 'asc', limit: 100, offset }); result.requests++;
      if (!Array.isArray(json.results) || !json.paging) throw new Error('Unexpected payments pagination');
      for (const payment of json.results) {
        const owner = String(a.seller_id || a.account_id);
        const role = String(payment.collector_id ?? payment.collector?.id) === owner ? 'collector' : String(payment.payer?.id ?? payment.payer_id) === owner ? 'payer' : null;
        if (!role) throw new Error('Payment has neither collector nor payer matching account; response retained for review');
        add(result, await save(a, 'mp_payments', role === 'collector' ? 'payment_snapshot' : 'payer_payment_snapshot', payment.id, payment.date_created, 'date_created (not release or cash movement)', payment.currency_id, payment.transaction_amount, null, payment, evidence));
      }
      if (offset + json.results.length >= Number(json.paging.total)) break;
      if (!json.results.length || offset >= 9900) throw new Error('Payment pagination incomplete; partition range before continuing');
    }
  });
}
try {
  for (const account of mlAccounts.filter(a => !selectedAccounts || selectedAccounts.includes(a.name))) {
    const out = { account: account.name, sources: [] }; summary.accounts.push(out);
    await mercadoPago(account, out);
  }
  summary.status = summary.accounts.some(a => a.sources.some(s => s.status !== 'complete'||s.coverageWarning)) ? 'partial' : 'complete';
} catch (e) { summary.status = 'failed'; summary.error = e.message; }
if (write) await checked(db.from('financial_import_runs').update({ finished_at: new Date().toISOString(), status: summary.status, summary }).eq('id', runId));
if (reportPath) writeFileSync(reportPath, JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
if (summary.status !== 'complete') process.exitCode = 1;
