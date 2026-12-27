import { extractSaleShipping, salePostedAt } from "./sales-fulfillment";

type DispatchSale = {
  marketplace:string; status_original:string|null; data_venda:string|null; created_at:string;
  raw_data:Record<string,unknown>|null;
};
const timeZone = "America/Sao_Paulo";
const local = new Intl.DateTimeFormat("en-CA",{timeZone,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",hourCycle:"h23"});
const DAY = 86_400_000;
const keyOf=(d:Date)=>d.toISOString().slice(0,10);
function civil(now:Date) {
  const p=local.formatToParts(now);
  const get=(name:string)=>p.find(x=>x.type===name)?.value;
  return {date:new Date(Date.UTC(Number(get("year")),Number(get("month"))-1,Number(get("day")))),hour:Number(get("hour"))};
}
// Gregorian Easter (Meeus/Jones/Butcher), represented as a civil date.
function easter(year:number) {
  const a=year%19,b=Math.floor(year/100),c=year%100,d=Math.floor(b/4),e=b%4;
  const f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30;
  const i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451);
  const month=Math.floor((h+l-7*m+114)/31),day=(h+l-7*m+114)%31+1;
  return new Date(Date.UTC(year,month-1,day));
}
const fixed = new Set(["01-01","04-21","05-01","07-09","09-07","10-12","11-02","11-15","11-20","12-08","12-25"]);
export function isDispatchBusinessDay(date:Date,extraHolidays:ReadonlySet<string>=new Set()) {
  if(date.getUTCDay()===0||date.getUTCDay()===6||fixed.has(keyOf(date).slice(5))||extraHolidays.has(keyOf(date))) return false;
  // Guarulhos: Good Friday and Corpus Christi; do not treat optional closures as holidays.
  const delta=(+date-+easter(date.getUTCFullYear()))/DAY;
  return delta!==-2&&delta!==60;
}
function businessOnOrAfter(date:Date,extra:ReadonlySet<string>) {
  let d=new Date(date);
  while(!isDispatchBusinessDay(d,extra)) d=new Date(+d+DAY);
  return d;
}
export function dashboardDispatchCalendar(now:Date,extra:ReadonlySet<string>=new Set()) {
  const p=civil(now);
  const target=businessOnOrAfter(new Date(+p.date+(p.hour>=16?DAY:0)),extra);
  const key=keyOf(target);
  const label=new Intl.DateTimeFormat("pt-BR",{timeZone:"UTC",weekday:"long",day:"2-digit",month:"2-digit"}).format(target);
  return {key,label,nextTransitionAt:new Date(key+"T16:00:00-03:00").toISOString()};
}
function dateKey(value:unknown) {
  // Marketplace buffering is a civil release date, not a UTC instant.
  const raw=String(value??"").match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  if(!raw)return null;
  const parsed=new Date(raw+"T00:00:00Z");
  return Number.isFinite(+parsed)&&keyOf(parsed)===raw?raw:null;
}
// A due date and permission to ship early are deliberately distinct.
type DispatchAssignment={key:string;released:boolean;availableKey:string|null};
const labelOf=(key:string)=>new Intl.DateTimeFormat("pt-BR",{timeZone:"UTC",weekday:"long",day:"2-digit",month:"2-digit"}).format(new Date(key+"T00:00:00Z"));
function dueDate(value:unknown) {
  // Shopee ship_by_date is Unix seconds; also accept milliseconds and ISO dates.
  if(typeof value==="number"||(typeof value==="string"&&/^\d+$/.test(value))){
    const n=Number(value);
    if(!Number.isFinite(n)||n<=0)return null;
    const stamp=new Date(n<10_000_000_000?n*1000:n);
    return Number.isFinite(+stamp)?keyOf(civil(stamp).date):null;
  }
  if(typeof value==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(value))return dateKey(value);
  if(typeof value!=="string"||!dateKey(value))return null;
  const stamp=new Date(value);
  return Number.isFinite(+stamp)?keyOf(civil(stamp).date):null;
}
const latestKey=(...values:(string|null)[])=>values.filter((v):v is string=>v!==null).sort().at(-1)??null;

export function dispatchAssignment(sale:DispatchSale,calendar:ReturnType<typeof dashboardDispatchCalendar>,now:Date):DispatchAssignment|null {
  const raw=(sale.raw_data||{}) as Record<string,any>;
  const payload=raw.payload||raw;
  const shipping=extractSaleShipping(raw);
  const status=String(sale.status_original||"").toLowerCase();
  if(!Number.isFinite(Date.parse(sale.data_venda||sale.created_at))||Date.parse(sale.data_venda||sale.created_at)>+now) return null;
  if(/cancel|refund|reembols|to_return|not_delivered|unpaid|payment_required|payment_in_process/.test(status) || ["shipped","delivered","to_confirm_receive","completed","dropped_off","picked_up","in_hub","in_packing_list","returned"].includes(status))return null;
  // Printing/arranging does not remove an order. Use documented posting signals.
  if(salePostedAt(sale))return null;
  if(sale.marketplace==="mercado_livre") {
    if(String(payload.order?.status||"").toLowerCase()!=="paid")return null;
    const shipStatus=String(shipping.status||status).toLowerCase(),sub=String(shipping.substatus||"").toLowerCase();
    if(!["pending","ready_to_ship","handling","paid","pronta_para_envio"].includes(shipStatus)||["dropped_off","picked_up","in_hub","in_packing_list","shipped","delivered"].includes(sub))return null;
    // A buffered date is a civil release date, not a UTC instant. The SLA is a
    // dispatch deadline, not a customer delivery date. An overdue sale stays in the backlog.
    const release=dateKey(shipping.lead_time?.buffering?.date);
    const deadline=dueDate(payload.shipmentSla?.expected_date);
    const buffered=shipStatus==="pending"||sub==="buffered";
    const availableKey=latestKey(release,buffered?deadline:null);
    const official=latestKey(release,deadline);
    const key=operationalKey(official,calendar);
    const released=shipStatus==="ready_to_ship"&&!buffered&&(!release||release<=keyOf(civil(now).date));
    return {key,released,availableKey};
  }
  if(sale.marketplace!=="shopee")return null;
  const order=payload.order||{},actual=String(order.order_status||status).toUpperCase();
  if(!["READY_TO_SHIP","PROCESSED","TO_SHIP","CONFIRMED"].includes(actual)||!["ready_to_ship","processed","to_ship","confirmed"].includes(status))return null;
  const packages=Array.isArray(order.package_list)?order.package_list:[];
  if(packages.some((p:Record<string,unknown>)=>["LOGISTICS_PICKUP_DONE","PICKED_UP","SHIPPED","DELIVERED","TO_CONFIRM_RECEIVE"].includes(String(p.logistics_status||"").toUpperCase())))return null;
  // ship_by_date is the official deadline; these unposted orders are already
  // available for preparation and may be dispatched earlier.
  return {key:operationalKey(dueDate(order.ship_by_date),calendar),released:true,availableKey:null};
}
function operationalKey(official:string|null,calendar:ReturnType<typeof dashboardDispatchCalendar>){
  if(!official||official<=calendar.key)return calendar.key;
  return keyOf(businessOnOrAfter(new Date(official+"T00:00:00Z"),new Set()));
}
// Keep the historical helper for callers that need "available by this date",
// rather than the new dashboard's official-date buckets.
export function dispatchEligible(sale:DispatchSale,calendar:ReturnType<typeof dashboardDispatchCalendar>,now:Date){
  const assignment=dispatchAssignment(sale,calendar,now);
  return !!assignment&&(!assignment.availableKey||assignment.availableKey<=calendar.key);
}

export function dashboardDispatchSchedule<T extends DispatchSale & {id:string}>(sales:T[],now:Date){
  const calendar=dashboardDispatchCalendar(now);
  const today=civil(now).date;
  // Today's pending dispatch plus the next seven calendar days (BRT).
  const horizon=keyOf(new Date(+today+7*DAY));
  const entries=[...new Map(sales.map(s=>[s.id,s])).values()].flatMap(sale=>{
    const assignment=dispatchAssignment(sale,calendar,now);
    return assignment?[{sale,...assignment}]:[];
  });
  const keys=[...new Set(entries.filter(entry=>entry.key<=horizon).map(entry=>entry.key))].sort().slice(0,2);
  const buckets=keys.map(key=>({
    key,label:labelOf(key),
    scheduled:entries.filter(entry=>entry.key===key).map(entry=>entry.sale),
    // Already released sales with a later scheduled date are an extra, not
    // another sale in this day's base. A released order is still in its own date bucket.
    released:entries.filter(entry=>entry.key>key&&entry.released).map(entry=>entry.sale)
  }));
  // The seven-day window also advances at local midnight, including weekends.
  const midnight=new Date(keyOf(new Date(+today+DAY))+"T00:00:00-03:00").toISOString();
  const nextTransitionAt=[calendar.nextTransitionAt,midnight].sort()[0];
  return {buckets,nextTransitionAt};
}
