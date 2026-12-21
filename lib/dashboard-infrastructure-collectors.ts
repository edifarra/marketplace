import type { InfrastructureMetric } from "./dashboard-infrastructure";

const primaryKeys = ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"] as const;
const reserveKeys = primaryKeys.map(key => key + "_RESERVA");
export const CLOUDINARY_USAGE_KEYS = [...primaryKeys, ...reserveKeys];
type UsageAccount = { cloudName: string; apiKey: string; apiSecret: string; label: string };

export function resolveCloudinaryUsageAccounts(settings: ReadonlyMap<string, unknown>, env: Record<string,string|undefined>): UsageAccount[] {
  const value = (key: string) => {
    const stored = settings.get(key);
    // JSONB settings also contain numeric Cloudinary API keys. Do not
    // round an unsafe integer or convert a secret/cloud name from a number.
    const numericKey = (key === "CLOUDINARY_API_KEY" || key === "CLOUDINARY_API_KEY_RESERVA") &&
      typeof stored === "number" && Number.isSafeInteger(stored) && stored > 0;
    return (typeof stored === "string" ? stored : numericKey ? String(stored) : "") || env[key] || "";
  };
  const accounts: UsageAccount[] = [];
  for (const [keys,label,required] of [[primaryKeys,"principal",true],[reserveKeys,"reserva",false]] as const) {
    const [cloudName,apiKey,apiSecret] = keys.map(value);
    if (!required && !cloudName && !apiKey && !apiSecret) continue;
    if (!/^[a-zA-Z0-9_-]+$/.test(cloudName) || !apiKey || !apiSecret) throw new Error("Configuração Cloudinary " + label + " incompleta ou inválida.");
    accounts.push({cloudName,apiKey,apiSecret,label});
  }
  return accounts;
}

export async function collectCloudinaryCredits(accounts: UsageAccount[], request: typeof fetch = fetch): Promise<InfrastructureMetric> {
  if (!accounts.length) throw new Error("Nenhuma conta Cloudinary configurada.");
  const measurements: InfrastructureMetric[] = [];
  for (const account of accounts) {
    if (!/^[a-zA-Z0-9_-]+$/.test(account.cloudName)) throw new Error("Identificação Cloudinary inválida.");
    try {
      const response = await request("https://api.cloudinary.com/v1_1/" + account.cloudName + "/usage", {
        method: "GET",
        headers: {Authorization: "Basic " + Buffer.from(account.apiKey+":"+account.apiSecret).toString("base64")},
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error("HTTP");
      const payload = await response.json();
      const credits = payload?.credits;
      if (!Number.isFinite(credits?.usage) || credits.usage < 0 || !Number.isFinite(credits?.limit) || credits.limit <= 0) throw new Error("Dados inválidos");
      measurements.push({used:credits.usage,limit:credits.limit,unit:"créditos",scope:"Cloudinary " + account.label + (accounts.length > 1 ? " (maior utilização entre contas)" : ""),observedAt:new Date().toISOString()});
    } catch {
      // Never report provider bodies, identifiers, request URLs or credentials.
      throw new Error("Medição de créditos Cloudinary " + account.label + " indisponível.");
    }
  }
  return measurements.reduce((highest,current) => current.used/current.limit > highest.used/highest.limit ? current : highest);
}
