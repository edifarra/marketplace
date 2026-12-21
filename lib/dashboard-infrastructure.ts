export const INFRASTRUCTURE_SETTING = "DASHBOARD_INFRASTRUCTURE_SNAPSHOT";
export const INFRA_GROUPS = [
  { provider: "Supabase", metrics: [["DB","Banco de dados"],["LOG","Log ingestion"],["EGR","Egress"]] },
  { provider: "Vercel", metrics: [["TRF","Transferência"],["FN","Funções"],["EXE","Execução"]] },
  { provider: "VPS", metrics: [["SSD","Disco"],["RAM","Memória"],["CPU","CPU"]] },
  { provider: "Cloudinary", metrics: [["CRD","Créditos"]] }
] as const;
export type InfrastructureMetric = { used: number; limit: number; unit: string; scope: string; observedAt: string; periodEnd?: string };
export const INFRASTRUCTURE_REFRESH_MS=4*60*60_000;
export const INFRASTRUCTURE_COLLECTOR_VERSION = 7;
export const CLOUDINARY_PRIMARY_SCOPE = "Cloudinary principal";
export type InfrastructureProvider = typeof INFRA_GROUPS[number]["provider"];
export type InfrastructureProviderStatus = "not_configured" | "unavailable" | "partial" | "ok";
export type InfrastructureProviderStatuses = Partial<Record<InfrastructureProvider, InfrastructureProviderStatus>>;
const INFRASTRUCTURE_CHECK_KEYS = ["Supabase.project","Supabase.database","Supabase.organization","Supabase.billing","Supabase.LOG","Supabase.EGR","Cloudinary.config","Cloudinary.principal","Vercel.oidc","Vercel.team","Vercel.pricing","Vercel.fast-data-transfer","Vercel.fast-origin-transfer","Vercel.function-invocations","Vercel.active-cpu","Vercel.provisioned-memory"] as const;
const INFRASTRUCTURE_CHECK_CODES = ["ok","not_configured","invalid_config","unauthorized","forbidden","rate_limited","http_error","network_error","invalid_response"] as const;
export type InfrastructureCheckCode = typeof INFRASTRUCTURE_CHECK_CODES[number];
export type InfrastructureChecks = Partial<Record<typeof INFRASTRUCTURE_CHECK_KEYS[number], InfrastructureCheckCode>>;
export type InfrastructureSnapshot = { version: 1; metrics: Record<string, InfrastructureMetric>; attemptedAt?: string; completedAt?: string; refreshId?: string; collectorVersion?: number; providers?: InfrastructureProviderStatuses; checks?: InfrastructureChecks };
export type InfrastructureCollection = Pick<InfrastructureSnapshot,"metrics" | "providers" | "checks">;
const metricKeys = new Set(INFRA_GROUPS.flatMap(group=>group.metrics.map(([id])=>group.provider+"."+id)));
export function parseInfrastructureSnapshot(value: unknown): InfrastructureSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input=value as Partial<InfrastructureSnapshot>;
  if(input.version!==1||!input.metrics||typeof input.metrics!=="object"||Array.isArray(input.metrics))return null;
  const metrics: Record<string,InfrastructureMetric>={};
  for(const [key, m] of Object.entries(input.metrics)){
    if(!metricKeys.has(key)||!m||typeof m!=="object"||!Number.isFinite(m.used)||m.used<0||!Number.isFinite(m.limit)||m.limit<=0||
      typeof m.unit!=="string"||!m.unit.trim()||typeof m.scope!=="string"||!m.scope.trim()||
      typeof m.observedAt!=="string"||!Number.isFinite(Date.parse(m.observedAt))||
      (m.periodEnd!==undefined&&(typeof m.periodEnd!=="string"||!Number.isFinite(Date.parse(m.periodEnd)))))return null;
    // Historical aggregate/reserve measurements do not prove principal-only usage.
    if(key==="Cloudinary.CRD"&&m.scope!==CLOUDINARY_PRIMARY_SCOPE)continue;
    metrics[key]={used:m.used,limit:m.limit,unit:m.unit,scope:m.scope,observedAt:m.observedAt,...(m.periodEnd?{periodEnd:m.periodEnd}:{})};
  }
  for(const date of [input.attemptedAt,input.completedAt])if(date!==undefined&&(typeof date!=="string"||!Number.isFinite(Date.parse(date))))return null;
  if(input.refreshId!==undefined&&(typeof input.refreshId!=="string"||!/^[0-9a-f-]{36}$/.test(input.refreshId)))return null;
  if(input.collectorVersion!==undefined&&(!Number.isSafeInteger(input.collectorVersion)||input.collectorVersion<1))return null;
  const providers:InfrastructureProviderStatuses={};
  if(input.providers!==undefined){
    if(!input.providers||typeof input.providers!=="object"||Array.isArray(input.providers))return null;
    for(const group of INFRA_GROUPS){
      const status=input.providers[group.provider];
      if(status===undefined)continue;
      if(!["not_configured","unavailable","partial","ok"].includes(status))return null;
      providers[group.provider]=status;
    }
  }
  const checks:InfrastructureChecks={};
  if(input.checks!==undefined){
    if(!input.checks||typeof input.checks!=="object"||Array.isArray(input.checks))return null;
    for(const key of INFRASTRUCTURE_CHECK_KEYS){
      const status=input.checks[key];
      if(status===undefined)continue;
      if(!INFRASTRUCTURE_CHECK_CODES.includes(status))return null;
      checks[key]=status;
    }
  }
  return {version:1,metrics,...(input.checks?{checks}:{}),...(input.collectorVersion?{collectorVersion:input.collectorVersion}:{}),...(input.providers?{providers}:{}),...(input.attemptedAt?{attemptedAt:input.attemptedAt}:{}),...(input.completedAt?{completedAt:input.completedAt}:{}),...(input.refreshId?{refreshId:input.refreshId}:{})};
}
export function infrastructureStatus(snapshot: InfrastructureSnapshot|null, provider:string, id:string, now=new Date()){
  const candidate=snapshot?.metrics[provider+"."+id];
  const m=provider==="Cloudinary"&&id==="CRD"&&candidate?.scope!==CLOUDINARY_PRIMARY_SCOPE?undefined:candidate;
  const age=m?+now-Date.parse(m.observedAt):Infinity;
  const stale=age>=INFRASTRUCTURE_REFRESH_MS||age< -60_000||(m?.periodEnd&&Date.parse(m.periodEnd)<=+now);
  if(!m||stale)return {percent:null,color:"unknown",metric:m,stale:Boolean(m)};
  const ratio=m.used/m.limit*100;
  return {percent:Math.round(ratio),color:ratio>=90?"red":ratio>=70?"yellow":ratio>=30?"green":"blue",metric:m,stale:false};
}

