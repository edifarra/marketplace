import { Fragment } from "react";
import { INFRA_GROUPS, infrastructureStatus, parseInfrastructureSnapshot } from "@/lib/dashboard-infrastructure";

function ProviderIcon({name}:{name:string}){
  return <svg viewBox="0 0 24 24" width="20" height="20" role="img" aria-label={name}>
    <title>{name}</title>
    {name==="Supabase"?<><path fill="#3ECF8E" d="M13 2v11h8L10 23V12H2Z"/><path fill="#18966B" d="m10 23 3-10h8Z"/></>
    :name==="Vercel"?<path fill="#111827" d="M12 3 23 21H1Z"/>
    :name==="VPS"?<g fill="none" stroke="#64748b" strokeWidth="1.8"><rect x="3" y="3" width="18" height="8" rx="2"/><rect x="3" y="13" width="18" height="8" rx="2"/><path d="M6 7h2m-2 10h2m5-10h5m-5 10h5"/></g>
    :<g fill="none" stroke="#3448C5" strokeWidth="2.3" strokeLinecap="round"><path d="M5 17a4.5 4.5 0 0 1-.5-9 7 7 0 0 1 13-1A5 5 0 0 1 19 17"/><path d="m7 17 3-3 3 3 3-3 3 3"/></g>}
  </svg>;
}
export function DashboardInfrastructure({value}:{value:unknown}){
  const snapshot=parseInfrastructureSnapshot(value);
  return <div className="dashboard-infra" aria-label="Consumo de infraestrutura" tabIndex={0}>
    {INFRA_GROUPS.map((group,index)=><Fragment key={group.provider}>{index>0&&<span className="dashboard-infra-separator" aria-hidden="true">—</span>}
      <div className="dashboard-infra-group"><ProviderIcon name={group.provider}/>
        {group.metrics.map(([id,label],i)=>{
          const s=infrastructureStatus(snapshot,group.provider,id);
          const m=s.metric;
          const details=m?`${m.scope}: ${m.used.toLocaleString("pt-BR")} / ${m.limit.toLocaleString("pt-BR")} ${m.unit}. Medição: ${new Date(m.observedAt).toLocaleString("pt-BR",{timeZone:"America/Sao_Paulo"})}.`:"Medição indisponível.";
          return <span key={id} className="dashboard-infra-metric" title={`${group.provider} — ${label}. ${details}${s.stale?" Medição expirada.":""}`}><span>{id}</span><i className={`dashboard-infra-dot ${s.color}`} aria-hidden="true"/><span>{s.percent===null?"—":s.percent+"%"}{i<group.metrics.length-1?";":""}</span></span>;
        })}
      </div>
    </Fragment>)}
  </div>;
}
