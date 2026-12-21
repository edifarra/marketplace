import test from "node:test";
import assert from "node:assert/strict";
import { collectInfrastructure,collectSupabaseInfrastructure,parseVpsMeasurement } from "../lib/dashboard-infrastructure-live";
const now=new Date("2026-12-20T20:15:00Z"),ref="ukfefrdaivqzxeeknmqr",slug="test-org";
const env={NEXT_PUBLIC_SUPABASE_URL:`https://${ref}.supabase.co`,DASHBOARD_SUPABASE_TOKEN:"fake-token",DASHBOARD_SUPABASE_BILLING_TOKEN:"fake-billing-token"};
const start="2026-12-01T00:00:00Z",end="2027-01-01T00:00:00Z";
function sbFixture(missingCached=false){
  const urls:string[]=[];
  const fetcher:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));urls.push(url.pathname);assert.equal(url.origin,"https://api.supabase.com");assert.equal(init?.redirect,"error");
    assert.equal((init?.headers as Record<string,string>).Authorization,url.pathname.startsWith("/v2/organizations/")?"Bearer fake-billing-token":"Bearer fake-token");
    if(url.pathname===`/v1/projects/${ref}`)return Response.json({id:ref,organization_slug:slug});
    if(url.pathname.endsWith("billing/subscription"))return Response.json({data:{id:slug,attributes:{plan:{id:"free"},billing_cycle:{start,end},rates:[]}}});
    if(url.pathname.endsWith("/database/query/read-only")){
      assert.deepEqual(JSON.parse(String(init?.body)),{query:"select pg_catalog.sum(pg_catalog.pg_database_size(datname))::bigint as db_bytes from pg_catalog.pg_database"});return Response.json([{db_bytes:472398645}]);
    }
    assert.equal(url.searchParams.get("project_refs"),null);assert.equal(url.searchParams.get("start_at"),new Date(start).toISOString());assert.equal(url.searchParams.get("end_at"),now.toISOString());
    const id=url.pathname.split("/").at(-1);
    return Response.json({data:{id,attributes:{start_at:start,end_at:"2026-12-20T21:00:00Z",aggregation:"sum",summary:id==="logs_ingested"?{quantity:350_000_000}:{quantity:5_100_000_000,variants:[{variant:"uncached",quantity:5_000_000_000},...(!missingCached?[{variant:"cached",quantity:100_000_000}]:[])]}}}});
  };
  return {urls,fetcher};
}
test("Supabase compares total instance database size and organization billing-window log/egress with separate quotas",async()=>{
  const {urls,fetcher}=sbFixture();
  const data=await collectSupabaseInfrastructure(env,fetcher,now);
  assert.equal(data["Supabase.DB"].used,457125011+7520783+7752851);assert.equal(data["Supabase.DB"].limit,500_000_000);
  assert.match(data["Supabase.DB"].scope,/todos os bancos da instância/);
  assert.equal(Math.round(data["Supabase.DB"].used/data["Supabase.DB"].limit*100),94);
  assert.equal(data["Supabase.LOG"].used,350_000_000);assert.equal(data["Supabase.LOG"].limit,1_000_000_000);
  assert.equal(data["Supabase.EGR"].used,5_000_000_000);assert.equal(data["Supabase.EGR"].limit,5_000_000_000);
  assert.equal(urls.length,5);assert.ok(urls.every(url=>!url.includes("logs_queried")));
  assert.equal(JSON.stringify(data).includes("fake-token"),false);
  const incomplete=await collectSupabaseInfrastructure(env,sbFixture(true).fetcher,now);
  assert.equal(incomplete["Supabase.EGR"],undefined);
});
test("missing credentials never call Supabase",async()=>{
  const unexpected:typeof fetch=async()=>{throw new Error("not expected");};
  assert.deepEqual(await collectSupabaseInfrastructure({},unexpected,now),{});
});
test("VPS accepts only bounded numeric CPU, RAM and disk observations; rejects impossible usage",()=>{
  const result=parseVpsMeasurement({SSD:{used:90,limit:100},RAM:{used:20,limit:100},CPU:{used:120,limit:100},secret:"forbidden"},now);
  assert.equal(result["VPS.SSD"].used,90);assert.equal(result["VPS.RAM"].used,20);assert.equal(result["VPS.CPU"],undefined);assert.doesNotMatch(JSON.stringify(result),/secret|forbidden/);
});

