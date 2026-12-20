import type { dashboardMetrics, dashboardStock, MonthPoint, StorePoint } from "@/lib/dashboard-metrics";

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
      {history.map((p,i)=>{const value=p[kind];return <g key={p.year+"-"+p.month}><title>{p.month}/{p.year} — {format(value)}; até dia {day}: {format(p.comparable[kind])}</title>
        {value!==null&&value>0&&<rect x={x(i)-24} y={y(value)} width="48" height={141-y(value)} rx={Math.min(12,(141-y(value))/2)} fill={i===2?"#165dff":"#B4CDFC"}/>}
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
      <circle cx="120" cy="103" r="76" fill="none" stroke="#EDF1F6" strokeWidth="35"/>
      {complete&&total!==null&&total>0&&stores.map(s=>{const val=s[kind]??0,portion=val/total*100,start=offset;offset+=portion;if(portion<=0)return null;const gap=Math.min(.75,portion/3);const angle=(start+portion/2)*Math.PI/50-Math.PI/2;
        return <g key={s.name}><title>{s.name}: {kind==="gross"?money(val):qty(val)}</title><circle cx="120" cy="103" r="76" fill="none" stroke={s.color} strokeWidth="35" pathLength="100" strokeDasharray={`${portion-gap} ${100-portion+gap}`} strokeDashoffset={-start-gap/2} transform="rotate(-90 120 103)"/>{portion>=8&&<text x={120+76*Math.cos(angle)} y={103+76*Math.sin(angle)} textAnchor="middle" dominantBaseline="central" fontSize="11" fontWeight="800" fill={s.ink}>{format(val).replace(" mil","")}</text>}</g>;})}
      <text x="120" y="102" textAnchor="middle" className="dashboard-donut-total">{total===null?"—":format(total)}</text>
      <text x="120" y="119" textAnchor="middle" className="dashboard-chart-month">{kind==="count"?"vendas":"valor bruto"}</text>
    </svg>
    {!complete&&<div className="dashboard-muted">Aguardando conciliação</div>}
  </figure>;
}
export function DashboardPerformance({sales}:{sales:Sales}){
  const previous=sales.previous.month.toLowerCase();
  return <section className="card dashboard-performance" aria-label="Resumo de vendas">
    <div className="dashboard-columns">
      <div className="dashboard-column">
        <h2>Quantidades</h2>
        <div className="dashboard-kpi-day"><div className="dashboard-muted">Vendas do dia</div><div className="dashboard-number">{qty(sales.day.count)}</div>
          <div className="dashboard-pending">A enviar <strong className={sales.pendingLabelCount>0?"dashboard-pending-active":""}>{qty(sales.pendingLabelCount)}</strong></div>
          <div className="dashboard-breakdown">Mercado Livre <b>{qty(sales.todayMl.count)}</b><span>·</span>Shopee <b>{qty(sales.todaySp.count)}</b></div></div>
        <div className="dashboard-kpi-month"><div className="dashboard-muted">Vendas do mês</div><div className="dashboard-number-row"><div className="dashboard-number">{qty(sales.month.count)}</div><Trend value={sales.countTrend} day={sales.comparisonDay}/></div><div className="dashboard-muted">Mês anterior ({previous}): <b>{qty(sales.previous.count)}</b></div></div>
        <BarChart history={sales.history} day={sales.comparisonDay} kind="count"/>
        <Donut stores={sales.stores} kind="count"/>
      </div>
      <div className="dashboard-column">
        <h2>Valores</h2>
        <div className="dashboard-kpi-day"><div className="dashboard-muted">Vendas do dia</div><div className="dashboard-number">{money(sales.day.gross)}</div>
          <div className="dashboard-breakdown">Mercado Livre <b>{money(sales.todayMl.gross)}</b><span>·</span>Shopee <b>{money(sales.todaySp.gross)}</b></div></div>
        <div className="dashboard-kpi-month"><div className="dashboard-muted">Vendas do mês</div><div className="dashboard-number-row"><div className="dashboard-number">{money(sales.month.gross)}</div><Trend value={sales.grossTrend} day={sales.comparisonDay}/></div><div className="dashboard-muted">Total líquido: <b>{sales.net===null?"Aguardando conciliação":money(sales.net)}</b></div><div className="dashboard-muted">Mês anterior ({previous}): <b>{money(sales.previous.gross)}</b></div></div>
        <BarChart history={sales.history} day={sales.comparisonDay} kind="gross"/>
        <Donut stores={sales.stores} kind="gross"/>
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
