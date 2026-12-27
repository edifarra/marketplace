import type { dashboardMetrics, dashboardStock, MonthPoint, StorePoint } from "@/lib/dashboard-metrics";

import { DashboardDispatchRefresh } from "./dashboard-dispatch-refresh";
type Sales = ReturnType<typeof dashboardMetrics>;
const qty=(v:number|null)=>v===null?"—":v.toLocaleString("pt-BR");
const money=(v:number|null)=>v===null?"—":v.toLocaleString("pt-BR",{style:"currency",currency:"BRL"});
const shortMoney=(v:number)=>v>=1000?(Math.trunc(v/100)/10).toLocaleString("pt-BR",{minimumFractionDigits:1,maximumFractionDigits:1})+" mil":v.toLocaleString("pt-BR",{maximumFractionDigits:0});
function Trend({value,day}:{value:number|null;day:number}){
  return <span className={`dashboard-trend ${value===null?"neutral":value>0?"up":value<0?"down":"neutral"}`} title={`Comparação até o dia ${day} do mês anterior`}>{value===null?"—":`${value>0?"↑":value<0?"↓":"→"} ${Math.abs(value)}%`}</span>;
}
function BarChart({history,day,kind}:{history:MonthPoint[];day:number;kind:"count"|"gross"}){
  const max=Math.max(1,...history.flatMap(p=>[p[kind]??0,p.comparable[kind]??0]));
  const x=(i:number)=>59+i*101,y=(v:number)=>141-v/max*105;
  const format=(v:number|null)=>v===null?"—":kind==="count"?qty(v):shortMoney(v);
  return <figure className="dashboard-chart">
    <figcaption><strong>{kind==="count"?"Evolução em quantidade":"Evolução em valor (R$)"}</strong><span className="dashboard-line-key">Até dia {day}</span></figcaption>
    <svg viewBox="0 0 320 177" role="img" aria-label={`${kind==="count"?"Quantidade":"Valor"} por mês e comparação até o dia ${day}`}>
      {history.map((p,i)=>{const value=p[kind];return <g key={p.year+"-"+p.month}><title>{`${p.month}/${p.year} — ${format(value)}; até dia ${day}: ${format(p.comparable[kind])}`}</title>
        {value!==null&&value>0&&<rect x={x(i)-24} y={y(value)} width="48" height={141-y(value)} rx={Math.min(9,(141-y(value))/2)} fill={i===2?"#165dff":"#B4CDFC"}/>}
        <text x={x(i)} y={value===null?130:y(value)-8} className="dashboard-bar-value" textAnchor="middle">{format(value)}</text>
        <text x={x(i)} y="164" className="dashboard-chart-month" textAnchor="middle">{p.month}</text></g>})}
      {history.slice(1).map((p,i)=>{const v=p.comparable[kind],prev=history[i].comparable[kind];return v!==null&&prev!==null?<line key={i} x1={x(i)} y1={y(prev)} x2={x(i+1)} y2={y(v)} stroke="#E58A27" strokeWidth="2.5" strokeLinecap="round"/>:null;})}
      {history.map((p,i)=>{const v=p.comparable[kind];return v!==null?<g key={i}><circle cx={x(i)} cy={y(v)} r="4" stroke="white" strokeWidth="1.5" fill="#E58A27"/>{p[kind]!==v&&<text x={x(i)+8} y={Math.min(137,y(v)+15)} className="dashboard-comparable">{format(v)}</text>}</g>:null;})}
    </svg>
  </figure>;
}
function Donut({stores,kind}:{stores:StorePoint[];kind:"count"|"gross"}){
  const complete=stores.every(s=>s[kind]!==null);
  const total=complete?stores.reduce((n,s)=>n+(s[kind]??0),0):null;
  let offset=0;
  const format=(v:number)=>kind==="count"?qty(v):shortMoney(v);
  return <figure className="dashboard-donut">
    <figcaption>{kind==="count"?"Quantidade por loja":"Valor bruto por loja (R$)"}</figcaption>
    <svg viewBox="0 0 240 214" className="dashboard-donut-svg" role="img" aria-label={kind==="count"?"Quantidade mensal por loja":"Valor bruto mensal por loja"}>
      <circle cx="120" cy="103" r="76" fill="none" stroke="#EDF1F6" strokeWidth="31"/>
      {complete&&total!==null&&total>0&&stores.map(s=>{const val=s[kind]??0,portion=val/total*100,start=offset;offset+=portion;if(portion<=0)return null;const gap=Math.min(.75,portion/3);const angle=(start+portion/2)*Math.PI/50-Math.PI/2;
        return <g key={s.name}><title>{`${s.name}: ${kind==="gross"?money(val):qty(val)}`}</title><circle cx="120" cy="103" r="76" fill="none" stroke={s.color} strokeWidth="31" pathLength="100" strokeDasharray={`${portion-gap} ${100-portion+gap}`} strokeDashoffset={-start-gap/2} transform="rotate(-90 120 103)"/>{portion>=8&&<text x={120+76*Math.cos(angle)} y={103+76*Math.sin(angle)} textAnchor="middle" dominantBaseline="central" fontSize="13" fontWeight="800" fill={s.ink}>{format(val).replace(" mil","")}</text>}</g>;})}
      <text x="120" y="102" textAnchor="middle" className="dashboard-donut-total">{total===null?"—":format(total)}</text>
      <text x="120" y="119" textAnchor="middle" className="dashboard-chart-month">{kind==="count"?"vendas":"valor bruto"}</text>
    </svg>
    {!complete&&<div className="dashboard-muted">Valor bruto incompleto</div>}
  </figure>;
}
type DispatchBucket=NonNullable<Sales["dispatch"]["first"]>;
type KpiKind="count"|"gross";
function MarketplaceBreakdown({bucket,kind}:{bucket:DispatchBucket;kind:KpiKind}) {
  const format=kind==="count"?qty:money;
  const platform=(name:string,img:string,base:DispatchBucket["ml"],extra:DispatchBucket["released"]["ml"])=><span className="dashboard-marketplace">
    <img src={img} width="16" height="16" alt="" aria-hidden="true"/>{name} <b>{format(base[kind])}</b>
    {extra.count>0&&<em className="dashboard-dispatch-released" title="Vendas de data posterior já liberadas para antecipação">(+{format(extra[kind])} liberado{extra.count>1?"s":""})</em>}
  </span>;
  return <div className="dashboard-breakdown">
    {platform("Mercado Livre","/marketplaces/mercado-livre-mini.png",bucket.ml,bucket.released.ml)}
    <span aria-hidden="true">·</span>
    {platform("Shopee","/marketplaces/shopee-mini.webp",bucket.sp,bucket.released.sp)}
  </div>;
}
function KpiRow({label,value,children,primary=false,extra}:{label:string;value:string;children?:React.ReactNode;primary?:boolean;extra?:string}){
  return <div className={`dashboard-kpi-line${primary?" dashboard-kpi-dispatch":""}`}>
    <div className="dashboard-kpi-main"><span className="dashboard-kpi-label">{label}</span><div className="dashboard-kpi-amount"><strong className="dashboard-kpi-value">{value}</strong>{extra&&<strong className="dashboard-dispatch-extra" title="Já liberado para antecipação">{extra}</strong>}</div></div>
    {children}
  </div>;
}
function DispatchKpiRow({bucket,kind,primary=false}:{bucket:DispatchBucket|null;kind:KpiKind;primary?:boolean}){
  const format=kind==="count"?qty:money;
  if(!bucket)return <KpiRow label="A despachar · Sem vendas" value="Não disp." primary={primary}/>;
  return <KpiRow label={`A despachar · ${bucket.label}`} value={format(bucket.total[kind])}
    extra={bucket.released.total.count>0?`+${format(bucket.released.total[kind])}`:undefined} primary={primary}>
    <MarketplaceBreakdown bucket={bucket} kind={kind}/>
  </KpiRow>;
}
export function DashboardPerformance({sales}:{sales:Sales}){
  const previous=sales.previous.month.toLowerCase();
  return <section className="card dashboard-performance dashboard-performance-v2" aria-label="Resumo de vendas">
    <DashboardDispatchRefresh nextTransitionAt={sales.dispatch.nextTransitionAt}/>
    <div className="dashboard-columns">
      <div className="dashboard-column">
        <h2>Quantidades</h2>
        <div className="dashboard-kpi-grid">
          <DispatchKpiRow bucket={sales.dispatch.first} kind="count" primary/>
          <DispatchKpiRow bucket={sales.dispatch.second} kind="count"/>
          <KpiRow label="Vendas do mês" value={qty(sales.month.count)}>
            <div className="dashboard-kpi-context"><span>Mês anterior ({previous}): <b>{qty(sales.previous.count)}</b></span><Trend value={sales.countTrend} day={sales.comparisonDay}/></div>
          </KpiRow>
        </div>
        <div className="dashboard-chart-pair"><BarChart history={sales.history} day={sales.comparisonDay} kind="count"/><Donut stores={sales.stores} kind="count"/></div>
      </div>
      <div className="dashboard-column">
        <h2>Valores</h2>
        <div className="dashboard-kpi-grid">
          <DispatchKpiRow bucket={sales.dispatch.first} kind="gross" primary/>
          <DispatchKpiRow bucket={sales.dispatch.second} kind="gross"/>
          <KpiRow label="Vendas do mês" value={money(sales.month.gross)}>
            <div className="dashboard-kpi-context"><span>Mês anterior ({previous}): <b>{money(sales.previous.gross)}</b></span><Trend value={sales.grossTrend} day={sales.comparisonDay}/></div>
            <div className="dashboard-net-line"><span>{sales.netMissing?"Líquido apurado (parcial)":"Total líquido"}</span><strong>{money(sales.netObserved)}</strong></div>
            {(sales.netMissing>0||sales.netForecasts>0)&&<div className="dashboard-net-detail">{[sales.netMissing>0?`${sales.netMissing} sem líquido comprovado`:null,sales.netForecasts>0?`${sales.netForecasts} com previsão oficial`:null].filter(Boolean).join(" · ")}</div>}
            {sales.grossOrderFallbacks>0&&<div className="dashboard-net-detail">Bruto de {sales.grossOrderFallbacks} pedidos pela base comercial do pedido</div>}
          </KpiRow>
        </div>
        <div className="dashboard-chart-pair"><BarChart history={sales.history} day={sales.comparisonDay} kind="gross"/><Donut stores={sales.stores} kind="gross"/></div>
      </div>
    </div>
    <div className="dashboard-store-legend">{sales.stores.map(store=><span key={store.name}><i style={{background:store.color}}/>{store.name}</span>)}</div>
  </section>;
}
export function DashboardStock({stock}:{stock:ReturnType<typeof dashboardStock>}){
  return <section className="card dashboard-stock" aria-label="Estoque">
    {([["Produtos ativos",stock.active],["Produtos à venda",stock.units],["Produtos zerados",stock.zeroStock]] as const).map(([label,value])=><div key={label}><div className="dashboard-muted">{label}</div><div className="dashboard-number">{qty(value)}</div></div>)}
  </section>;
}
