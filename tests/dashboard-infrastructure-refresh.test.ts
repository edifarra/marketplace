import assert from "node:assert/strict";
import test from "node:test";
import { infrastructureRefreshDue,infrastructureStatus,infrastructureLastUpdate,infrastructurePublicSnapshot,INFRASTRUCTURE_REFRESH_MS,INFRASTRUCTURE_COLLECTOR_VERSION,parseInfrastructureSnapshot,mergeInfrastructureSnapshots,type InfrastructureSnapshot } from "../lib/dashboard-infrastructure";
import { refreshInfrastructure,type InfrastructureRow,type InfrastructureRefreshIO } from "../lib/dashboard-infrastructure-refresh";

const base=new Date("2026-12-20T20:00:00Z");
const metric=(at:Date,used=90)=>({used,limit:100,unit:"bytes",scope:"teste",observedAt:at.toISOString()});
function storage(){
  let row:InfrastructureRow|null=null,revision=0;
  const io:Pick<InfrastructureRefreshIO,"read"|"compareAndSet">={
    read:async()=>row?structuredClone(row):null,
    compareAndSet:async(previous,next)=>{
      if(JSON.stringify(previous)!==JSON.stringify(row))return null;
      row={value:structuredClone(next),updated_at:String(++revision)};
      return structuredClone(row);
    }
  };
  return {...io,get:()=>row};
}

test("a burst of dashboard opens makes one provider collection; cached values last exactly four hours",async()=>{
  const store=storage();let calls=0,now=base,release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const io={...store,now:()=>now,collect:async()=>{calls++;await gate;return {metrics:{"Supabase.DB":metric(now)}};}};
  const requests=Array.from({length:20},()=>refreshInfrastructure(io));
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(calls,1);
  release();await Promise.all(requests);
  now=new Date(+base+INFRASTRUCTURE_REFRESH_MS-1);
  const cached=await refreshInfrastructure(io);
  assert.equal(calls,1);assert.equal(infrastructureStatus(cached,"Supabase","DB",now).percent,90);
  assert.equal(infrastructureRefreshDue(cached,now),false);
  now=new Date(+base+INFRASTRUCTURE_REFRESH_MS);
  const updated=await refreshInfrastructure(io);
  assert.equal(calls,2);assert.equal(infrastructureLastUpdate(updated),now.toISOString());
  assert.equal(infrastructurePublicSnapshot(updated)?.refreshId,undefined);
});
test("provider failure does not reset the timestamp or retry on each access",async()=>{
  const store=storage();let calls=0,now=base;
  const first=await refreshInfrastructure({...store,now:()=>now,collect:async()=>({metrics:{"Supabase.DB":metric(now)}})});
  now=new Date(+base+INFRASTRUCTURE_REFRESH_MS);
  const failed=await refreshInfrastructure({...store,now:()=>now,collect:async()=>{calls++;throw new Error("provider unavailable");}});
  assert.equal(infrastructureLastUpdate(failed),infrastructureLastUpdate(first));
  assert.equal(infrastructureStatus(failed,"Supabase","DB",now).percent,null);
  await refreshInfrastructure({...store,now:()=>now,collect:async()=>{calls++;return {metrics:{}};}});
  assert.equal(calls,1);
});
test("CAS never overwrites a concurrent manual snapshot",async()=>{
  const store=storage();
  const manual:InfrastructureSnapshot={version:1,metrics:{"VPS.RAM":metric(new Date(+base+1),25)}};
  const result=await refreshInfrastructure({...store,now:()=>base,collect:async()=>{
    await store.compareAndSet(await store.read(),manual);return {metrics:{"Supabase.DB":metric(base)}};
  }});
  assert.deepEqual(result,manual);assert.deepEqual(store.get()?.value,manual);
});
test("expired billing periods remain unknown even with recent observations",()=>{
  const snapshot:InfrastructureSnapshot={version:1,metrics:{"Supabase.LOG":{...metric(base),periodEnd:base.toISOString()}}};
  assert.equal(infrastructureStatus(snapshot,"Supabase","LOG",base).percent,null);
});

test("a completed empty legacy snapshot gets one recovery attempt after the collector fix",async()=>{
  const store=storage();let calls=0;
  const previous:InfrastructureSnapshot={version:1,collectorVersion:2,metrics:{},attemptedAt:base.toISOString(),completedAt:base.toISOString()};
  await store.compareAndSet(null,previous);
  const now=new Date(+base+60_000);
  const io={...store,now:()=>now,collect:async()=>{calls++;return {metrics:{},providers:{Supabase:"not_configured" as const,Cloudinary:"unavailable" as const}};}};
  assert.equal(infrastructureRefreshDue(previous,now),true);
  const result=await refreshInfrastructure(io);
  assert.equal(calls,1);
  assert.equal(result.collectorVersion,INFRASTRUCTURE_COLLECTOR_VERSION);
  assert.deepEqual(result.providers,{Supabase:"not_configured",Cloudinary:"unavailable"});
  await refreshInfrastructure(io);
  assert.equal(calls,1);
  assert.equal(infrastructureRefreshDue({...previous,metrics:{"Supabase.DB":metric(base)}},now),false);
});

test("safe diagnostics survive CAS and the public snapshot without raw provider error bodies",async()=>{
 const store=storage();
 const result=await refreshInfrastructure({...store,now:()=>base,collect:async()=>({metrics:{},checks:{"Cloudinary.principal":"unauthorized"}})});
 assert.deepEqual(infrastructurePublicSnapshot(result)?.checks,{"Cloudinary.principal":"unauthorized"});
});


test("legacy reserve or aggregate credits are hidden without dropping other metrics; the four-hour interval is preserved",()=>{
 const db=metric(base,48);
 const principal={...metric(base,30),unit:"créditos",scope:"Cloudinary principal"};
 for(const scope of ["Cloudinary reserva","Cloudinary reserva (maior utilização entre contas)","Cloudinary principal (maior utilização entre contas)"]){
  const legacy={version:1 as const,collectorVersion:3,attemptedAt:base.toISOString(),completedAt:base.toISOString(),metrics:{"Cloudinary.CRD":{...principal,scope},"Supabase.DB":db},checks:{"Cloudinary.reserva":"ok"}};
  assert.equal(infrastructureStatus(legacy as InfrastructureSnapshot,"Cloudinary","CRD",base).percent,null);
  const parsed=parseInfrastructureSnapshot(legacy)!;
  assert.deepEqual(parsed.metrics,{"Supabase.DB":db});
  assert.deepEqual(parsed.checks,{});
  assert.equal(infrastructureRefreshDue(parsed,new Date(+base+60_000)),false);
  const merged=mergeInfrastructureSnapshots(parsed,{version:1,metrics:{"Cloudinary.CRD":principal}});
  assert.equal(infrastructureStatus(merged,"Cloudinary","CRD",base).percent,30);
 }
 assert.equal(infrastructureStatus(parseInfrastructureSnapshot({version:1,metrics:{"Cloudinary.CRD":principal}}),"Cloudinary","CRD",base).percent,30);
});
