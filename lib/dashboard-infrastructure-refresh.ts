import { randomUUID } from "node:crypto";
import { INFRASTRUCTURE_COLLECTOR_VERSION, infrastructureRefreshDue, mergeInfrastructureSnapshots, parseInfrastructureSnapshot, type InfrastructureSnapshot, type InfrastructureCollection } from "./dashboard-infrastructure";

export type InfrastructureRow={value:unknown;updated_at:string};
export type InfrastructureRefreshIO={
  read:()=>Promise<InfrastructureRow|null>;
  compareAndSet:(previous:InfrastructureRow|null,next:InfrastructureSnapshot)=>Promise<InfrastructureRow|null>;
  collect:()=>Promise<InfrastructureCollection>;
  now?:()=>Date;
};

/** Shared database CAS is the lock, not process memory (Vercel can have multiple instances).
 * The attempt timestamp is durable before any provider I/O, even if the invocation crashes. */
export async function refreshInfrastructure(io:InfrastructureRefreshIO):Promise<InfrastructureSnapshot>{
  const now=io.now??(()=>new Date());
  const row=await io.read();
  const previous=row?parseInfrastructureSnapshot(row.value):{version:1 as const,metrics:{}};
  if(!previous)throw new Error("Snapshot inválido; não sobrescrever a configuração.");
  if(!infrastructureRefreshDue(previous,now()))return previous;
  const claimed:InfrastructureSnapshot={...previous,attemptedAt:now().toISOString(),collectorVersion:INFRASTRUCTURE_COLLECTOR_VERSION,refreshId:randomUUID()};
  const lock=await io.compareAndSet(row,claimed);
  if(!lock){
    const concurrent=await io.read();
    return parseInfrastructureSnapshot(concurrent?.value)??previous;
  }

  let measured:InfrastructureCollection={metrics:{}};
  try{measured=await io.collect();}catch{/* Keep last trusted measurements, never substitute zero. */}
  const valid=parseInfrastructureSnapshot({version:1,...measured});
  const merged=valid?mergeInfrastructureSnapshots(claimed,valid):claimed;
  const {refreshId:_,...finished}=merged;
  const completed={...finished,...(valid?.providers?{providers:valid.providers}:{}),...(valid?.checks?{checks:valid.checks}:{}),completedAt:now().toISOString()};
  const saved=await io.compareAndSet(lock,completed);
  if(saved)return completed;
  // A manual update or another owner won. Never overwrite a newer snapshot.
  const latest=await io.read();
  return parseInfrastructureSnapshot(latest?.value)??previous;
}