test("collection differentiates missing config from a failed provider without exposing errors",async()=>{
  const db={from:()=>({select:()=>({in:async()=>({data:null,error:{message:"sensitive-provider-error"}})})})} as unknown as Parameters<typeof collectInfrastructure>[0];
  assert.deepEqual(await collectInfrastructure(db,{}),{metrics:{},providers:{Supabase:"not_configured",Vercel:"not_configured",VPS:"not_configured",Cloudinary:"unavailable"},checks:{"Cloudinary.config":"invalid_config"}});
});

test("separate scoped project and billing tokens are never interchangeable; HTTP errors are sanitized",async()=>{
 const checks:import("../lib/dashboard-infrastructure").InfrastructureChecks={};
 const {fetcher}=sbFixture();
 const result=await collectSupabaseInfrastructure(env,async(input,init)=>{
  const url=new URL(String(input));
  if(url.pathname.endsWith("/usage/meters/logs_ingested"))return new Response("private provider error",{status:403});
  return fetcher(input,init);
 },now,checks);
 assert.equal(result["Supabase.LOG"],undefined);
 assert.equal(result["Supabase.DB"].used,472398645);
 assert.equal(checks["Supabase.LOG"],"forbidden");
 assert.equal(checks["Supabase.billing"],"ok");
 assert.doesNotMatch(JSON.stringify(checks),/private provider error|fake-token/);
 const missing:typeof checks={};
 assert.deepEqual(await collectSupabaseInfrastructure({...env,DASHBOARD_SUPABASE_BILLING_TOKEN:undefined},()=>{throw new Error("must not call")},now,missing),{});
 assert.equal(missing["Supabase.billing"],"not_configured");
});

test("live Cloudinary collection reads only principal settings and makes one primary utilization call",async(t)=>{
  const requested:string[][]=[];
  const requests:string[]=[];
  const db={from:(table:string)=>{
    assert.equal(table,"settings");
    return {select:()=>({in:async(key:string,keys:string[])=>{
      assert.equal(key,"key");requested.push(keys);
      return {data:[
        {key:"CLOUDINARY_CLOUD_NAME",value:"test_primary"},
        {key:"CLOUDINARY_API_KEY",value:"fake-key"},
        {key:"CLOUDINARY_API_SECRET",value:"fake-secret"}
      ],error:null};
    }})};
  }} as unknown as Parameters<typeof collectInfrastructure>[0];
  t.mock.method(globalThis,"fetch",async(url:unknown)=>{
    requests.push(String(url));
    return Response.json({credits:{usage:4.2,limit:25}});
  });
  const result=await collectInfrastructure(db,{CLOUDINARY_CLOUD_NAME_RESERVA:"test_reserve",CLOUDINARY_API_KEY_RESERVA:"reserve-key",CLOUDINARY_API_SECRET_RESERVA:"reserve-secret"});
  assert.deepEqual(requested,[["CLOUDINARY_CLOUD_NAME","CLOUDINARY_API_KEY","CLOUDINARY_API_SECRET"]]);
  assert.deepEqual(requests,["https://api.cloudinary.com/v1_1/test_primary/usage"]);
  assert.equal(result.providers?.Cloudinary,"ok");
  assert.equal(result.metrics["Cloudinary.CRD"].used,4.2);
  assert.equal(result.metrics["Cloudinary.CRD"].scope,"Cloudinary principal");
  assert.deepEqual(result.checks,{"Cloudinary.config":"ok","Cloudinary.principal":"ok"});
});

