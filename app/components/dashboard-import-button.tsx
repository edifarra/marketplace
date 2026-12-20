"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

type Progress={ status:string; percent:number; message?:string; importId?:string; totalFiles?:number; processedFiles?:number };
type Pair={drive?:Progress;products?:Progress};
export function DashboardImportButton({disabled=false}:{disabled?:boolean}){
  const router=useRouter(), runningRef=useRef(false);
  const [id,setId]=useState<string|null>(null),[progress,setProgress]=useState<Progress|null>(null);
  useEffect(()=>{
    if(!id)return;
    let cancelled=false, timer:ReturnType<typeof setTimeout>;
    async function poll(){
      const result=await fetch("/api/dashboard/import-progress",{cache:"no-store"}).then(r=>r.ok?r.json():null).catch(()=>null) as Pair|null;
      if(cancelled)return;
      const next=[result?.products,result?.drive].find(p=>p?.importId===id);
      if(next)setProgress(next);
      timer=setTimeout(poll,2000);
    }
    timer=setTimeout(poll,800);
    return()=>{cancelled=true;clearTimeout(timer);};
  },[id]);
  async function run(){
    if(runningRef.current)return;
    runningRef.current=true;
    const importId=crypto.randomUUID();
    setId(importId);setProgress({status:"running",percent:0,message:"Iniciando busca no Google Drive."});
    try{
      const response=await fetch(`/api/pipeline/run?force=1&import=1&importId=${importId}`,{method:"POST",cache:"no-store",credentials:"same-origin"});
      const result=await response.json().catch(()=>null);
      const final=await fetch("/api/dashboard/import-progress",{cache:"no-store"}).then(r=>r.ok?r.json():null).catch(()=>null) as Pair|null;
      const next=[final?.products,final?.drive].find(p=>p?.importId===importId);
      if(!response.ok||result?.ok===false)setProgress({status:"failed",percent:next?.percent??0,message:result?.error||next?.message||"Nao foi possivel executar agora."});
      else if(next)setProgress(next);
      else setProgress(null);
      router.refresh();
    }catch{setProgress({status:"failed",percent:0,message:"Nao foi possivel executar agora."});}
    finally{setId(null);runningRef.current=false;}
  }
  const percent=Math.max(0,Math.min(100,Number(progress?.percent||0)));
  return <div className="progress-action dashboard-action"><button type="button" className="primary compact" disabled={disabled||Boolean(id)} onClick={run}>{id?"Processando...":"Importar fotos"}</button>
    {progress&&<div className="progress-box" role="status"><div className="progress-bar"><span style={{width:`${percent}%`}}/></div><div className="muted">{progress.message||`Fotos processados ${progress.processedFiles||0} de ${progress.totalFiles||0}. (${Math.round(percent)}%).`}</div></div>}
  </div>;
}
