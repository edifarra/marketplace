import { CLOUDINARY_PRIMARY_SCOPE, type InfrastructureMetric, type InfrastructureChecks, type InfrastructureCheckCode } from "./dashboard-infrastructure";

// The reserve credentials are for upload failover, not usage monitoring.
export const CLOUDINARY_USAGE_KEYS = ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"] as const;
type UsageAccount = { cloudName: string; apiKey: string; apiSecret: string };

export function resolveCloudinaryUsageAccount(settings: ReadonlyMap<string, unknown>, env: Record<string,string|undefined>): UsageAccount {
  const value = (key: string) => {
    const stored = settings.get(key);
    // JSONB settings may contain a numeric API key. Never round an unsafe
    // integer or convert numeric secrets or cloud names into text.
    const numericKey = key === "CLOUDINARY_API_KEY" && typeof stored === "number" && Number.isSafeInteger(stored) && stored > 0;
    return (typeof stored === "string" ? stored : numericKey ? String(stored) : "") || env[key] || "";
  };
  const [cloudName,apiKey,apiSecret] = CLOUDINARY_USAGE_KEYS.map(value);
  if (!/^[a-zA-Z0-9_-]+$/.test(cloudName) || !apiKey || !apiSecret) throw new Error("Configuração Cloudinary principal incompleta ou inválida.");
  return {cloudName,apiKey,apiSecret};
}

export function infrastructureHttpCode(status:number):InfrastructureCheckCode {
  return status===401?"unauthorized":status===403?"forbidden":status===429?"rate_limited":"http_error";
}
export async function collectCloudinaryCredits(account: UsageAccount, request: typeof fetch = fetch, checks:InfrastructureChecks={}): Promise<InfrastructureMetric> {
  const check="Cloudinary.principal";
  const unavailable=(code:InfrastructureCheckCode):never=>{
    checks[check]=code;
    throw new Error("Medição de créditos Cloudinary principal indisponível.");
  };
  if (!/^[a-zA-Z0-9_-]+$/.test(account.cloudName) || !account.apiKey || !account.apiSecret) return unavailable("invalid_config");
  let response:Response;
  try {
    response=await request("https://api.cloudinary.com/v1_1/" + account.cloudName + "/usage", {
      method: "GET",
      headers: {Authorization: "Basic " + Buffer.from(account.apiKey+":"+account.apiSecret).toString("base64")},
      redirect: "error",cache: "no-store",signal: AbortSignal.timeout(15000)
    });
  }catch{return unavailable("network_error");}
  if(!response.ok)return unavailable(infrastructureHttpCode(response.status));
  try{
    const credits=(await response.json())?.credits;
    if(!Number.isFinite(credits?.usage)||credits.usage<0||!Number.isFinite(credits?.limit)||credits.limit<=0)throw new Error("Formato");
    checks[check]="ok";
    return {used:credits.usage,limit:credits.limit,unit:"créditos",scope:CLOUDINARY_PRIMARY_SCOPE,observedAt:new Date().toISOString()};
  }catch{return unavailable("invalid_response");}
}
