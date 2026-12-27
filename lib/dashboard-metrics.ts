import { financialCents, observedShopeeSaleFinance, saleNetTotal } from "./mercado-livre-sale-finance";
import { deferredShipping, extractSaleShipping, saleLabelPrintedAt, saleShippingAction } from "./sales-fulfillment";
import { dashboardDispatchSchedule } from "./dashboard-dispatch";
import type { DashboardFinance } from "./dashboard-finance";

export type DashboardSale = {
  id: string; marketplace: string; order_id: string; status_original: string | null;
  valor_produtos: number | string | null; data_venda: string | null; created_at: string;
  shipment_id?: string | null; raw_data: Record<string, unknown> | null;
  finance?: DashboardFinance;
};
export type DashboardAccount = { id: string; marketplace: string; nickname?: string | null; name?: string | null };
export type Totals = { count: number; gross: number | null };
export type MonthPoint = Totals & { month: string; year: number; comparable: Totals };
export type StorePoint = Totals & { name: string; color: string; ink: string };
const STORES = [
  { name: "ML MEI", key: "MLMEI", color: "#F9E779", ink: "#514000" },
  { name: "ML ED", key: "MLED", color: "#F3CF12", ink: "#473800" },
  { name: "ML GI", key: "MLGI", color: "#C9A000", ink: "#3E3000" },
  { name: "SP ED", key: "SPED", color: "#FF793E", ink: "#482318" },
  { name: "SP GI", key: "SPGI", color: "#DA4532", ink: "#FFFFFF" }
] as const;
const MONTHS = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];
const key = (v: unknown) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

