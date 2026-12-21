import assert from "node:assert/strict";
import test from "node:test";
import { CLOUDINARY_USAGE_KEYS, collectCloudinaryCredits, resolveCloudinaryUsageAccount } from "../lib/dashboard-infrastructure-collectors";
import { mergeInfrastructureSnapshots, type InfrastructureMetric, type InfrastructureChecks } from "../lib/dashboard-infrastructure";

const config = { CLOUDINARY_CLOUD_NAME:"test_primary", CLOUDINARY_API_KEY:"fake-key", CLOUDINARY_API_SECRET:"fake-secret", CLOUDINARY_CLOUD_NAME_RESERVA:"test_reserve", CLOUDINARY_API_KEY_RESERVA:"reserve-key", CLOUDINARY_API_SECRET_RESERVA:"reserve-secret" };
test("Cloudinary measures only the principal account, even with a fully configured reserve", async () => {
  assert.deepEqual(CLOUDINARY_USAGE_KEYS,["CLOUDINARY_CLOUD_NAME","CLOUDINARY_API_KEY","CLOUDINARY_API_SECRET"]);
  const account=resolveCloudinaryUsageAccount(new Map(),config);
  const urls:string[]=[];
  const checks:InfrastructureChecks={};
  const metric=await collectCloudinaryCredits(account,async (url,init)=>{
    urls.push(String(url)); assert.equal(init?.method,"GET");assert.equal(init?.redirect,"error");assert.equal(init?.body,undefined);
    assert.equal((init?.headers as Record<string,string>).Authorization,"Basic "+Buffer.from("fake-key:fake-secret").toString("base64"));
    return Response.json({credits:{usage:60,limit:100}});
  },checks);
  assert.deepEqual(urls,["https://api.cloudinary.com/v1_1/test_primary/usage"]);
  assert.equal(metric.used,60); assert.equal(metric.limit,100); assert.equal(metric.scope,"Cloudinary principal");
  assert.deepEqual(checks,{"Cloudinary.principal":"ok"});
  assert.doesNotMatch(JSON.stringify(metric),/test_primary|test_reserve|fake-secret|reserve-secret/);
});
test("Cloudinary ignores incomplete and invalid reserve configuration; primary still must be valid",async()=>{
  const expected={cloudName:"test_primary",apiKey:"fake-key",apiSecret:"fake-secret"};
  assert.deepEqual(resolveCloudinaryUsageAccount(new Map(),{...config,CLOUDINARY_API_SECRET_RESERVA:""}),expected);
  assert.deepEqual(resolveCloudinaryUsageAccount(new Map([["CLOUDINARY_API_SECRET_RESERVA",12345]]),{...config,CLOUDINARY_CLOUD_NAME_RESERVA:"bad/path"}),expected);
  assert.throws(()=>resolveCloudinaryUsageAccount(new Map(),{...config,CLOUDINARY_CLOUD_NAME:"bad/path"}),/principal/);
  assert.throws(()=>resolveCloudinaryUsageAccount(new Map(),{...config,CLOUDINARY_API_SECRET:""}),/principal/);
  const account=resolveCloudinaryUsageAccount(new Map(),config);
  for(const credits of [{usage:"5",limit:10},{usage:5,limit:0},{usage:-1,limit:10},undefined]){
    await assert.rejects(collectCloudinaryCredits(account,async()=>Response.json({credits})),/indisponível/);
  }
});
test("Cloudinary settings override environment and zero measured credits is supported",async()=>{
  const account=resolveCloudinaryUsageAccount(new Map([["CLOUDINARY_CLOUD_NAME","stored"]]),config);
  assert.equal(account.cloudName,"stored");
  const result=await collectCloudinaryCredits(account,async()=>Response.json({credits:{usage:0,limit:25}}));
  assert.equal(result.used,0);assert.equal(result.scope,"Cloudinary principal");
});
test("Partial snapshot keeps other and newer metrics; equal timestamps do not replace",()=>{
  const a:InfrastructureMetric={used:1,limit:10,unit:"bytes",scope:"test",observedAt:"2026-12-20T12:00:00.000Z"};
  const b={...a,used:5,observedAt:"2026-12-20T13:00:00.000Z"};
  const previous={version:1 as const,metrics:{"VPS.SSD":b,"Supabase.DB":a}};
  const result=mergeInfrastructureSnapshots(previous,{version:1,metrics:{"VPS.SSD":a,"Supabase.DB":{...a,used:9},"VPS.CPU":b}});
  assert.deepEqual(result.metrics,{"VPS.SSD":b,"Supabase.DB":a,"VPS.CPU":b});
  assert.deepEqual(mergeInfrastructureSnapshots(previous,{version:1,metrics:{"Supabase.DB":b}}).metrics["Supabase.DB"],b);
});

test("numeric Cloudinary API keys from JSONB are normalized without accepting lossy integers or numeric secrets",()=>{
  const settings=new Map<string,unknown>(Object.entries({...config,CLOUDINARY_API_KEY:123456789012345,CLOUDINARY_API_KEY_RESERVA:123456789012346}));
  const account=resolveCloudinaryUsageAccount(settings,{});
  assert.equal(account.apiKey,"123456789012345");
  settings.set("CLOUDINARY_API_KEY",Number.MAX_SAFE_INTEGER+1);
  assert.throws(()=>resolveCloudinaryUsageAccount(settings,{}),/principal/);
  settings.set("CLOUDINARY_API_KEY",123456789012345);
  settings.set("CLOUDINARY_API_SECRET",12345);
  assert.throws(()=>resolveCloudinaryUsageAccount(settings,{}),/principal/);
});

test("Cloudinary primary failure reports a safe error without attempting the reserve",async()=>{
 const account=resolveCloudinaryUsageAccount(new Map(),config);
 const checks:InfrastructureChecks={};
 const called:string[]=[];
 await assert.rejects(collectCloudinaryCredits(account,async url=>{
  called.push(String(url));
  return new Response("secret response",{status:401});
 },checks),/principal/);
 assert.deepEqual(called,["https://api.cloudinary.com/v1_1/test_primary/usage"]);
 assert.deepEqual(checks,{"Cloudinary.principal":"unauthorized"});
});
