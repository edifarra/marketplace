import test from "node:test";
import assert from "node:assert/strict";
import { collectVercelInfrastructure } from "../lib/dashboard-vercel-oidc";
import { infrastructureStatus,parseInfrastructureSnapshot,type InfrastructureChecks } from "../lib/dashboard-infrastructure";

const clock=new Date("2026-12-21T13:35:23.491Z"),env={VERCEL:"1",VERCEL_ENV:"production"};
const team="team_A9TQojzKRvDs6VvK1ZAhtc2s";
const specs=[
  ["active-cpu","fluid_cpu_duration",4,2.5811444444444445*3.6e6,{kind:"duration",name:"millisecond"}],
  ["provisioned-memory","fluid_duration",360,20.910200604444444*3.6e15,{kind:"computeTime",name:"byte-millisecond"}],
  ["function-invocations","function_invocations",1_000_000,109279,{kind:"count",name:"invocation"}],
  ["fast-origin-transfer","fast_origin_transfer",10,1.031366417*1e9,{kind:"digitalStorage",name:"byte"}],
  ["fast-data-transfer","fast_data_transfer",100,.685217441*1e9,{kind:"digitalStorage",name:"byte"}]
] as const;
function fixture({failMetric,failExchange,wrongTeam=false,extended=false,wrongUnits=false,modifier,zero=false,badScope=false}:{
  failMetric?:string;failExchange?:number;wrongTeam?:boolean;extended?:boolean;wrongUnits?:boolean;modifier?:unknown;zero?:boolean;badScope?:boolean
}={}){
  const calls:string[]=[];
  const request:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));calls.push(url.pathname);
    assert.equal(url.origin,"https://api.vercel.com");assert.equal(init?.redirect,"error");assert.equal(init?.cache,"no-store");
    const headers=new Headers(init?.headers);
    if(url.pathname==="/login/oauth/token"){
      assert.equal(init?.method,"POST");assert.equal(headers.has("authorization"),false);
      assert.deepEqual(Object.fromEntries(new URLSearchParams(String(init?.body))),{
        grant_type:"urn:ietf:params:oauth:grant-type:token-exchange",
        client_id:"cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp",
        subject_token_type:"urn:ietf:params:oauth:token-type:id_token",
        requested_token_type:"urn:ietf:params:oauth:token-type:access_token",
        team_id_or_slug:team,subject_token:"fake-runtime-identity"
      });
      if(failExchange)return new Response("sensitive exchange error",{status:failExchange});
      return Response.json({access_token:"fake-short-lived-access",expires_in:extended?3600:600,token_type:"Bearer",scope:badScope?"write:project":"read:billing read:project read:team"});
    }
    assert.equal(headers.get("authorization"),"Bearer fake-short-lived-access");
    if(url.pathname==="/v2/teams/"+team){
      assert.equal(init?.method,"GET");
      return Response.json({id:wrongTeam?"other-team":team,billing:{plan:"hobby",hobbyBlockThresholdModifier:modifier?[modifier]:[]}});
    }
    assert.equal(url.searchParams.get("teamId"),team);
    if(url.pathname==="/v1/billing/pricing"){
      assert.equal(init?.method,"GET");
      return Response.json({products:specs.map(([slug,,quantity])=>({slug,included:{quantity:String(quantity),period:"rolling_30_days"}}))});
    }
    assert.equal(url.pathname,"/v1/usage-metrics/query");assert.equal(init?.method,"POST");
    const body=JSON.parse(String(init?.body));
    assert.deepEqual(body,{metric:body.metric,from:"2026-11-21T13:35:23.491Z",to:clock.toISOString(),format:"scalar",views:{total:{groupBy:[]}},userAgent:"vercel-cli.usage"});
    const meter=specs.find(([,id])=>id===body.metric);
    assert.ok(meter);
    if(body.metric===failMetric)return new Response("sensitive usage error",{status:403});
    return Response.json({metric:{unit:wrongUnits&&body.metric==="fast_data_transfer"?{kind:"duration",name:"hour"}:meter[4]},results:{totalValue:zero?0:meter[3]}});
  };
  return {request,calls};
}
const getIdentity=()=>"fake-runtime-identity";
test("OIDC read-only exchange and Hobby allowances reproduce the CLI sample with actual units and limits",async()=>{
  const {request,calls}=fixture(),checks:InfrastructureChecks={};
  const metrics=await collectVercelInfrastructure(env,request,clock,checks,getIdentity);
  assert.equal(calls.length,8);
  assert.equal(metrics["Vercel.TRF"].limit,10);
  assert.equal(metrics["Vercel.FN"].used,109279);
  assert.equal(metrics["Vercel.EXE"].limit,4);
  const snapshot=parseInfrastructureSnapshot({version:1,metrics,checks});
  assert.ok(snapshot);assert.equal(Object.keys(snapshot.checks!).length,8);
  assert.deepEqual(["TRF","FN","EXE"].map(id=>infrastructureStatus(snapshot,"Vercel",id,clock).percent),[10,11,65]);
  assert.doesNotMatch(JSON.stringify(snapshot),/fake-runtime|fake-short-lived/);
});
test("not in production and legacy PAT never exchange or fetch",async()=>{
  const {request,calls}=fixture();
  for(const e of [{},{VERCEL:"1",VERCEL_ENV:"preview"},{DASHBOARD_VERCEL_TOKEN:"legacy"}]){
    assert.deepEqual(await collectVercelInfrastructure(e,request,clock,{},()=>{throw new Error("not expected");}),{});
  }
  assert.equal(calls.length,0);
});
test("forbidden exchange, extra scopes, extended expiry and missing runtime identity fail closed",async()=>{
  for(const options of [{failExchange:403},{extended:true},{badScope:true}]){
    const {request,calls}=fixture(options),checks:InfrastructureChecks={};
    assert.deepEqual(await collectVercelInfrastructure(env,request,clock,checks,getIdentity),{});
    assert.equal(calls.length,1);assert.equal(checks["Vercel.oidc"],options.failExchange?"forbidden":"invalid_response");
    assert.doesNotMatch(JSON.stringify(checks),/sensitive|fake/);
  }
  const {request,calls}=fixture(),checks:InfrastructureChecks={};
  assert.deepEqual(await collectVercelInfrastructure(env,request,clock,checks,()=>{throw new Error("secret");}),{});
  assert.equal(calls.length,0);assert.equal(checks["Vercel.oidc"],"not_configured");
});
test("partial failures preserve independent meters and cannot imply a false greatest percentage",async()=>{
  for(const options of [{failMetric:"fast_origin_transfer"},{wrongUnits:true}]){
    const {request}=fixture(options),checks:InfrastructureChecks={};
    const result=await collectVercelInfrastructure(env,request,clock,checks,getIdentity);
    assert.deepEqual(Object.keys(result),["Vercel.FN","Vercel.EXE"]);
    assert.equal(checks[options.failMetric?"Vercel.fast-origin-transfer":"Vercel.fast-data-transfer"],options.failMetric?"forbidden":"invalid_response");
  }
  const {request,calls}=fixture({wrongTeam:true});
  assert.deepEqual(await collectVercelInfrastructure(env,request,clock,{},getIdentity),{});
  assert.equal(calls.length,3);
});
test("verified active allowance modifier changes denominator; explicit zero remains measurable",async()=>{
  const {request}=fixture({zero:true,modifier:{multiplier:2,startsAt:+clock-1000,expiresAt:+clock+1000}});
  const result=await collectVercelInfrastructure(env,request,clock,{},getIdentity);
  assert.deepEqual(Object.values(result).map(m=>m.used),[0,0,0]);
  assert.equal(result["Vercel.FN"].limit,2_000_000);
});
