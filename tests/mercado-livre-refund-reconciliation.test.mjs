import test from 'node:test';
import assert from 'node:assert/strict';
import {refundSnapshots,reconcileRefund,cents} from '../lib/mercado-livre-refund-reconciliation.mjs';
import {loadMercadoLivreRefunds,refundWindow} from '../lib/mercado-livre-refund-read.mjs';

const account={id:'acct-1',name:'ML-ED'};
const p={account_id:account.id,payment_id:'123',sale_id:'sale1',order_id_official:'456',currency:'BRL',status:'refunded',approved_at:'2026-11-07T03:20:00Z',api_updated_at:'2026-11-20T15:00:00Z',transaction_amount_refunded:'179.00',net_received_amount:'155.73'};
const sale={id:p.sale_id,marketplace:'mercado_livre',account_id:account.id,order_id:'456',shipment_id:'789',data_venda:'2026-11-07T03:20:00Z',order_status:'cancelled',order_payments:[{id:123,status:'refunded',transaction_amount_refunded:179}]};
const entry=(identity,kind,date,net,gross,fee,shipping,mkp,financing='0.00',extra={})=>({
 id:identity,account_id:account.id,source:'mp_settlement_report',currency:null,occurred_at:date,signed_amount:net,
 original_payload:{SOURCE_ID:'123',ORDER_ID:'456',SHIPPING_ID:'789',TRANSACTION_TYPE:kind,REAL_AMOUNT:net,TRANSACTION_AMOUNT:gross,FEE_AMOUNT:fee,SHIPPING_FEE_AMOUNT:shipping,MKP_FEE_AMOUNT:mkp,FINANCING_FEE_AMOUNT:financing,TAXES_AMOUNT:'0.00',...extra}
});
const credit=entry('credit','SETTLEMENT','2026-11-06T03:00:00Z','155.73','179.00','-23.27','0','-22.75','-0.52');
const reverse=entry('reverse','DISPUTE','2026-11-19T03:00:00Z','-155.73','-179.00','23.27','0','22.75','0.52');
const expense=entry('expense','DISPUTE','2026-11-14T03:00:00Z','-15.99','0','-15.99','0','-15.99');
const freight1=entry('ship-credit','SETTLEMENT_SHIPPING','2026-11-06T03:00:00Z','0','15.99','-15.99','-15.99','0','0',{SOURCE_ID:'555'});
const freight2=entry('ship-reversal','DISPUTE_SHIPPING','2026-11-19T03:00:00Z','0','-15.99','15.99','15.99','0','0',{SOURCE_ID:'555'});
const run=(rows,{start='2026-11-01T03:00:00Z',end='2026-12-01T03:00:00Z',created='2026-12-19T10:00:00Z',id='909',name=account.name,warning,status='complete'}={})=>({
 id:'run-'+id,period_start:start,period_end:end,finished_at:'2026-12-20T02:00:00Z',status:'complete',accounts:[{account:name,sources:[{source:'mp_settlement_report',status,coverage:{start,end},selectedReport:{id,date_created:created,coverage:{start,end}},selectedEntryIds:rows.map(e=>e.id),coverageWarning:warning}]}]});
const result=(entries=[credit,reverse],options={})=>reconcileRefund({account,sale,payments:[p],entries,
 snapshots:refundSnapshots([run(entries)],account.name),...options});

