import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { INFRASTRUCTURE_SETTING,infrastructurePublicSnapshot } from "@/lib/dashboard-infrastructure";
import { refreshInfrastructure } from "@/lib/dashboard-infrastructure-refresh";
import { collectInfrastructure } from "@/lib/dashboard-infrastructure-live";

export const runtime="nodejs";
export const dynamic="force-dynamic";
export const maxDuration=60;

export async function POST(request:Request){
  if(!await getCurrentUser())return NextResponse.json({error:"Não autorizado"},{status:401});
  const origin=request.headers.get("origin");
  if(origin&&origin!==new URL(request.url).origin)return NextResponse.json({error:"Origem inválida"},{status:403});
  const db=supabaseAdmin();
  try{
    const snapshot=await refreshInfrastructure({
      read:async()=>{
        const {data,error}=await db.from("settings").select("value,updated_at").eq("key",INFRASTRUCTURE_SETTING).maybeSingle();
        if(error)throw new Error("Leitura indisponível");
        return data;
      },
      compareAndSet:async(previous,next)=>{
        const table=db.from("settings");
        const values={value:next,updated_at:new Date().toISOString()};
        const query=previous
          ?table.update(values).eq("key",INFRASTRUCTURE_SETTING).eq("updated_at",previous.updated_at).eq("value",JSON.stringify(previous.value))
          :table.insert({key:INFRASTRUCTURE_SETTING,...values,description:"[CONFIG_GERAL] Última medição de infraestrutura do painel"});
        const {data,error}=await query.select("value,updated_at").maybeSingle();
        if(error?.code==="23505"&&!previous)return null;
        if(error)throw new Error("Snapshot indisponível");
        return data;
      },
      collect:()=>collectInfrastructure(db)
    });
    return NextResponse.json({snapshot:infrastructurePublicSnapshot(snapshot)},{headers:{"Cache-Control":"no-store"}});
  }catch{
    return NextResponse.json({error:"Atualização de infraestrutura indisponível"},{status:503,headers:{"Cache-Control":"no-store"}});
  }
}
