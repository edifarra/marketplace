import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import test from "node:test";

function load(file: string, mocks: Record<string, unknown>, env: Record<string, string> = {}) {
  const module = { exports: {} as any };
  const source = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022
  } }).outputText;
  runInNewContext(source, { module, exports: module.exports, Headers, process: { env },
    require: (name: string) => { if (!(name in mocks)) throw new Error(`Unexpected import ${name}`); return mocks[name]; }
  });
  return module.exports;
}

test("force and forged dashboard header cannot authorize the product loading route", async () => {
  for (const pathname of ["/api/pipeline/products", "/api/pipeline/run"]) {
    const proxy = load("proxy.ts", {
      "next/server": { NextResponse: { next: (options: unknown) => options } },
      "@/lib/auth-session": { AUTH_COOKIE_NAME: "auth", verifySessionToken: async () => null }
    });
    const passed = await proxy.proxy({ nextUrl: { pathname }, cookies: { get: () => undefined },
      headers: new Headers({ "x-dashboard-authenticated": "1" }) });
    assert.equal(passed.request.headers.has("x-dashboard-authenticated"), false);
  }
  for (const secret of [undefined, "configured"]) {
    const route = load("app/api/pipeline/products/route.ts", {
      "next/server": { NextResponse: { json: (body: unknown, options: any) => ({ body, ...options }) } },
      "@/lib/dashboard-product-load": { runProductLoadStage: () => { throw new Error("must not run"); } },
      "@/lib/supabase-admin": { supabaseAdmin: () => { throw new Error("must not write"); } }
    }, secret ? { CRON_SECRET: secret } : {});
    const response = await route.GET({ headers: new Headers(), nextUrl: new URL("https://example.test/api/pipeline/products?force=1") });
    assert.equal(response.status, 401);
  }
});

const importId="11111111-1111-4111-8111-111111111111";
function pipelineHarness(failed=0) {
  const calls:string[]=[];
  const response=(body:unknown,options?:{status?:number})=>({body,status:options?.status??200});
  const result={totalFound:1,totalValid:1,totalTransferable:1,totalMoved:failed?0:1,totalCopied:0,totalFailed:failed};
  const db={from:(table:string)=>{
    const q:any={
      insert:(row:any)=>{calls.push("insert:"+row.stage);return q;},
      select:()=>q,single:()=>q,
      update:(row:any)=>{calls.push("update:"+row.stage+":"+row.status);return q;},
      eq:()=>q,upsert:()=>q,
      in:async()=>({data:[{key:"CARREGAMENTO_PRODUTOS_AUTOMATICO",value:"SIM"},{key:"ENVIAR_PRODUTOS_AUTOMATICO",value:"SIM"}]}),
      throwOnError:async()=>({data:{id:"drive-run"}})
    };
    return q;
  }};
  const route=load("app/api/pipeline/run/route.ts",{
    "next/server":{NextResponse:{json:response}},
    "@/lib/google-drive":{buildDriveCompletionMessage:()=>failed?"Google Drive concluido com 1 falha(s).":"Concluido",hasGoogleDriveConfig:async()=>true,collectDriveImages:async()=>{calls.push("collect");return result;}},
    "@/lib/google-drive-config":{getGoogleDriveSettings:async()=>({intervalMinutes:60})},
    "@/lib/supabase-admin":{supabaseAdmin:()=>db},
    "@/lib/dashboard-product-load":{runProductLoadStage:async(_db:unknown,id:string)=>{calls.push("import:"+id);return response({ok:true});}},
    "@/lib/product-loader":{loadProductsFromDriveImages:async()=>{calls.push("auto-load");}},
    "@/lib/product-sender":{sendPendingProductsToConfiguredTarget:async()=>{calls.push("send");}},
    "@/lib/price-processor":{processPendingProductPrices:async()=>{calls.push("price");}}
  },{CRON_SECRET:"secret"});
  return {calls,route};
}
const request=(query:string,auth:Record<string,string>,method="POST")=>({headers:new Headers(auth),nextUrl:new URL("https://example.test/api/pipeline/run?"+query),method});
test("combined import requires dashboard POST and never allows technical cron authentication into the new mode",async()=>{
  const {calls,route}=pipelineHarness();
  const query="force=1&import=1&importId="+importId;
  assert.equal((await route.POST(request(query,{"x-cron-secret":"secret"}))).status,401);
  assert.equal((await route.GET(request(query,{"x-dashboard-authenticated":"1"},"GET"))).status,401);
  assert.equal((await route.POST(request("force=1&import=1",{"x-dashboard-authenticated":"1"}))).status,401);
  assert.deepEqual(calls,[]);
});
test("combined import collects, records completion, then loads once and never sends",async()=>{
  const {calls,route}=pipelineHarness();
  const result=await route.POST(request("force=1&import=1&importId="+importId,{"x-dashboard-authenticated":"1"}));
  assert.equal(result.status,200);
  assert.deepEqual(calls,["insert:drive_collect","collect","update:drive_collect:done","import:"+importId]);
});
test("combined import stops on Drive failure and existing technical workflow retains configured automatic stages",async()=>{
  const failure=pipelineHarness(1);
  assert.equal((await failure.route.POST(request("force=1&import=1&importId="+importId,{"x-dashboard-authenticated":"1"}))).status,500);
  assert.deepEqual(failure.calls,["insert:drive_collect","collect","update:drive_collect:failed"]);
  const legacy=pipelineHarness();
  assert.equal((await legacy.route.POST(request("force=1",{"x-cron-secret":"secret"}))).status,200);
  assert.deepEqual(legacy.calls,["insert:drive_collect","collect","auto-load","price","send","update:drive_collect:done"]);
});
