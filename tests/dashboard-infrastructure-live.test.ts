import test from "node:test";
import assert from "node:assert/strict";
import { collectInfrastructure,collectSupabaseInfrastructure,collectVercelInfrastructure,parseVercelCharges,parseVpsMeasurement } from "../lib/dashboard-infrastructure-live";
const now=new Date("2026-12-20T20:15:00Z"),ref="ukfefrdaivqzxeeknmqr",slug="test-org";
const env={NEXT_PUBLIC_SUPABASE_URL:`https://${ref}.supabase.co`,DASHBOARD_SUPABASE_TOKEN:"fake-token"};
const start="2026-12-01T00:00:00Z",end="2027-01-01T00:00:00Z";
function sbFixture(missingCached=false){
  const urls:string[]=[];
  const fetcher:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));urls.push(url.pathname);assert.equal(url.origin,"https://api.supabase.com");assert.equal(init?.redirect,"error");
    assert.equal((init?.headers as Record<string,string>).Authorization,"Bearer fake-token");
    if(url.pathname===`/v1/projects/${ref}`)return Response.json({id:ref,organization_slug:slug});
    if(url.pathname.endsWith("billing/subscription"))return Response.json({data:{id:slug,attributes:{plan:{id:"free"},billing_cycle:{start,end},rates:[]}}});
    if(url.pathname.endsWith("/database/query")){
      assert.deepEqual(JSON.parse(String(init?.body)),{query:"select pg_database_size(current_database())::bigint as db_bytes",read_only:true});return Response.json([{db_bytes:456453267}]);
    }
    assert.equal(url.searchParams.get("project_refs"),null);assert.equal(url.searchParams.get("start_at"),new Date(start).toISOString());assert.equal(url.searchParams.get("end_at"),now.toISOString());
    const id=url.pathname.split("/").at(-1);
    return Response.json({data:{id,attributes:{start_at:start,end_at:"2026-12-20T21:00:00Z",aggregation:"sum",summary:id==="logs_ingested"?{quantity:350_000_000}:{quantity:5_100_000_000,variants:[{variant:"uncached",quantity:5_000_000_000},...(!missingCached?[{variant:"cached",quantity:100_000_000}]:[])]}}}});
  };
  return {urls,fetcher};
}
test("Supabase compares actual DB and organization billing-window log/egress with separate quotas",async()=>{
  const {urls,fetcher}=sbFixture();
  const data=await collectSupabaseInfrastructure(env,fetcher,now);
  assert.equal(data["Supabase.DB"].used,456453267);assert.equal(data["Supabase.DB"].limit,500_000_000);
  assert.equal(data["Supabase.LOG"].used,350_000_000);assert.equal(data["Supabase.LOG"].limit,1_000_000_000);
  assert.equal(data["Supabase.EGR"].used,5_000_000_000);assert.equal(data["Supabase.EGR"].limit,5_000_000_000);
  assert.equal(urls.length,5);assert.ok(urls.every(url=>!url.includes("logs_queried")));
  assert.equal(JSON.stringify(data).includes("fake-token"),false);
  const incomplete=await collectSupabaseInfrastructure(env,sbFixture(true).fetcher,now);
  assert.equal(incomplete["Supabase.EGR"],undefined);
});
test("missing credentials never call Supabase/Vercel; unsupported billing never creates false zeros",async()=>{
  const unexpected:typeof fetch=async()=>{throw new Error("not expected");};
  assert.deepEqual(await collectSupabaseInfrastructure({},unexpected,now),{});
  assert.deepEqual(await collectVercelInfrastructure({},unexpected,now),{});
  assert.deepEqual(parseVercelCharges("",now,new Date("2026-11-20"),now),{});
});
test("Vercel FOCUS aggregates team usage and compares distinct transfer and execution quotas; absent meter stays gray",async()=>{
  const team="team_A9TQojzKRvDs6VvK1ZAhtc2s";
  const from=new Date("2026-11-20T08:00:00Z"),to=new Date("2026-12-20T08:00:00Z");
  const record=(ChargeDescription:string,ConsumedQuantity:string,ConsumedUnit:string)=>JSON.stringify({ChargeCategory:"Usage",ChargeDescription,ConsumedQuantity,ConsumedUnit,SubAccountId:team,ChargePeriodStart:"2026-12-19T08:00:00Z",ChargePeriodEnd:to.toISOString()});
  const rows=[
    record("Fast Data Transfer","10","GB"),record("Fast Origin Transfer","3","GB"),record("Function Invocations","12345","Invocations"),record("Fluid Active CPU","2","Hours"),record("Fluid Provisioned Memory","90","GB-hours")
  ];
  const metrics=parseVercelCharges(rows.join("\n"),now,from,to);
  assert.equal(metrics["Vercel.TRF"].used,3);assert.equal(metrics["Vercel.FN"].used,12345);assert.equal(metrics["Vercel.EXE"].used,2);
  assert.equal(parseVercelCharges(rows.slice(0,-1).join("\n"),now,from,to)["Vercel.EXE"],undefined);
  const requests:string[]=[];
  const live=await collectVercelInfrastructure({DASHBOARD_VERCEL_TOKEN:"fake"},async input=>{
    const url=new URL(String(input));requests.push(url.pathname);
    assert.equal(url.origin,"https://api.vercel.com");
    if(url.pathname.startsWith("/v2/teams"))return Response.json({id:team,billing:{plan:"hobby"}});
    assert.equal(url.searchParams.get("from"),from.toISOString());assert.equal(url.searchParams.get("to"),to.toISOString());return new Response(rows.join("\n"));
  },now);
  assert.deepEqual(live,metrics);assert.equal(requests.length,2);
});
test("VPS accepts only bounded numeric CPU, RAM and disk observations; rejects impossible usage",()=>{
  const result=parseVpsMeasurement({SSD:{used:90,limit:100},RAM:{used:20,limit:100},CPU:{used:120,limit:100},secret:"forbidden"},now);
  assert.equal(result["VPS.SSD"].used,90);assert.equal(result["VPS.RAM"].used,20);assert.equal(result["VPS.CPU"],undefined);assert.doesNotMatch(JSON.stringify(result),/secret|forbidden/);
});

test("collection differentiates missing config from a failed provider without exposing errors",async()=>{
  const db={from:()=>({select:()=>({in:async()=>({data:null,error:{message:"sensitive-provider-error"}})})})} as unknown as Parameters<typeof collectInfrastructure>[0];
  assert.deepEqual(await collectInfrastructure(db,{}),{metrics:{},providers:{Supabase:"not_configured",Vercel:"not_configured",VPS:"not_configured",Cloudinary:"unavailable"}});
});