test("Supabase recovers DB independently after billing 403, and reads usage with the restricted organization token",async()=>{
  const checks:import("../lib/dashboard-infrastructure").InfrastructureChecks={};
  const clock=new Date("2026-12-21T13:15:00Z");
  const scoped={...env,DASHBOARD_SUPABASE_ORG_READ_TOKEN:"fake-org-token",DASHBOARD_SUPABASE_FREE_CYCLE_DAY:"21"};
  const requests:string[]=[];
  const read:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));requests.push(url.pathname);
    const auth=(init?.headers as Record<string,string>).Authorization;
    if(url.pathname===`/v1/projects/${ref}`){assert.equal(auth,"Bearer fake-token");return Response.json({id:ref,organization_slug:slug});}
    if(url.pathname===`/v1/organizations/${slug}`){assert.equal(auth,"Bearer fake-org-token");return Response.json({id:slug,plan:"free"});}
    if(url.pathname.endsWith("/billing/subscription")){assert.equal(auth,"Bearer fake-billing-token");return new Response("private provider error",{status:403});}
    if(url.pathname.endsWith("/database/query/read-only")){assert.equal(auth,"Bearer fake-token");return Response.json([{db_bytes:"472000000"}]);}
    assert.equal(auth,"Bearer fake-org-token");
    assert.equal(url.searchParams.get("start_at"),"2026-12-21T00:00:00.000Z");
    assert.equal(url.searchParams.get("end_at"),clock.toISOString());
    const id=url.pathname.split("/").at(-1);
    return Response.json({data:{id,attributes:{start_at:"2026-12-21T00:00:00Z",end_at:"2026-12-21T14:00:00Z",aggregation:"sum",summary:id==="logs_ingested"?{quantity:6000000}:{quantity:78000000,variants:[{variant:"uncached",quantity:78000000}]}}}});
  };
  const result=await collectSupabaseInfrastructure(scoped,read,clock,checks);
  assert.equal(checks["Supabase.billing"],"forbidden");
  assert.equal(checks["Supabase.organization"],"ok");
  assert.equal(checks["Supabase.LOG"],"ok");
  assert.equal(checks["Supabase.EGR"],"ok");
  assert.equal(result["Supabase.DB"].used,472000000);
  assert.equal(result["Supabase.LOG"].used,6000000);
  assert.equal(result["Supabase.EGR"].used,78000000);
  assert.equal(result["Supabase.LOG"].periodEnd,"2027-01-21T00:00:00.000Z");
  assert.match(result["Supabase.EGR"].scope,/datas UTC/);
  assert.equal(requests.length,6);
  assert.doesNotMatch(JSON.stringify({checks,result}),/private provider error|fake-org-token/);
  requests.length=0;
  const noAnchor=await collectSupabaseInfrastructure({...scoped,DASHBOARD_SUPABASE_FREE_CYCLE_DAY:undefined},read,clock);
  assert.deepEqual(Object.keys(noAnchor),["Supabase.DB"]);
  assert.equal(requests.length,4);
  requests.length=0;
  const wrongOrg=await collectSupabaseInfrastructure(scoped,async(input,init)=>{
    if(new URL(String(input)).pathname===`/v1/organizations/${slug}`)return Response.json({id:"other-org",plan:"free"});
    return read(input,init);
  },clock);
  assert.deepEqual(wrongOrg,{});
});

test("a failed full-instance database measurement is not replaced by a partial estimate",async()=>{
  const {fetcher}=sbFixture(),checks:import("../lib/dashboard-infrastructure").InfrastructureChecks={};
  const result=await collectSupabaseInfrastructure(env,async(input,init)=>{
    if(new URL(String(input)).pathname.endsWith("/database/query/read-only"))return new Response("provider permission error",{status:403});
    return fetcher(input,init);
  },now,checks);
  assert.equal(result["Supabase.DB"],undefined);
  assert.equal(checks["Supabase.database"],"forbidden");
  assert.equal(result["Supabase.LOG"].used,350_000_000);
  assert.equal(result["Supabase.EGR"].used,5_000_000_000);
});
