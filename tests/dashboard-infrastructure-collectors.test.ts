import assert from "node:assert/strict";
import test from "node:test";
import { collectCloudinaryCredits, resolveCloudinaryUsageAccounts } from "../lib/dashboard-infrastructure-collectors";
import { mergeInfrastructureSnapshots, type InfrastructureMetric } from "../lib/dashboard-infrastructure";

const config = { CLOUDINARY_CLOUD_NAME:"test_primary", CLOUDINARY_API_KEY:"fake-key", CLOUDINARY_API_SECRET:"fake-secret", CLOUDINARY_CLOUD_NAME_RESERVA:"test_reserve", CLOUDINARY_API_KEY_RESERVA:"reserve-key", CLOUDINARY_API_SECRET_RESERVA:"reserve-secret" };
test("Cloudinary reports the highest proportion, only requesting official usage resources", async () => {
  const accounts=resolveCloudinaryUsageAccounts(new Map(),config);
  const urls:string[]=[];
  const metric=await collectCloudinaryCredits(accounts,async (url,init)=>{
    urls.push(String(url)); assert.equal(init?.method,"GET");assert.equal(init?.redirect,"error");assert.equal(init?.body,undefined);
    assert.equal((init?.headers as Record<string,string>).Authorization,"Basic "+Buffer.from(String(url).includes("test_primary")?"fake-key:fake-secret":"reserve-key:reserve-secret").toString("base64"));
    return Response.json({credits: String(url).includes("test_primary") ? {usage:60,limit:100} : {usage:9,limit:10}});
  });
  assert.deepEqual(urls,["https://api.cloudinary.com/v1_1/test_primary/usage","https://api.cloudinary.com/v1_1/test_reserve/usage"]);
  assert.equal(metric.used,9); assert.equal(metric.limit,10); assert.match(metric.scope,/reserva/); assert.doesNotMatch(JSON.stringify(metric),/test_reserve|reserve-secret/);
});
test("Cloudinary rejects an incomplete reserve, invalid credentials, or unavailable account",async()=>{
  assert.throws(()=>resolveCloudinaryUsageAccounts(new Map(),{...config,CLOUDINARY_API_SECRET_RESERVA:""}),/reserva/);
  assert.throws(()=>resolveCloudinaryUsageAccounts(new Map(),{...config,CLOUDINARY_CLOUD_NAME:"bad/path"}),/principal/);
  const accounts=resolveCloudinaryUsageAccounts(new Map(),config);
  await assert.rejects(collectCloudinaryCredits(accounts,async url=>String(url).includes("primary")?Response.json({credits:{usage:5,limit:10}}):new Response("reserve-secret",{status:401})),{message:"Medição de créditos Cloudinary reserva indisponível."});
  for(const credits of [{usage:"5",limit:10},{usage:5,limit:0},{usage:-1,limit:10},undefined]){
    await assert.rejects(collectCloudinaryCredits(accounts,async()=>Response.json({credits})),/indisponível/);
  }
});
test("Cloudinary settings override environment and single account is supported",async()=>{
  const accounts=resolveCloudinaryUsageAccounts(new Map([["CLOUDINARY_CLOUD_NAME","stored"]]),{...config,CLOUDINARY_CLOUD_NAME_RESERVA:"",CLOUDINARY_API_KEY_RESERVA:"",CLOUDINARY_API_SECRET_RESERVA:""});
  assert.equal(accounts.length,1);assert.equal(accounts[0].cloudName,"stored");
  const result=await collectCloudinaryCredits(accounts,async()=>Response.json({credits:{usage:0,limit:25}}));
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
  const accounts=resolveCloudinaryUsageAccounts(settings,{});
  assert.equal(accounts[0].apiKey,"123456789012345");
  assert.equal(accounts[1].apiKey,"123456789012346");
  settings.set("CLOUDINARY_API_KEY",Number.MAX_SAFE_INTEGER+1);
  assert.throws(()=>resolveCloudinaryUsageAccounts(settings,{}),/principal/);
  settings.set("CLOUDINARY_API_KEY",123456789012345);
  settings.set("CLOUDINARY_API_SECRET",12345);
  assert.throws(()=>resolveCloudinaryUsageAccounts(settings,{}),/principal/);
});