/** Keep previously measured metrics when importing a subset; never replace newer data with older data. */
export function mergeInfrastructureSnapshots(previous:InfrastructureSnapshot, next:InfrastructureSnapshot):InfrastructureSnapshot {
  const metrics={...previous.metrics};
  if(metrics["Cloudinary.CRD"]?.scope!==CLOUDINARY_PRIMARY_SCOPE)delete metrics["Cloudinary.CRD"];
  for (const [key,metric] of Object.entries(next.metrics)) {
    if(key==="Cloudinary.CRD"&&metric.scope!==CLOUDINARY_PRIMARY_SCOPE)continue;
    if (!metrics[key] || Date.parse(metric.observedAt)>Date.parse(metrics[key].observedAt)) metrics[key]=metric;
  }
  return {...previous,metrics};
}

/** At most one attempt per four hours, including failures. Manual snapshots
 * without refresh metadata can avoid another collection when fully fresh. */
export function infrastructureRefreshDue(snapshot:InfrastructureSnapshot|null,now=new Date()){
  if(!snapshot)return true;
  // One recovery attempt on the fixed collector, only for a completed, empty
  // snapshot from the old collector. Never bypass the interval for valid readings.
  if(snapshot.attemptedAt && snapshot.completedAt && !snapshot.refreshId &&
    !Object.keys(snapshot.metrics).length && (snapshot.collectorVersion??1)<INFRASTRUCTURE_COLLECTOR_VERSION) return true;
  const elapsed=snapshot.attemptedAt?+now-Date.parse(snapshot.attemptedAt):Infinity;
  if(elapsed>=-60_000&&elapsed<INFRASTRUCTURE_REFRESH_MS)return false;
  return [...metricKeys].some(key=>{
    const [provider,id]=key.split(".");
    return infrastructureStatus(snapshot,provider,id,now).percent===null;
  });
}
export function infrastructureLastUpdate(snapshot:InfrastructureSnapshot|null){
  const timestamps=Object.entries(snapshot?.metrics??{}).filter(([key,m])=>key!=="Cloudinary.CRD"||m.scope===CLOUDINARY_PRIMARY_SCOPE).map(([,m])=>Date.parse(m.observedAt)).filter(Number.isFinite);
  return timestamps.length?new Date(Math.max(...timestamps)).toISOString():null;
}
export function infrastructurePublicSnapshot(snapshot:InfrastructureSnapshot|null):InfrastructureSnapshot|null{
  if(!snapshot)return null;
  const {refreshId:_,...safe}=snapshot;
  return safe;
}