export function isDashboardSale(sale: DashboardSale) {
  const status=String(sale.status_original||"").toLowerCase();
  const raw=sale.raw_data as Record<string,any>|null;
  const order=raw?.payload?.order;
  if(!["mercado_livre","shopee"].includes(sale.marketplace)||/(payment_required|payment_in_process|unpaid|nao_paga|aguardando.*pagamento|cancel|refund|reembols|not_delivered|to_return)/i.test(status))return false;
  if(sale.marketplace==="mercado_livre"){
    if(/cancel|refund|payment_required|payment_in_process|unpaid/i.test(String(order?.status||"")))return false;
    // A paid order may be in logistics buffering (shipment status pending).
    return status!=="pending"||order?.status==="paid";
  }
  return status!=="pending"&&!/cancel|refund|unpaid|to_return/i.test(String(order?.order_status||""));
}
function parts(now: Date) {
  const p = new Intl.DateTimeFormat("en-US", {timeZone:"America/Sao_Paulo",year:"numeric",month:"numeric",day:"numeric"}).formatToParts(now);
  const value = (part: string) => Number(p.find(item => item.type === part)?.value);
  return {year:value("year"),month:value("month")-1,day:value("day")};
}
const brt = (year: number, month: number, day: number) => new Date(Date.UTC(year,month,day,3));
export function dashboardPeriods(now: Date) {
  const p = parts(now);
  const periods = [-2,-1,0].map(offset => {
    const start = brt(p.year,p.month+offset,1), end = brt(p.year,p.month+offset+1,1);
    const cutoff = new Date(Math.min(+end,+brt(p.year,p.month+offset,p.day+1)));
    const local = new Date(+start-3*60*60*1000);
    return { start, end, cutoff, month: MONTHS[local.getUTCMonth()], year: local.getUTCFullYear() };
  });
  return { periods, today: {start:brt(p.year,p.month,p.day), end:brt(p.year,p.month,p.day+1)}, day:p.day };
}
function grossCents(sale: DashboardSale) {
  if(sale.finance)return financialCents(sale.finance.gross);
  // Shopee's legacy buyer total and technical zero are not a proven product amount.
  return financialCents(sale.marketplace === "shopee" ? observedShopeeSaleFinance(sale)?.products : sale.valor_produtos);
}
function totals(sales: DashboardSale[]): Totals {
  let cents=0; let incomplete=false;
  for(const sale of sales) { const gross=grossCents(sale); if(gross===null) incomplete=true; else cents+=gross; }
  return {count:sales.length,gross:incomplete?null:cents/100};
}
function dateOf(sale: DashboardSale) { return Date.parse(sale.data_venda || sale.created_at); }
function within(sale: DashboardSale, start: Date, end: Date) { const d=dateOf(sale); return d>=+start && d<+end; }
export function comparePeriod(current: number | null, previous: number | null) {
  if(current===null||previous===null) return null;
  if(previous===0) return current===0?0:null; // No meaningful percentage for a zero baseline.
  return Math.round((current-previous)*100/previous);
}
function storeKey(sale: DashboardSale, accounts: DashboardAccount[]) {
  const raw=sale.raw_data || {}, matched=accounts.find(a=>a.marketplace===sale.marketplace && a.id===String(raw.marketplace_account_id??""));
  const prefix=sale.marketplace==="mercado_livre"?"ML":"SP";
  // Do not infer a store from another account with a similar nickname.
  const candidates=matched?[matched.nickname,matched.name,raw.marketplace_nickname]:[raw.marketplace_nickname];
  return candidates.map(key).find(k=>k.startsWith(prefix)&&STORES.some(s=>s.key===k)) ?? "UNKNOWN";
}
export function pendingLabelCount(rows: DashboardSale[], now: Date) {
  const pending=new Set<string>(), printed=new Set<string>();
  for (const sale of rows.filter(isDashboardSale)) {
    const raw=sale.raw_data || {}, account=String(raw.marketplace_account_id || "");
    const shipment= sale.marketplace==="mercado_livre" && account && sale.shipment_id
      ? `${sale.marketplace}:${account}:shipment:${sale.shipment_id}` : `${sale.marketplace}:${account}:order:${sale.order_id}`;
    const shipping=extractSaleShipping(raw);
    const hasLabel=Boolean(raw.marketplace_label_printed_at) || Boolean(saleLabelPrintedAt(sale)) ||
      (sale.marketplace==="mercado_livre" && String(shipping.substatus||"").toLowerCase()==="printed");
    if(hasLabel) printed.add(shipment);
    if(!hasLabel && !deferredShipping(sale,+now) && saleShippingAction(sale)) pending.add(shipment);
  }
  return [...pending].filter(id=>!printed.has(id)).length;
}
export function dashboardMetrics(rows: DashboardSale[], accounts: DashboardAccount[], pending: DashboardSale[], now: Date) {
  const sales=rows.filter(isDashboardSale), calendar=dashboardPeriods(now);
  const history: MonthPoint[]=calendar.periods.map(p=>({month:p.month,year:p.year,...totals(sales.filter(s=>within(s,p.start,p.end))),comparable:totals(sales.filter(s=>within(s,p.start,p.cutoff)))}));
  const current=history[2], prev=history[1];
  const day=sales.filter(s=>within(s,calendar.today.start,calendar.today.end));
  const monthSales=sales.filter(s=>within(s,calendar.periods[2].start,calendar.periods[2].cutoff));
  // The current month's bar and comparison line describe precisely the same elapsed period.
  const currentTotals=totals(monthSales);
  history[2]={...current,...currentTotals,comparable:currentTotals};
  const storeBuckets=new Map<string,DashboardSale[]>();
  for(const sale of monthSales){const id=storeKey(sale,accounts); const b=storeBuckets.get(id); if(b)b.push(sale);else storeBuckets.set(id,[sale]);}
  const stores: StorePoint[]=STORES.map(s=>({name:s.name,color:s.color,ink:s.ink,...totals(storeBuckets.get(s.key)??[])}));
  const unknown=storeBuckets.get("UNKNOWN");
  if(unknown?.length) stores.push({name:"Não identificada",color:"#98A2B3",ink:"#17202A",...totals(unknown)});
  // Count commercial orders, not packages. Both value and quantity use
  // exactly the same scheduled rows and separate, already-released extras.
  const schedule=dashboardDispatchSchedule(pending.filter(isDashboardSale),now);
  const split=(sales:DashboardSale[])=>({total:totals(sales),ml:totals(sales.filter(s=>s.marketplace==="mercado_livre")),sp:totals(sales.filter(s=>s.marketplace==="shopee"))});
  const buckets=schedule.buckets.map(b=>({key:b.key,label:b.label,...split(b.scheduled),released:split(b.released)}));
  const dispatch={first:buckets[0]??null,second:buckets[1]??null,nextTransitionAt:schedule.nextTransitionAt};
  let netCents=0, netMissing=0, netForecasts=0;
  for(const sale of monthSales){
    const net=financialCents(sale.finance?sale.finance.net:saleNetTotal([sale]));
    if(net===null)netMissing++;else {netCents+=net;if(sale.finance?.forecast)netForecasts++;}
  }
  return { day:totals(day), todayMl:totals(day.filter(s=>s.marketplace==="mercado_livre")), todaySp:totals(day.filter(s=>s.marketplace==="shopee")), dispatch, pendingLabelCount:pendingLabelCount(pending,now), month:currentTotals, previous:prev, countTrend:comparePeriod(currentTotals.count,prev.comparable.count), grossTrend:comparePeriod(currentTotals.gross,prev.comparable.gross), net:netMissing?null:netCents/100, netObserved:netMissing===monthSales.length&&monthSales.length?null:netCents/100, netMissing, netForecasts, grossOrderFallbacks:monthSales.filter(s=>s.finance?.grossBasis==="order").length, history, stores, comparisonDay:calendar.day };
}
export function dashboardStock(rows: {stock: number | null; status?: string}[], pendingStatuses: readonly string[]) {
  let active=0, units=0, zeroStock=0, eligible=0;
  for (const row of rows) { if(row.stock===0)zeroStock++; if(typeof row.stock==="number"&&row.stock>0){active++;units+=row.stock;} if(pendingStatuses.includes(row.status||""))eligible++; }
  return {active,units,zeroStock,eligible};
}