test('reembolso integral zerado; data oficial anterior à data da venda não é descartada',()=>{
 const x=result();assert.equal(x.state,'confirmed');assert.equal(x.netCents,0);assert.equal(x.evidence.length,2);assert.equal(x.coveredThrough,'2026-12-01T03:00:00.000Z');
});
test('despesa residual de marketplace e fretes espelhados, sem dobrar encargos',()=>{
 const x=result([credit,reverse,expense,freight1,freight2]);assert.equal(x.state,'confirmed');assert.equal(x.netCents,-1599);assert.equal(x.marketplaceFeeCents,-1599);assert.equal(x.shippingCents,0);assert.equal(x.evidence.length,5);
});
test('despesa residual de frete convencional não é convertida em receita',()=>{
 const c=entry('c','SETTLEMENT',credit.occurred_at,'30','50','-20','-20','0'),r=entry('r','REFUND',reverse.occurred_at,'-50','-50','0','0','0');
 const x=result([c,r]);assert.equal(x.state,'confirmed');assert.equal(x.netCents,-2000);assert.equal(x.shippingCents,-2000);
});
test('fotografia mais recente por dia prevalece; observaçoes antigas não são somadas',()=>{
 const old={...expense,id:'old-expense',signed_amount:'-99',original_payload:{...expense.original_payload,REAL_AMOUNT:'-99',FEE_AMOUNT:'-99',MKP_FEE_AMOUNT:'-99'}};
 const entries=[credit,reverse,expense,old];const snapshots=refundSnapshots([run([credit,reverse,old],{id:'901',created:'2026-12-10T10:00:00Z'}),run([credit,reverse,expense])],account.name);
 const x=result(entries,{snapshots});assert.equal(x.netCents,-1599);assert.ok(!x.evidence.some(e=>e.id==='old-expense'));
});
test('duas ocorrências distintas e iguais da própria fotografia não são deduplicadas por valor',()=>{
 const e2={...expense,id:'expense-2'};const x=result([credit,reverse,expense,e2]);assert.equal(x.netCents,-3198);assert.equal(x.evidence.length,4);
});
test('duplicidade de id em uma fotografia inválida não é somada',()=>{
 const entries=[credit,reverse,expense];const snapshots=refundSnapshots([run([credit,reverse,expense,expense])],account.name);assert.equal(snapshots.length,0);assert.equal(result(entries,{snapshots}).state,'pending');
});
test('relatório parcial intradiário não comprova a data da atualização, nem fabrica saldo zero',()=>{
 const entries=[credit,reverse];const snapshots=refundSnapshots([run(entries,{end:'2026-11-20T18:00:00Z',warning:'Day-only statement cannot prove an intraday cutoff'})],account.name);
 assert.equal(result(entries,{snapshots}).reason,'periodo_sem_cobertura');
});
test('ausência de estorno ou divergência de conta, pedido, envio e moeda não é conciliada',()=>{
 assert.equal(result([credit]).state,'pending');
 assert.equal(result([credit,{...reverse,account_id:'other'}]).state,'pending');
 for(const field of ['ORDER_ID','SHIPPING_ID'])assert.equal(result([credit,{...reverse,original_payload:{...reverse.original_payload,[field]:'999'}}]).state,'pending');
 assert.equal(result([credit,{...reverse,currency:'USD'}]).state,'pending');
 assert.equal(result([credit,reverse],{payments:[{...p,account_id:'other'}]}).state,'pending');
});
test('atualização de pagamento após último dia completo aguarda nova fotografia',()=>{
 assert.equal(result([credit,reverse],{payments:[{...p,api_updated_at:'2026-12-02T10:00:00Z'}]}).reason,'periodo_sem_cobertura');
});
test('status normal, parcial ou mediação nunca é apresentado como reembolso confirmado',()=>{
 for(const status of ['approved','in_mediation','charged_back']) {
   const current={...p,status};const x=result([credit,reverse],{payments:[current]});
   assert.equal(x.netCents,null);assert.equal(x.state,status==='approved'?'pending':'mediation');
 }
 assert.equal(result([credit,reverse],{sale:{...sale,order_status:'paid'}}).state,'pending');
});
test('tentativa rejeitada sem liquidação não exige estorno; ausência de payment vinculado bloqueia',()=>{
 const rejected={...p,payment_id:'124',status:'rejected',transaction_amount_refunded:'0',net_received_amount:'0',approved_at:null,effective_release_at:null};
 const current={...sale,order_payments:[...sale.order_payments,{id:124,status:'rejected',transaction_amount_refunded:0}]};
 assert.equal(result([credit,reverse],{sale:current,payments:[p,rejected]}).state,'confirmed');
 assert.equal(result([credit,reverse],{sale:current,payments:[p]}).state,'pending');
});
test('pagamento sem venda permanece separado; não cria pedido/venda',()=>{
 const x=result([credit,reverse],{sale:null,payments:[{...p,sale_id:null}]});assert.equal(x.linked,false);assert.equal(x.saleId,null);assert.equal(x.netCents,0);
});
test('SETTLEMENT de rendimento sem identidade de venda nunca vira reembolso',()=>{
 const yieldRow=entry('yield','SETTLEMENT',credit.occurred_at,'10','10','0','0','0','0',{SOURCE_ID:'999',ORDER_ID:'',SHIPPING_ID:''});
 assert.equal(result([credit,reverse,yieldRow]).netCents,0);
 assert.equal(result([yieldRow,reverse]).state,'pending');
});
test('data e casas decimais precisas; não infere centavos',()=>{
 assert.equal(cents('10.5000'),1050);assert.equal(cents('-12.99'),-1299);assert.equal(cents('0.005'),null);
 assert.throws(()=>refundWindow({from:'2026-09-30'},new Date('2026-12-20T03:01Z')));
 assert.throws(()=>refundWindow({from:'2026-11-31'},new Date('2026-12-20T03:01Z')));
 assert.equal(refundWindow({from:'2026-11-01',to:'2026-11-30'},new Date('2026-12-20T03:01Z')).end,'2026-12-01T03:00:00.000Z');
});
test('a consulta é exclusivamente de leitura, isolada por conta e reproduz lançamentos oficiais',async()=>{
 const operations=[];
 const db={from(table){
   const calls={table,filters:[],selection:''};operations.push(calls);
   const query={select(s){calls.selection=s;return query},eq(...v){calls.filters.push(['eq',...v]);return query},in(...v){calls.filters.push(['in',...v]);return query},gte(...v){calls.filters.push(['gte',...v]);return query},lt(...v){calls.filters.push(['lt',...v]);return query},is(...v){calls.filters.push(['is',...v]);return query},or(...v){calls.filters.push(['or',...v]);return query},contains(...v){calls.filters.push(['contains',...v]);return query},order(){return query},range(start){
    let data=[];
    if(!start){
     if(table==='config_marketplace_accounts')data=[account];
     if(table==='marketplace_payment_finance'&&calls.selection.includes('!inner'))data=[{...p,sale}];
     else if(table==='marketplace_payment_finance'&&!calls.filters.some(f=>f[0]==='is'))data=[p];
     if(table==='financial_import_runs')data=[run([credit,reverse,expense])];
     if(table==='financial_statement_entries')data=[credit,reverse,expense].map(e=>({...e,...Object.fromEntries(Object.entries(e.original_payload).map(([k,v])=>['f_'+k.toLowerCase(),v]))}));
    }
    return Promise.resolve({data,error:null});
   }};
   return query;
 }};
 const response=await loadMercadoLivreRefunds(db,{from:'2026-11-01',to:'2026-11-30'},new Date('2026-12-20T03:01Z'));
 assert.equal(response.rows.length,1);assert.equal(response.rows[0].netCents,-1599);
 assert.ok(operations.filter(o=>o.table==='financial_statement_entries').every(o=>o.filters.some(f=>f[0]==='eq'&&f[1]==='account_id'&&f[2]===account.id)));
 assert.equal(operations.filter(o=>o.table==='financial_statement_entries').length,2);
});
test('observação economicamente igual com datas divergentes em fotografias distintas fica pendente',()=>{
 const e2={...expense,id:'expense-later',occurred_at:'2026-12-02T03:00:00Z'};
 const entries=[credit,reverse,expense,e2];
 const snapshots=refundSnapshots([run([credit,reverse,expense]),run([e2],{id:'910',start:'2026-12-01T03:00:00Z',end:'2026-12-03T03:00:00Z'})],account.name);
 assert.equal(result(entries,{snapshots}).reason,'identidade_duplicada');
});
