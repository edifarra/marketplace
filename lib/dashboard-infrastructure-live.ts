import { Client } from "ssh2";
import { CLOUDINARY_USAGE_KEYS,collectCloudinaryCredits,resolveCloudinaryUsageAccount,infrastructureHttpCode } from "./dashboard-infrastructure-collectors";
import { INFRA_GROUPS,type InfrastructureCollection,type InfrastructureChecks,type InfrastructureCheckCode,type InfrastructureMetric,type InfrastructureProviderStatuses,type InfrastructureSnapshot } from "./dashboard-infrastructure";
import type { supabaseAdmin } from "./supabase-admin";

type Metrics=InfrastructureSnapshot["metrics"];
type Env=Record<string,string|undefined>;
type Json=Record<string,any>;
const positive=(v:unknown):v is number=>typeof v==="number"&&Number.isFinite(v)&&v>0;
const nonnegative=(v:unknown):v is number=>typeof v==="number"&&Number.isFinite(v)&&v>=0;
function number(v:unknown){
  const n=typeof v==="string"&&/^\d+(?:\.\d+)?$/.test(v)?Number(v):v;
  return nonnegative(n)?n:null;
}
const normalized=(v:unknown)=>typeof v==="string"?v.toLowerCase().replace(/[^a-z0-9]/g,""):"";
const metric=(used:number,limit:number,unit:string,scope:string,observedAt:string,periodEnd?:string):InfrastructureMetric=>({used,limit,unit,scope,observedAt,...(periodEnd?{periodEnd}:{})});
function greatest(metrics:InfrastructureMetric[]){return metrics.reduce((a,b)=>a.used/a.limit>=b.used/b.limit?a:b);}
async function boundedText(response:Response,maxBytes=4_000_000){
  if(!response.ok||!response.body)throw new Error("Medição indisponível");
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];
  let length=0;
  try{
    while(true){
      const chunk=await reader.read();
      if(chunk.done)break;
      length+=chunk.value.byteLength;
      if(length>maxBytes)throw new Error("Resposta de medição excede limite");
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks).toString("utf8");
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
async function tryValue<T>(run:()=>Promise<T>):Promise<T|null>{try{return await run();}catch{return null;}}
class MeasurementFailure extends Error {
  constructor(readonly code:InfrastructureCheckCode){super("Medição indisponível");}
}
async function checked<T>(checks:InfrastructureChecks,key:keyof InfrastructureChecks,run:()=>Promise<T>):Promise<T|null>{
  try{const value=await run();checks[key]="ok";return value;}
  catch(error){checks[key]=error instanceof MeasurementFailure?error.code:"network_error";return null;}
}
async function api(request:typeof fetch,url:URL,token:string,body?:unknown){
  const result=await request(url,{method:body?"POST":"GET",headers:{Authorization:"Bearer "+token,...(body?{"Content-Type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{}),redirect:"error",cache:"no-store",signal:AbortSignal.timeout(12_000)});
  if(!result.ok)throw new MeasurementFailure(infrastructureHttpCode(result.status));
  try{return JSON.parse(await boundedText(result));}catch{throw new MeasurementFailure("invalid_response");}
}
function projectRef(env:Env){
  try{
    const url=new URL(env.NEXT_PUBLIC_SUPABASE_URL??"");
    return url.protocol==="https:"?url.hostname.match(/^([a-z0-9]{20})\.supabase\.co$/)?.[1]:undefined;
  }catch{return undefined;}
}
function quota(rates:unknown,meterId:string,variant:string|null,scope:string){
  if(!Array.isArray(rates))return null;
  const matches=rates.filter(r=>r?.meter===meterId&&(r.variant??null)===variant&&r.included?.scope===scope&&r.unit?.name==="GB"&&r.unit?.base_units===1_000_000_000);
  return matches.length===1&&positive(matches[0].included.quantity)?matches[0].included.quantity as number:null;
}
function meterSummary(payload:Json,id:string,start:Date,end:Date){
  const a=payload?.data?.attributes;
  // The documented API rounds the window to whole hours.
  if(payload?.data?.id!==id||a?.aggregation!=="sum"||
    Date.parse(a.start_at)!==Math.floor(+start/3600000)*3600000||
    Date.parse(a.end_at)!==Math.ceil(+end/3600000)*3600000||!a.summary)return null;
  return a.summary;
}

/** Monthly billing anchor confirmed in the organization usage UI. The fallback
 * is a UTC calendar-date window (not a claim that the provider returned an exact timestamp).
 * Only use it for a confirmed Free plan and an explicitly configured day. */
function freeCalendarCycle(day:string|undefined,now:Date){
  if(!day||!/^([1-9]|[12][0-9]|3[01])$/.test(day))return null;
  const anchor=Number(day),year=now.getUTCFullYear(),month=now.getUTCMonth();
  const boundary=(offset:number)=>new Date(Date.UTC(year,month+offset,Math.min(anchor,new Date(Date.UTC(year,month+offset+1,0)).getUTCDate())));
  const offset=+now>=+boundary(0)?0:-1;
  return {start:boundary(offset),end:boundary(offset+1)};
}
/** Management API: organization billing window/quotas, not log queries or per-project egress. */
export async function collectSupabaseInfrastructure(env:Env,request:typeof fetch=fetch,now=new Date(),checks:InfrastructureChecks={}):Promise<Metrics>{
  const token=env.DASHBOARD_SUPABASE_TOKEN,ref=projectRef(env);
  const billingToken=env.DASHBOARD_SUPABASE_BILLING_TOKEN,orgToken=env.DASHBOARD_SUPABASE_ORG_READ_TOKEN;
  if(!token||!ref){checks["Supabase.project"]="not_configured";return {};}
  if(!billingToken&&!orgToken){checks["Supabase.billing"]="not_configured";return {};}
  const endpoint=(path:string)=>new URL(path,"https://api.supabase.com");
  const project=await checked(checks,"Supabase.project",()=>api(request,endpoint("/v1/projects/"+ref),token));
  const slug=project?.organization_slug??project?.organization_id;
  if(project?.id!==ref||typeof slug!=="string"||!/^[a-zA-Z0-9_-]+$/.test(slug)){if(project)checks["Supabase.project"]="invalid_response";return {};}
  const [subscription,organization,db]=await Promise.all([
    billingToken?checked(checks,"Supabase.billing",()=>api(request,endpoint("/v2/organizations/"+slug+"/billing/subscription"),billingToken)):null,
    orgToken?checked(checks,"Supabase.organization",()=>api(request,endpoint("/v1/organizations/"+slug),orgToken)):null,
    checked(checks,"Supabase.database",()=>api(request,endpoint("/v1/projects/"+ref+"/database/query/read-only"),token,{query:"select pg_catalog.pg_database_size(pg_catalog.current_database())::bigint as db_bytes"}))
  ]);
  const billing=subscription?.data?.id===slug?subscription.data.attributes:null;
  const orgPlan=organization?.id===slug&&typeof organization?.plan==="string"?organization.plan:null;
  if(organization&&!orgPlan)checks["Supabase.organization"]="invalid_response";
  if(!billingToken)checks["Supabase.billing"]="not_configured";
  if(subscription&&!billing)checks["Supabase.billing"]="invalid_response";
  const billingPlan=billing?.plan?.id;
  // Never apply a Free quota to a conflicting or unverified plan.
  const plan=orgPlan&&billingPlan&&orgPlan!==billingPlan?null:orgPlan??billingPlan;
  const out:Metrics={},observedAt=now.toISOString();
  // The current PostgreSQL database size is comparable to Free's documented 500 MB per-project limit.
  // A paid plan's disk quota is a different measure; do not mislabel it as database size.
  const size=Array.isArray(db)&&db.length===1?number(db[0]?.db_bytes):null;
  if(db&&size===null)checks["Supabase.database"]="invalid_response";
  if(plan==="free"&&size!==null)out["Supabase.DB"]=metric(size,500_000_000,"bytes","Projeto Free · tamanho atual do banco",observedAt);
  if(orgPlan&&billingPlan&&orgPlan!==billingPlan)return out;
  let start=new Date(billing?.billing_cycle?.start),periodEnd=new Date(billing?.billing_cycle?.end);
  const validCycle=()=>Number.isFinite(+start)&&Number.isFinite(+periodEnd)&&+start<+now&&+periodEnd>+now&&+now-+start<=60*86_400_000;
  let calendarFallback=false;
  if(!validCycle()){
    if(billing)checks["Supabase.billing"]="invalid_response";
    const fallback=plan==="free"&&orgPlan==="free"?freeCalendarCycle(env.DASHBOARD_SUPABASE_FREE_CYCLE_DAY,now):null;
    if(!fallback)return out;
    start=fallback.start;periodEnd=fallback.end;calendarFallback=true;
    if(!validCycle())return out;
  }
  const meterToken=orgToken??billingToken;
  if(!meterToken)return out;
  const windowLabel=calendarFallback?"ciclo por datas UTC (dia confirmado no painel)":"ciclo vigente";
  const getMeter=(id:string)=>{
    const url=endpoint("/v2/organizations/"+slug+"/usage/meters/"+id);
    url.searchParams.set("start_at",start.toISOString());url.searchParams.set("end_at",observedAt);
    return checked(checks,id==="logs_ingested"?"Supabase.LOG":"Supabase.EGR",()=>api(request,url,meterToken));
  };
  const [logs,egress]=await Promise.all([getMeter("logs_ingested"),getMeter("egress")]);
  const logSummary=logs&&meterSummary(logs,"logs_ingested",start,now);
  const logLimit=quota(billing?.rates,"logs_ingested",null,"organization")??(plan==="free"?1_000_000_000:null);
  if(logSummary&&nonnegative(logSummary.quantity)&&logLimit)out["Supabase.LOG"]=metric(logSummary.quantity,logLimit,"bytes","Organização · Logs Ingest no "+windowLabel,observedAt,periodEnd.toISOString());
  const egressSummary=egress&&meterSummary(egress,"egress",start,now);
  const variants:InfrastructureMetric[]=[];
  if(Array.isArray(egressSummary?.variants))for(const variant of ["uncached","cached"]){
    const matching=egressSummary.variants.filter((v:Json)=>v.variant===variant);
    const limit=quota(billing?.rates,"egress",variant,"organization")??(plan==="free"?5_000_000_000:null);
    if(matching.length===1&&nonnegative(matching[0].quantity)&&limit)variants.push(metric(matching[0].quantity,limit,"bytes","Organização · "+(variant==="uncached"?"egress sem cache":"egress com cache")+" (maior proporção no "+windowLabel+")",observedAt,periodEnd.toISOString()));
  }
  // The documented meter can omit a zero-use variant. Accept the single
  // explicit variant only when it accounts for the complete validated total.
  if(variants.length===2||(variants.length===1&&nonnegative(egressSummary?.quantity)&&variants[0].used===egressSummary.quantity))out["Supabase.EGR"]=greatest(variants);
  if(logs&&!out["Supabase.LOG"])checks["Supabase.LOG"]="invalid_response";
  if(egress&&!out["Supabase.EGR"])checks["Supabase.EGR"]="invalid_response";
  return out;
}

const VERCEL_TEAM="team_A9TQojzKRvDs6VvK1ZAhtc2s";
const VERCEL_METERS=[
  {id:"transfer",names:["fastdatatransfer"],label:"Fast Data Transfer",unit:"GB",limit:100},
  {id:"origin",names:["fastorigintransfer"],label:"Fast Origin Transfer",unit:"GB",limit:10},
  {id:"functions",names:["functioninvocations"],label:"Function Invocations",unit:"invocações",limit:1_000_000},
  {id:"cpu",names:["fluidactivecpu","activecpu"],label:"Active CPU",unit:"horas CPU",limit:4},
  {id:"memory",names:["fluidprovisionedmemory","provisionedmemory"],label:"Provisioned Memory",unit:"GB-horas",limit:360}
] as const;
function vercelQuantity(row:Json,id:string){
  const value=number(row.ConsumedQuantity),unit=normalized(row.ConsumedUnit);
  if(value===null)return null;
  if(id==="transfer"||id==="origin")return unit==="gigabytes"||unit==="gb"?value:unit==="megabytes"||unit==="mb"?value/1000:unit==="bytes"?value/1e9:null;
  if(id==="functions")return ["invocations","requests","count"].includes(unit)?value:null;
  if(id==="cpu")return ["hours","hour","cpuhours","cpuhrs"].includes(unit)?value:["seconds","cpuseconds"].includes(unit)?value/3600:null;
  if(id==="memory")return ["gbhours","gigabytehours","gbhrs"].includes(unit)?value:["gbseconds","gigabyteseconds"].includes(unit)?value/3600:null;
  return null;
}
export function parseVercelCharges(text:string,now:Date,from:Date,to:Date):Metrics{
  if(!text.trim())return {};
  const values=new Map<string,number>();const invalid=new Set<string>();
  for(const line of text.trim().split(/\r?\n/)){
    let row:Json;try{row=JSON.parse(line);}catch{return {};}
    const name=normalized(row.ChargeDescription);
    const m=VERCEL_METERS.find(item=>(item.names as readonly string[]).includes(name));
    if(!m||row.ChargeCategory!=="Usage")continue;
    const value=vercelQuantity(row,m.id),start=Date.parse(row.ChargePeriodStart),end=Date.parse(row.ChargePeriodEnd);
    if((row.SubAccountId??row.BillingAccountId)!==VERCEL_TEAM||!Number.isFinite(start)||!Number.isFinite(end)||start<+from||end>+to||end<=start||value===null){invalid.add(m.id);continue;}
    values.set(m.id,(values.get(m.id)??0)+value);
  }
  const observedAt=now.toISOString(),window="Conta Hobby · 30 dias completos (FOCUS) até "+to.toISOString().slice(0,10);
  const measurements=new Map<string,InfrastructureMetric>();
  for(const m of VERCEL_METERS)if(values.has(m.id)&&!invalid.has(m.id))measurements.set(m.id,metric(values.get(m.id)!,m.limit,m.unit,window+" · "+m.label,observedAt));
  const out:Metrics={};
  if(measurements.has("transfer")&&measurements.has("origin"))out["Vercel.TRF"]=greatest([measurements.get("transfer")!,measurements.get("origin")!]);
  if(measurements.has("functions"))out["Vercel.FN"]=measurements.get("functions")!;
  if(measurements.has("cpu")&&measurements.has("memory"))out["Vercel.EXE"]=greatest([measurements.get("cpu")!,measurements.get("memory")!]);
  return out;
}
function pacificMidnight(date:Date){
  const fmt=new Intl.DateTimeFormat("en-CA",{timeZone:"America/Los_Angeles",year:"numeric",month:"2-digit",day:"2-digit"});
  const parts=fmt.formatToParts(date),get=(t:string)=>Number(parts.find(p=>p.type===t)?.value);
  const utc=Date.UTC(get("year"),get("month")-1,get("day"));
  return [7,8].map(h=>new Date(utc+h*3600000)).find(d=>new Intl.DateTimeFormat("en-US",{timeZone:"America/Los_Angeles",hour:"numeric",hourCycle:"h23"}).format(d)==="00")!;
}
export async function collectVercelInfrastructure(env:Env,request:typeof fetch=fetch,now=new Date()):Promise<Metrics>{
  const token=env.DASHBOARD_VERCEL_TOKEN;if(!token)return {};
  const team=await tryValue(()=>api(request,new URL("/v2/teams/"+VERCEL_TEAM,"https://api.vercel.com"),token));
  if(team?.id!==VERCEL_TEAM||team?.billing?.plan!=="hobby")return {};
  // Exact previous 30 full Pacific civil days; daily FOCUS rows may omit zero-use meters.
  const to=pacificMidnight(now),from=pacificMidnight(new Date(+to-30*86400000+12*3600000));
  if(!to||!from)return {};
  const url=new URL("/v1/billing/charges","https://api.vercel.com");
  url.searchParams.set("teamId",VERCEL_TEAM);url.searchParams.set("from",from.toISOString());url.searchParams.set("to",to.toISOString());
  const response=await request(url,{method:"GET",headers:{Authorization:"Bearer "+token},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15_000)});
  return parseVercelCharges(await boundedText(response),now,from,to);
}

/** Only the dedicated read-only user/key may execute the fixed monitoring command.
 * No shell input from the browser, no reuse of the image-storage key or deploy credentials. */
export function parseVpsMeasurement(value:Json,now=new Date()):Metrics{
  const observedAt=now.toISOString(),out:Metrics={};
  for(const [id,unit,scope] of [["SSD","bytes","VPS · sistema de arquivos /"],["RAM","bytes","VPS · memória física"],["CPU","ticks CPU","VPS · amostra de 1 segundo"]] as const){
    const m=value?.[id];
    if(nonnegative(m?.used)&&positive(m?.limit)&&m.used<=m.limit)out["VPS."+id]=metric(m.used,m.limit,unit,scope,observedAt);
  }
  return out;
}
export async function collectVpsInfrastructure(env:Env):Promise<Metrics>{
  const host=env.DASHBOARD_VPS_HOST,username=env.DASHBOARD_VPS_USER,key=env.DASHBOARD_VPS_KEY_BASE64,fingerprint=env.DASHBOARD_VPS_HOST_SHA256;
  const port=Number(env.DASHBOARD_VPS_PORT||22);
  if(!host||!username||!key||!fingerprint||!/^[a-f0-9]{64}$/i.test(fingerprint)||!Number.isInteger(port)||port<1||port>65535)return {};
  const client=new Client();
  const output=await new Promise<string>((resolve,reject)=>{
    let done=false,buffer="",bytes=0;
    const close=(err?:Error)=>{
      if(done)return;done=true;clearTimeout(timer);client.end();
      if(err)reject(new Error("VPS indisponível"));else resolve(buffer);
    };
    const timer=setTimeout(()=>close(new Error("timeout")),15_000);
    client.on("error",()=>close(new Error("SSH"))).on("end",()=>close(new Error("SSH encerrado"))).on("close",()=>close(new Error("SSH encerrado")));
    client.on("ready",()=>{
      client.exec("dashboard-infrastructure-read",(error,stream)=>{
        if(error){close(error);return;}
        stream.on("data",(chunk:Buffer)=>{
          bytes+=chunk.length;if(bytes>16384){close(new Error("Limite"));return;}buffer+=chunk.toString("utf8");
        }).on("close",(code:number)=>close(code===0?undefined:new Error("Comando")));
        stream.stderr.on("data",()=>{/* Do not log remote messages or credentials. */});
        stream.on("error",()=>close(new Error("SSH")));
      });
    });
    try{client.connect({host,port,username,privateKey:Buffer.from(key,"base64"),hostHash:"sha256",hostVerifier:(hash:string)=>hash===fingerprint.toLowerCase(),readyTimeout:12_000});}catch{close(new Error("SSH"));}
  });
  return parseVpsMeasurement(JSON.parse(output));
}

export async function collectInfrastructure(db:ReturnType<typeof supabaseAdmin>,env:Env=process.env):Promise<InfrastructureCollection>{
  const checks:InfrastructureChecks={};
  const jobs=[
    {configured:Boolean(env.DASHBOARD_SUPABASE_TOKEN && (env.DASHBOARD_SUPABASE_BILLING_TOKEN||env.DASHBOARD_SUPABASE_ORG_READ_TOKEN) && projectRef(env)),run:()=>collectSupabaseInfrastructure(env,fetch,new Date(),checks)},
    {configured:Boolean(env.DASHBOARD_VERCEL_TOKEN),run:()=>collectVercelInfrastructure(env)},
    {configured:Boolean(env.DASHBOARD_VPS_HOST && env.DASHBOARD_VPS_USER && env.DASHBOARD_VPS_KEY_BASE64 && env.DASHBOARD_VPS_HOST_SHA256),run:()=>collectVpsInfrastructure(env)},
    {configured:true,run:async()=>{
      const {data,error}=await db.from("settings").select("key,value").in("key",CLOUDINARY_USAGE_KEYS);
      if(error){checks["Cloudinary.config"]="invalid_config";throw new Error("Configuração Cloudinary indisponível");}
      let account;
      try{account=resolveCloudinaryUsageAccount(new Map((data??[]).map(row=>[row.key,row.value])),env);checks["Cloudinary.config"]="ok";}
      catch{checks["Cloudinary.config"]="invalid_config";throw new Error("Configuração Cloudinary indisponível");}
      return {"Cloudinary.CRD":await collectCloudinaryCredits(account,fetch,checks)};
    }}
  ];
  const providers:InfrastructureProviderStatuses={},metrics:Metrics={};
  const results=await Promise.all(jobs.map(job=>job.configured?tryValue(job.run):null));
  for(let index=0;index<INFRA_GROUPS.length;index++){
    const group=INFRA_GROUPS[index],result=results[index];
    const count=group.metrics.filter(([id])=>result?.[group.provider+"."+id]).length;
    providers[group.provider]=!jobs[index].configured?"not_configured":count===0?"unavailable":count<group.metrics.length?"partial":"ok";
    if(result)Object.assign(metrics,result);
  }
  // Only fixed status codes and validated metrics will be persisted; no provider errors or credentials.
  return {metrics,providers,checks};
}
