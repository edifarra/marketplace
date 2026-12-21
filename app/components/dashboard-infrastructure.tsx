"use client";
import { Fragment, useEffect, useState } from "react";
import { INFRA_GROUPS, type InfrastructureCheckCode, infrastructureStatus, parseInfrastructureSnapshot, infrastructureRefreshDue, infrastructureLastUpdate } from "@/lib/dashboard-infrastructure";

function ProviderIcon({name}:{name:string}){
  return <svg viewBox="0 0 24 24" width="20" height="20" role="img" aria-label={name}>
    <title>{name}</title>
    {name==="Supabase"?<><path fill="#3ECF8E" d="M13 2v11h8L10 23V12H2Z"/><path fill="#18966B" d="m10 23 3-10h8Z"/></>
    :name==="Vercel"?<path fill="#111827" d="M12 3 23 21H1Z"/>
    :name==="VPS"?<g fill="none" stroke="#64748b" strokeWidth="1.8"><rect x="3" y="3" width="18" height="8" rx="2"/><rect x="3" y="13" width="18" height="8" rx="2"/><path d="M6 7h2m-2 10h2m5-10h5m-5 10h5"/></g>
    :<g fill="none" stroke="#3448C5" strokeWidth="2.3" strokeLinecap="round"><path d="M5 17a4.5 4.5 0 0 1-.5-9 7 7 0 0 1 13-1A5 5 0 0 1 19 17"/><path d="m7 17 3-3 3 3 3-3 3 3"/></g>}
  </svg>;
}
const checkLabels:Record<InfrastructureCheckCode,string>={ok:"OK",not_configured:"não configurado",invalid_config:"configuração inválida",unauthorized:"autenticação recusada (401)",forbidden:"acesso negado (403)",rate_limited:"limite de requisições (429)",http_error:"erro HTTP",network_error:"falha de conexão",invalid_response:"resposta incompatível"};
function updateDate(value: string){
  const date=new Date(value);
  return new Intl.DateTimeFormat("pt-BR",{timeZone:"America/Sao_Paulo",day:"2-digit",month:"2-digit"}).format(date)+" às "+new Intl.DateTimeFormat("pt-BR",{timeZone:"America/Sao_Paulo",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).format(date);
}
export function DashboardInfrastructure({value}:{value:unknown}){
  const [snapshot,setSnapshot]=useState(()=>parseInfrastructureSnapshot(value));
  const [loading,setLoading]=useState(false);
  useEffect(()=>{
    const incoming=parseInfrastructureSnapshot(value);
    setSnapshot(incoming);
    if(!infrastructureRefreshDue(incoming)){setLoading(false);return;}
    let active=true;
    setLoading(true);
    fetch("/api/dashboard/infrastructure/refresh",{method:"POST",cache:"no-store",credentials:"same-origin"})
      .then(async response=>{
        if(!response.ok)return;
        const next=parseInfrastructureSnapshot((await response.json()).snapshot);
        if(active&&next)setSnapshot(next);
      }).catch(()=>{/* Existing measurements remain visible. */})
      .finally(()=>{if(active)setLoading(false);});
    return ()=>{active=false;};
  },[value]);
  const lastUpdate=infrastructureLastUpdate(snapshot);
  const updateLabel=lastUpdate?updateDate(lastUpdate):null;
  const attemptLabel=snapshot?.attemptedAt?updateDate(snapshot.attemptedAt):null;
  const total=INFRA_GROUPS.reduce((n,g)=>n+g.metrics.length,0);
  const fresh=INFRA_GROUPS.reduce((n,g)=>n+g.metrics.filter(([id])=>infrastructureStatus(snapshot,g.provider,id).percent!==null).length,0);
  const updating=loading||Boolean(snapshot?.attemptedAt&&(!snapshot.completedAt||Date.parse(snapshot.completedAt)<Date.parse(snapshot.attemptedAt))&&Date.now()-Date.parse(snapshot.attemptedAt)<60_000);
  return <div className="dashboard-infra" aria-label="Consumo de infraestrutura" tabIndex={0}>
    {INFRA_GROUPS.map((group,index)=><Fragment key={group.provider}>{index>0&&<span className="dashboard-infra-separator" aria-hidden="true">—</span>}
      <div className="dashboard-infra-group"><ProviderIcon name={group.provider}/>
        {group.metrics.map(([id,label],i)=>{
          const s=infrastructureStatus(snapshot,group.provider,id);
          const m=s.metric;
          const checks=Object.entries(snapshot?.checks??{}).filter(([key])=>key.startsWith(group.provider+".")).map(([key,code])=>key.split(".")[1]+": "+checkLabels[code as InfrastructureCheckCode]).join(" · ");
          const details=m?`${m.scope}: ${m.used.toLocaleString("pt-BR")} / ${m.limit.toLocaleString("pt-BR")} ${m.unit}. Medição: ${new Date(m.observedAt).toLocaleString("pt-BR",{timeZone:"America/Sao_Paulo"})}.`:snapshot?.providers?.[group.provider]==="not_configured"?"Credenciais de monitoramento não configuradas.":snapshot?.providers?.[group.provider]==="unavailable"?"A fonte não retornou uma medição válida.": "Medição indisponível.";
          return <span key={id} className="dashboard-infra-metric" title={`${group.provider} — ${label}. ${details}${s.stale?" Medição expirada.":""}${checks?" "+checks:""}`}><span>{id}</span><i className={`dashboard-infra-dot ${s.color}`} aria-hidden="true"/><span>{s.percent===null?"—":s.percent+"%"}{i<group.metrics.length-1?";":""}</span></span>;
        })}
      </div>
    </Fragment>)}
    <span className="dashboard-infra-updated" title={`${fresh} de ${total} indicadores com medição válida nas últimas 4 horas. Cada indicador informa a própria medição. Se não houver dados, mostra a última tentativa.`} aria-live="polite">{updating?"Atualizando…":updateLabel?`Última atualização ${updateLabel}${fresh<total?" (parcial)":""}`:attemptLabel?`Sem medição · tentativa ${attemptLabel}`:"Sem atualização"}</span>
  </div>;
}
