/**
 * Import a trusted usage snapshot explicitly. No scheduler, provider requests or
 * writes occur on page load. Without --apply this command only validates data.
 * Use the protected database environment of the authorized operator.
 */
import { readFileSync, statfsSync } from "node:fs";
import { cpus, hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { INFRASTRUCTURE_SETTING, parseInfrastructureSnapshot, type InfrastructureSnapshot } from "../lib/dashboard-infrastructure";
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
  const args=process.argv.slice(2), fileIndex=args.indexOf("--file");
  if(fileIndex<0||!args[fileIndex+1]||args.some((a,i)=>i!==fileIndex+1&&!["--file","--apply","--vps"].includes(a)))throw new Error("Uso: npx tsx scripts/dashboard-infrastructure-snapshot.ts --file snapshot.json [--vps] [--apply]");
  const snapshot=parseInfrastructureSnapshot(JSON.parse(readFileSync(args[fileIndex+1],"utf8")));
  if(!snapshot)throw new Error("Snapshot de infraestrutura inválido.");
  if(args.includes("--vps"))await measureVps(snapshot);
  const validated=parseInfrastructureSnapshot(snapshot);if(!validated)throw new Error("Medição inválida.");
  console.log(JSON.stringify(validated,null,2));
  if(!args.includes("--apply"))return;
  const {error}=await supabaseAdmin().from("settings").upsert({key:INFRASTRUCTURE_SETTING,value:validated,description:"[CONFIG_GERAL] Última medição de infraestrutura do painel"});
  if(error)throw new Error("Não foi possível registrar o snapshot.");
  console.log("Snapshot registrado.");
}
main().catch(e=>{console.error(e instanceof Error?e.message:"Falha ao validar snapshot.");process.exitCode=1;});
