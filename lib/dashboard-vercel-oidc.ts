import { getVercelOidcTokenSync } from "@vercel/functions/oidc";
import { infrastructureHttpCode } from "./dashboard-infrastructure-collectors";
import type { InfrastructureChecks, InfrastructureCheckCode, InfrastructureMetric, InfrastructureSnapshot } from "./dashboard-infrastructure";

type Env=Record<string,string|undefined>;
type Metrics=InfrastructureSnapshot["metrics"];
type Check=keyof InfrastructureChecks;
const team="team_A9TQojzKRvDs6VvK1ZAhtc2s";
const origin="https://api.vercel.com";
const teamQuery="?teamId="+team;
const cliClient="cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp";
const scopes=new Set(["read:billing","read:project","read:team"]);
const meters=[
  {slug:"fast-data-transfer",id:"fast_data_transfer",group:"TRF",label:"Fast Data Transfer",unit:"GB",kind:"digitalStorage",divisor:1e9},
  {slug:"fast-origin-transfer",id:"fast_origin_transfer",group:"TRF",label:"Fast Origin Transfer",unit:"GB",kind:"digitalStorage",divisor:1e9},
  {slug:"function-invocations",id:"function_invocations",group:"FN",label:"Function Invocations",unit:"invocações",kind:null,divisor:1},
  {slug:"active-cpu",id:"fluid_cpu_duration",group:"EXE",label:"Active CPU",unit:"horas CPU",kind:"duration",divisor:3.6e6},
  {slug:"provisioned-memory",id:"fluid_duration",group:"EXE",label:"Provisioned Memory",unit:"GB-horas",kind:"computeTime",divisor:3.6e15}
] as const;
const scale:Record<string,Record<string,number>>={
  digitalStorage:{byte:1,kilobyte:1e3,megabyte:1e6,gigabyte:1e9},
  duration:{microsecond:.001,millisecond:1,second:1e3,minute:6e4,hour:3.6e6},
  computeTime:{"byte-millisecond":1,"megabyte-millisecond":1e6,"gigabyte-hour":3.6e15}
};
const finite=(value:unknown):value is number=>typeof value==="number"&&Number.isFinite(value);
class Invalid extends Error { constructor(readonly code:InfrastructureCheckCode){super("Vercel indisponível");} }
const invalid=():never=>{throw new Invalid("invalid_response");};
async function checked<T>(checks:InfrastructureChecks,key:Check,run:()=>Promise<T>):Promise<T|null>{
  try{const result=await run();checks[key]="ok";return result;}
  catch(error){checks[key]=error instanceof Invalid?error.code:"network_error";return null;}
}
async function json(request:typeof fetch,path:string,init:RequestInit){
  const response=await request(origin+path,{...init,redirect:"error",cache:"no-store",signal:AbortSignal.timeout(10_000)});
  if(!response.ok)throw new Invalid(infrastructureHttpCode(response.status));
  if(!response.body)return invalid();
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];
  let bytes=0;
  try{
    while(true){
      const part=await reader.read();
      if(part.done)break;
      bytes+=part.value.byteLength;
      if(bytes>4_000_000)return invalid();
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }catch{return invalid();}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
function httpHeaders(token:string){return {Authorization:"Bearer "+token,Accept:"application/json"};}
export function vercelOidcConfigured(env:Env){return env.VERCEL==="1"&&env.VERCEL_ENV==="production";}

/** The deployment supplies its own identity via the Vercel request context.
 * Vercel validates the issuer, claims and project policy during exchange.
 * No PAT, browser-supplied token, CLI login or persistent credential. */
export async function collectVercelInfrastructure(
  env:Env,request:typeof fetch=fetch,now=new Date(),checks:InfrastructureChecks={},identity:()=>string=getVercelOidcTokenSync
):Promise<Metrics>{
  if(!vercelOidcConfigured(env)){checks["Vercel.oidc"]="not_configured";return {};}
  const token=await checked(checks,"Vercel.oidc",async()=>{
    let subject:string;
    try{subject=identity();}catch{throw new Invalid("not_configured");}
    if(!subject||subject.length>32_000)throw new Invalid("invalid_config");
    const form=new URLSearchParams({
      grant_type:"urn:ietf:params:oauth:grant-type:token-exchange",
      client_id:cliClient,subject_token_type:"urn:ietf:params:oauth:token-type:id_token",
      requested_token_type:"urn:ietf:params:oauth:token-type:access_token",
      team_id_or_slug:team,subject_token:subject
    });
    const result=await json(request,"/login/oauth/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Accept:"application/json"},body:form});
    if(typeof result?.access_token!=="string"||!result.access_token||result.access_token.length>32_000||
      !finite(result.expires_in)||result.expires_in<=0||result.expires_in>600||
      (result.token_type!==undefined&&String(result.token_type).toLowerCase()!=="bearer")||
      (result.scope!==undefined&&(typeof result.scope!=="string"||result.scope.split(/\s+/).filter(Boolean).some((s:string)=>!scopes.has(s)))))return invalid();
    return result.access_token as string;
  });
  if(!token)return {};
  const headers=httpHeaders(token);
  const [billing,products]=await Promise.all([
    checked(checks,"Vercel.team",async()=>{
      const value=await json(request,"/v2/teams/"+team,{method:"GET",headers});
      if(value?.id!==team||value.billing?.plan!=="hobby")return invalid();
      return value.billing;
    }),
    checked(checks,"Vercel.pricing",async()=>{
      const value=await json(request,"/v1/billing/pricing"+teamQuery,{method:"GET",headers});
      if(!Array.isArray(value?.products))return invalid();
      return value.products as {slug:string;included?:{quantity:unknown;period:unknown};unit?:{plural?:string}}[];
    })
  ]);
  if(!billing||!products)return {};
  // Same rolling window and Hobby allowance source as vercel billing usage --json (69.6.1).
  // The query uses POST for a read-only scalar aggregate; it does not update billing.
  const to=now.toISOString(),from=new Date(+now-30*86_400_000).toISOString();
  const modifier=billing.hobbyBlockThresholdModifier?.[0];
  const multiplier=modifier&&finite(modifier.multiplier)&&modifier.multiplier>1&&
    finite(modifier.startsAt)&&finite(modifier.expiresAt)&&modifier.startsAt<=+now&&modifier.expiresAt>+now?modifier.multiplier:1;
  const results=await Promise.all(meters.map(async meter=>{
    const matching=products.filter(p=>p.slug===meter.slug);
    const check=("Vercel."+meter.slug) as Check;
    return checked(checks,check,async():Promise<InfrastructureMetric>=>{
      if(matching.length!==1)return invalid();
      const allowance=matching[0].included;
      const quantity=allowance?.quantity;
      const included=typeof quantity==="string"&&/^\d+(?:\.\d+)?$/.test(quantity)?Number(quantity):quantity;
      if(!finite(included)||included<=0||allowance?.period!=="rolling_30_days")return invalid();
      const limit=included*multiplier;
      if(!finite(limit)||limit<=0)return invalid();
      const payload=await json(request,"/v1/usage-metrics/query"+teamQuery,{method:"POST",headers:{...headers,"Content-Type":"application/json"},
        body:JSON.stringify({metric:meter.id,from,to,format:"scalar",views:{total:{groupBy:[]}},userAgent:"vercel-cli.usage"})});
      const value=payload?.results?.totalValue,unit=payload?.metric?.unit;
      if(!finite(value)||value<0)return invalid();
      let used=value;
      if(meter.kind){
        const units=scale[meter.kind];
        if(unit?.kind!==meter.kind||typeof unit.name!=="string"||!Object.hasOwn(units,unit.name))return invalid();
        used=value*units[unit.name]/meter.divisor;
      }else if(!Number.isSafeInteger(value))return invalid();
      if(!finite(used)||used<0)return invalid();
      return {used,limit,unit:meter.unit,scope:"Conta Hobby · últimos 30 dias corridos · "+meter.label,observedAt:to};
    });
  }));
  const out:Metrics={};
  for(const group of ["TRF","FN","EXE"] as const){
    const members=meters.map((m,i)=>m.group===group?i:-1).filter(i=>i>=0);
    // Both competing quotas are necessary before asserting which is most consumed.
    if(members.some(i=>!results[i]))continue;
    out["Vercel."+group]=members.map(i=>results[i]!).reduce((a,b)=>a.used/a.limit>=b.used/b.limit?a:b);
  }
  return out;
}
