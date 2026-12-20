export const INFRASTRUCTURE_SETTING = "DASHBOARD_INFRASTRUCTURE_SNAPSHOT";
export const INFRA_GROUPS = [
  { provider: "Supabase", metrics: [["DB","Banco de dados"],["LOG","Log ingestion"],["EGR","Egress"]] },
  { provider: "Vercel", metrics: [["TRF","Transferência"],["FN","Funções"],["EXE","Execução"]] },
  { provider: "VPS", metrics: [["SSD","Disco"],["RAM","Memória"],["CPU","CPU"]] },
  { provider: "Cloudinary", metrics: [["CRD","Créditos"]] }
] as const;
export type InfrastructureMetric = { used: number; limit: number; unit: string; scope: string; observedAt: string; periodEnd?: string };
export type InfrastructureSnapshot = { version: 1; metrics: Record<string, InfrastructureMetric> };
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
    metrics[key]={used:m.used,limit:m.limit,unit:m.unit,scope:m.scope,observedAt:m.observedAt,...(m.periodEnd?{periodEnd:m.periodEnd}:{})};
  }
  return {version:1,metrics};
}
export function infrastructureStatus(snapshot: InfrastructureSnapshot|null, provider:string, id:string, now=new Date()){
  const m=snapshot?.metrics[provider+"."+id];
  const age=m?+now-Date.parse(m.observedAt):Infinity;
  const stale=age>(provider==="VPS"?60:48*60)*60_000||age< -60_000||(m?.periodEnd&&Date.parse(m.periodEnd)<=+now);
  if(!m||stale)return {percent:null,color:"unknown",metric:m,stale:Boolean(m)};
  const ratio=m.used/m.limit*100;
  return {percent:Math.round(ratio),color:ratio>=90?"red":ratio>=70?"yellow":ratio>=30?"green":"blue",metric:m,stale:false};
}

/** Keep previously measured metrics when importing a subset; never replace newer data with older data. */
export function mergeInfrastructureSnapshots(previous:InfrastructureSnapshot, next:InfrastructureSnapshot):InfrastructureSnapshot {
  const metrics={...previous.metrics};
  for (const [key,metric] of Object.entries(next.metrics)) {
    if (!metrics[key] || Date.parse(metric.observedAt)>Date.parse(metrics[key].observedAt)) metrics[key]=metric;
  }
  return {version:1,metrics};
}
