export type Category={id:string;name:string;description:string};
export type Expense={id:string;category_id:string;description:string;amount_cents:number;installments:number;divide_total:boolean;first_due:string;updated_at:string};
export type ExpenseEntry={expense_id:string;installment:number;due_date:string;amount_cents:number};
export type Movement={id:string;account_id:string;account_name:string;source:string;occurred_at:string;signed_amount:number|null;movement_type:string;reference:string;sale_code:string|null;group_kind:string;collected_at:string};
export const localDay=(now=new Date())=>new Date(now.getTime()-3*3600000).toISOString().slice(0,10);
export function shiftMonth(month:string,n:number){const [y,m]=month.split('-').map(Number);return new Date(Date.UTC(y,m-1+n,1)).toISOString().slice(0,7);}
export const nextDue=(now=new Date())=>shiftMonth(localDay(now).slice(0,7),1)+'-01';
export function installmentPlan(amount:number,count:number,divide:boolean,first:string){
 if(!Number.isSafeInteger(amount)||amount<1||!Number.isInteger(count)||count<1||count>12||(divide&&amount<count)||!/^\d{4}-\d{2}-\d{2}$/.test(first)||!Number.isFinite(Date.parse(first))||new Date(first).toISOString().slice(0,10)!==first)throw new Error('Verifique valor, parcelas e vencimento.');
 return Array.from({length:count},(_,i)=>{const month=shiftMonth(first.slice(0,7),i),last=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5)),0)).getUTCDate();return {installment:i+1,due_date:month+'-'+String(Math.min(last,Number(first.slice(8)))).padStart(2,'0'),amount_cents:divide?Math.floor(amount/count)+(i<amount%count?1:0):amount};});
}
export const periods=['1','3','7','15','month','30'] as const;
export function financialWindow(period:string,now=new Date()){
 if(!periods.includes(period as typeof periods[number]))throw new Error('Período inválido.');
 const today=localDay(now),start=period==='month'?today.slice(0,7)+'-01':new Date(Date.parse(today+'T00:00:00Z')-(Number(period)-1)*86400000).toISOString().slice(0,10);
 return {start:start+'T03:00:00.000Z',end:now.toISOString()};
}
export function monthWindow(month:string,now=new Date()){
 if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))throw new Error('Mês inválido.');
 return {start:month+'-01T03:00:00.000Z',end:shiftMonth(month,1)+'-01T03:00:00.000Z'};
}
export const currency=(cents:number)=> (cents/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
export const moneyCents=(value:number|null)=>value==null?null:Math.round(Number(value)*100);
export type RefreshWork={account:string;source:string;status:string|null;failureKind:string|null;warning:string|null};
export type RefreshStatus={id:string;status:string;result:string|null;accounts:string[];processedAt:string|null;nextAttemptAt?:string|null;checkedAt?:string;work:RefreshWork[]};
export const refreshActive=(s:RefreshStatus|null)=>!!s&&(['queued','retry','processing'].includes(s.status)||s.status==='processed'&&!s.result&&s.work.some(w=>w.status!=='complete'));
export const refreshSucceeded=(s:RefreshStatus|null)=>!!s&&s.status==='processed'&&s.work.length>0&&s.work.every(w=>w.status==='complete');
export const financialReadsBlocked=(s:RefreshStatus|null,requested:boolean,statusUnavailable=false)=>statusUnavailable||refreshActive(s)||(requested&&!!s&&!refreshSucceeded(s));
export function accountRefreshStatus(s:RefreshStatus|null,account:string){
 const name=account==='ML MEI'?'ML-MEI':account;
 if(!s?.accounts.includes(name))return '—';
 const work=s.work.filter(w=>w.account===name);
 if(work.length&&work.every(w=>w.status==='complete'))return work.some(w=>w.warning)?'Atualizado com ressalvas':'Atualizado';
 if(work.some(w=>w.failureKind==='definitive')||s.status==='error')return 'Falha';
 if(s.status==='retry')return work.some(w=>w.status==='waiting'&&w.failureKind==='waiting')?'Aguardando relatório':'Aguardando retentativa';
 return refreshActive(s)?'Em processamento':'Incompleto';
}
export function statementWindow(month:string,offset=0,now=new Date()){
 if(!Number.isSafeInteger(offset)||offset<0||offset>40||offset%10!==0)throw new Error('Intervalo inválido.');
 const bounds=monthWindow(month),minimum=Date.parse(bounds.start),maximum=Math.min(Date.parse(bounds.end),Date.parse(localDay(now)+'T03:00:00.000Z')+86400000);
 const end=maximum-offset*86400000,start=Math.max(minimum,end-10*86400000);
 return {start:new Date(start).toISOString(),end:new Date(Math.max(start,end)).toISOString(),hasMore:start>minimum&&end>start};
}
const movementLabels:Record<string,string>={
 SETTLEMENT:'Pagamento aprovado',SETTLEMENT_SHIPPING:'Crédito de envio',REFUND:'Reembolso',DISPUTE:'Contestação / reclamação',DISPUTE_SHIPPING:'Contestação de envio',CASHBACK:'Cashback',PAYOUT:'Transferência / saque',PAYOUTS:'Transferência / saque',
 ESCROW_VERIFIED_ADD:'Recebimento de venda',ESCROW_VERIFIED_MINUS:'Débito de venda',ADJUSTMENT_FOR_RR_AFTER_ESCROW_VERIFIED:'Ajuste por reembolso / devolução',WITHDRAWAL_CREATED:'Saque solicitado',WITHDRAWAL_COMPLETED:'Saque concluído'
};
export function movementDescription(m:Pick<Movement,'movement_type'|'group_kind'>){return m.group_kind==='yield'?'Rendimento financeiro':m.group_kind==='flex'?'Boleto FLEX':movementLabels[m.movement_type]??m.movement_type;}
