/**
 * Import or explicitly collect a trusted usage snapshot. No provider requests
 * or writes occur on page load. Without --apply there are no database writes.
 * Use the protected database environment of the authorized operator.
 */
import { readFileSync, statfsSync } from "node:fs";
import { cpus, hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { INFRASTRUCTURE_SETTING, mergeInfrastructureSnapshots, parseInfrastructureSnapshot, type InfrastructureSnapshot } from "../lib/dashboard-infrastructure";
import { CLOUDINARY_USAGE_KEYS, collectCloudinaryCredits, resolveCloudinaryUsageAccounts } from "../lib/dashboard-infrastructure-collectors";
import { supabaseAdmin } from "../lib/supabase-admin";

async function measureVps(snapshot:InfrastructureSnapshot){
  if(process.platform!=="linux")throw new Error("--vps deve ser executado na VPS Linux.");
  const scope=hostname(), observedAt=new Date().toISOString();
  const fs=statfsSync("/");
  const available=fs.bavail*fs.bsize, capacity=fs.blocks*fs.bsize;
  const mem=readFileSync("/proc/meminfo","utf8");
  const memory=(name:string)=>Number(mem.match(new RegExp("^"+name+":\\s+(\\d+) kB","m"))?.[1])*1024;
  const totalMem=memory("MemTotal"),availableMem=memory("MemAvailable");
  const cpu=()=>cpus().reduce((sum,c)=>({total:sum.total+Object.values(c.times).reduce((a,b)=>a+b,0),idle:sum.idle+c.times.idle}),{total:0,idle:0});
  const before=cpu();await delay(1000);const after=cpu();
  snapshot.metrics["VPS.SSD"]={used:capacity-available,limit:capacity,unit:"bytes",scope:scope+" /",observedAt};
  snapshot.metrics["VPS.RAM"]={used:totalMem-availableMem,limit:totalMem,unit:"bytes",scope,observedAt};
  snapshot.metrics["VPS.CPU"]={used:after.total-before.total-(after.idle-before.idle),limit:after.total-before.total,unit:"ms CPU (amostra de 1s)",scope,observedAt:new Date().toISOString()};
}
async function main(){
  const args=process.argv.slice(2), flags=new Set<string>();
  let file:string|undefined;
  const usage="Uso: npx tsx scripts/dashboard-infrastructure-snapshot.ts [--file snapshot.json] [--vps] [--cloudinary] [--apply]";
  for(let i=0;i<args.length;i++){
    const flag=args[i];
    if(!["--file","--vps","--cloudinary","--apply"].includes(flag)||flags.has(flag))throw new Error(usage);
    flags.add(flag);
    if(flag==="--file"){
      file=args[++i];if(!file||file.startsWith("--"))throw new Error(usage);
    }
  }
  if(!file&&!flags.has("--vps")&&!flags.has("--cloudinary"))throw new Error(usage);
  const snapshot=parseInfrastructureSnapshot(file?JSON.parse(readFileSync(file,"utf8")):{version:1,metrics:{}});
  if(!snapshot)throw new Error("Snapshot de infraestrutura inválido.");
  if(flags.has("--vps"))await measureVps(snapshot);
  if(flags.has("--cloudinary")){
    const {data,error}=await supabaseAdmin().from("settings").select("key,value").in("key",CLOUDINARY_USAGE_KEYS);
    if(error)throw new Error("Não foi possível ler a configuração Cloudinary.");
    snapshot.metrics["Cloudinary.CRD"]=await collectCloudinaryCredits(resolveCloudinaryUsageAccounts(new Map((data??[]).map(row=>[row.key,row.value])),process.env));
  }
  const validated=parseInfrastructureSnapshot(snapshot);if(!validated)throw new Error("Medição inválida.");
  console.log(JSON.stringify(validated,null,2));
  if(!flags.has("--apply"))return;
  if(!Object.keys(validated.metrics).length)throw new Error("Não é permitido gravar um snapshot vazio.");
  const admin=supabaseAdmin();
  const {data,error:readError}=await admin.from("settings").select("value").eq("key",INFRASTRUCTURE_SETTING).maybeSingle();
  if(readError)throw new Error("Não foi possível ler o snapshot anterior.");
  const previous=parseInfrastructureSnapshot(data?data.value:{version:1,metrics:{}});
  if(!previous)throw new Error("Snapshot anterior inválido; correção manual necessária.");
  const merged=mergeInfrastructureSnapshots(previous,validated);
  const {error}=await admin.from("settings").upsert({key:INFRASTRUCTURE_SETTING,value:merged,description:"[CONFIG_GERAL] Última medição de infraestrutura do painel"});
  if(error)throw new Error("Não foi possível registrar o snapshot.");
  console.log("Snapshot registrado.");
}
main().catch(e=>{console.error(e instanceof Error?e.message:"Falha ao validar snapshot.");process.exitCode=1;});
