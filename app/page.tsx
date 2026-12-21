import { PipelineProgressButton } from "./components/pipeline-progress-button";
import { DashboardImportButton } from "./components/dashboard-import-button";
import { DashboardInfrastructure } from "./components/dashboard-infrastructure";
import { DashboardPerformance, DashboardStock } from "./components/dashboard-performance";
import { Sidebar } from "./components/sidebar";
import { hasGoogleDriveConfig } from "@/lib/google-drive";
import { getGoogleDriveSettings } from "@/lib/google-drive-config";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getCurrentUser } from "@/lib/auth";
import { getDashboardData } from "@/lib/dashboard-data";
import { INFRASTRUCTURE_SETTING, infrastructurePublicSnapshot, parseInfrastructureSnapshot } from "@/lib/dashboard-infrastructure";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

export default async function HomePage() {
  const currentUser = await getCurrentUser();
  const supabase = supabaseAdmin();
  const [dashboard, drive, settings, product, driveConfigured, driveSettings] = await Promise.all([
    getDashboardData(supabase),
    supabase.from("pipeline_runs").select("status, metrics, error_message, finished_at").eq("stage","drive_collect").order("finished_at",{ascending:false,nullsFirst:false}).limit(1).maybeSingle(),
    supabase.from("settings").select("key,value").in("key",["DRIVE_LAST_RUN_AT","DRIVE_LAST_RUN_STATUS","DRIVE_LAST_RUN_RESULT","PRODUCT_SEND_BATCH_LAST_RESULT",INFRASTRUCTURE_SETTING]),
    supabase.from("pipeline_runs").select("status, metrics, error_message, finished_at").eq("stage","product_load").order("finished_at",{ascending:false,nullsFirst:false}).limit(1).maybeSingle(),
    hasGoogleDriveConfig(), getGoogleDriveSettings()
  ]);
  const driveRunStatus = buildDriveRunStatus(drive.data, settings.data ?? []);
  const driveNeedsAttention = !driveConfigured || driveRunStatus.status !== "done";
  const driveNeedsReconnect = isGoogleDriveTokenExpiredOrRevoked(driveRunStatus.errorMessage);
  const setting=(key:string)=>settings.data?.find(row=>row.key===key)?.value;
  return (
    <main className="shell">
      <Sidebar />
      <section className="main dashboard-main" id="dashboard">
        <DashboardInfrastructure value={infrastructurePublicSnapshot(parseInfrastructureSnapshot(setting(INFRASTRUCTURE_SETTING)))} />
        <div className="topbar dashboard-topbar">
          <h1>Painel</h1>
          {currentUser && <div className="current-user">Usuario: <strong>{currentUser.name}</strong></div>}
        </div>
        <DashboardPerformance sales={dashboard.sales}/>
        <section className="card dashboard-processes" id="pipeline">
          <h2>Processos automatizados</h2>
          <div className="dashboard-process-row">
            <div className="dashboard-process-control">
              {driveNeedsReconnect?<a className="secondary link-button pipeline-review-drive" href="/configuracoes/google-drive">Revisar GoogleDrive</a>:<DashboardImportButton disabled={!driveConfigured}/>}
            </div>
            <div className="dashboard-process-details dashboard-process-import-logs">
              <div className="dashboard-process-step">
                <div className="pipeline-step-name">{driveNeedsAttention&&<span className="pipeline-attention" role="img" aria-label="Atenção" title="A conexão ou a última execução do Google Drive precisa ser verificada">!</span>}
                  <strong>Google Drive</strong>
                  {driveNeedsAttention&&!driveNeedsReconnect&&<a className="secondary compact link-button pipeline-verify" href="/configuracoes/google-drive">Verificar</a>}
                  <span className="status">{driveStatusLabel(driveRunStatus.status,driveRunStatus.errorMessage,driveConfigured)}</span></div>
                <div className="muted">Busca imagens validas e ignora duplicadas</div><div className="muted pipeline-result">{formatDriveResult(driveRunStatus,driveSettings.intervalMinutes)}</div>
              </div>
              <div className="dashboard-process-step">
                <div className="pipeline-step-name"><strong>Carregamento de Produtos</strong><span className="status">{pipelineStatusLabel(product.data?.status)}</span></div>
                <div className="muted">Usa Tipo, Marca, Especial, Preco e MarketPlace</div><div className="muted pipeline-result">{formatProductLoadResult(product.data)}</div>
              </div>
            </div>
          </div>
          <div className="dashboard-process-row">
            <div className="dashboard-process-control">
              <PipelineProgressButton endpoint="/api/products/send-batch" progressEndpoint="/api/products/send-batch/progress" idleLabel="Enviar anúncios" runningLabel="Enviando..."/>
              <div className="dashboard-muted">Elegíveis para avaliação: <b>{dashboard.stock.eligible.toLocaleString("pt-BR")}</b></div>
            </div>
            <div className="dashboard-process-details">
              <div className="pipeline-step-name"><strong>Enviar Produtos em Lote</strong><span className="status">Pronto para envio</span></div>
              <div className="muted">Envia todos os produtos pendentes para a integracao marcada</div>
              <div className="muted pipeline-result">{formatBatchSendResult(setting("PRODUCT_SEND_BATCH_LAST_RESULT"))}</div>
            </div>
          </div>
        </section>
        <DashboardStock stock={dashboard.stock}/>
      </section>
    </main>
  );
}

type DriveRunView = {
  status: string | null;
  metrics: unknown;
  errorMessage: string | null;
  finishedAt: string | null;
};

function buildDriveRunStatus(
  run: { status: string; metrics: unknown; error_message: string | null; finished_at: string | null } | null,
  settingsRows: Array<{ key: string; value: unknown }>
): DriveRunView {
  const settings = new Map(settingsRows.map((row) => [row.key, row.value]));
  const settingsFinishedAt = settingToString(settings.get("DRIVE_LAST_RUN_AT"));
  const settingsStatus = settingToString(settings.get("DRIVE_LAST_RUN_STATUS"));
  const settingsResult = settings.get("DRIVE_LAST_RUN_RESULT");

  if (settingsFinishedAt && isSameOrAfter(settingsFinishedAt, run?.finished_at)) {
    return {
      status: settingsStatus === "OK" ? "done" : settingsStatus === "EM_EXECUCAO" ? "running" : "failed",
      metrics: settingsStatus === "OK" ? { drive: settingsResult } : null,
      errorMessage: settingsStatus === "ERRO" ? extractSettingsMessage(settingsResult) : null,
      finishedAt: settingsFinishedAt
    };
  }

  return {
    status: run?.status ?? null,
    metrics: run?.metrics ?? null,
    errorMessage: run?.error_message ?? null,
    finishedAt: run?.finished_at ?? null
  };
}

function driveStatusLabel(status: string | null | undefined, errorMessage: string | null | undefined, configured: boolean) {
  if (!configured) {
    return "Configurar credenciais";
  }

  if (isLegacyGoogleOAuthError(errorMessage)) {
    return "Conta conectada";
  }

  if (isGoogleDriveTokenExpiredOrRevoked(errorMessage)) {
    return "Reconectar Google Drive";
  }

  if (!status) {
    return "Aguardando primeira execucao";
  }

  if (status === "running") {
    return "Executando";
  }

  return status === "done" ? "Executado" : "Erro na ultima execucao";
}

function pipelineStatusLabel(status: string | null | undefined) {
  if (!status) {
    return "Aguardando primeira execucao";
  }

  return status === "done" ? "Executado" : "Erro na ultima execucao";
}

function formatDriveResult(run: DriveRunView, intervalMinutes: number) {
  if (!run.finishedAt) {
    return `Ultima execucao: ainda nao executado. Intervalo configurado: ${intervalMinutes} minuto(s).`;
  }

  const date = new Date(run.finishedAt).toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    dateStyle: "short",
    timeStyle: "short"
  });

  if (run.status === "running") {
    return `Ultima execucao: ${date}. Execucao em andamento. Buscando imagens no Google Drive.`;
  }

  if (isLegacyGoogleOAuthError(run.errorMessage)) {
    return `Conta Google Drive conectada. Clique em Executar Agora para iniciar uma nova busca. Intervalo configurado: ${intervalMinutes} minuto(s).`;
  }

  if (run.status !== "done") {
    return `Ultima execucao: ${date}. Erro: ${run.errorMessage || "nao informado"}. Proxima tentativa em ${intervalMinutes} minuto(s).`;
  }

  const drive = extractDriveMetrics(run.metrics);
  if (!drive) {
    return `Ultima execucao: ${date}.`;
  }

  if (drive.totalTransferable === 0 || drive.message) {
    return `Ultima execucao: ${date}.`;
  }

  return `Ultima execucao: ${date}. Movidas: ${drive.totalMoved}; copiadas: ${drive.totalCopied}; falhas: ${drive.totalFailed}.`;
}

function isSameOrAfter(value: string, comparison: string | null | undefined) {
  if (!comparison) {
    return true;
  }

  return new Date(value).getTime() >= new Date(comparison).getTime();
}

function extractSettingsMessage(value: unknown) {
  if (!value || typeof value !== "object" || !("message" in value)) {
    return "";
  }

  return String((value as { message?: unknown }).message || "");
}

function settingToString(value: unknown) {
  if (typeof value === "string") {
    return value;
  }

  if (value === null || value === undefined) {
    return "";
  }

  return JSON.stringify(value);
}

function isLegacyGoogleOAuthError(value: string | null | undefined) {
  return Boolean(value?.includes("GOOGLE_OAUTH_CLIENT_ID"));
}

function isGoogleDriveTokenExpiredOrRevoked(value: string | null | undefined) {
  const message = String(value || "").toLowerCase();
  return message.includes("token has been expired or revoked")
    || message.includes("token has been revoked")
    || (message.includes("invalid_grant") && (message.includes("expired") || message.includes("revoked")));
}

function extractDriveMetrics(metrics: unknown) {
  if (!metrics || typeof metrics !== "object" || !("drive" in metrics)) {
    return null;
  }

  const drive = (metrics as { drive?: Record<string, unknown> }).drive;
  if (!drive) {
    return null;
  }

  return {
    totalFound: Number(drive.totalFound || 0),
    totalValid: Number(drive.totalValid || 0),
    totalTransferable: Number(drive.totalTransferable || 0),
    totalMoved: Number(drive.totalMoved || 0),
    totalCopied: Number(drive.totalCopied || 0),
    totalFailed: Number(drive.totalFailed || 0),
    message: typeof drive.message === "string" ? drive.message : ""
  };
}

function formatProductLoadResult(run: { status: string; metrics: unknown; error_message: string | null; finished_at: string | null } | null) {
  if (!run?.finished_at) {
    return "Ultima execucao: ainda nao executado.";
  }

  const date = new Date(run.finished_at).toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    dateStyle: "short",
    timeStyle: "short"
  });

  if (run.status !== "done" && !run.metrics) {
    return `Ultima execucao: ${date}. Erro: ${run.error_message || "nao informado"}.`;
  }

  const products = extractProductLoadMetrics(run.metrics);
  if (!products) {
    return `Ultima execucao: ${date}.`;
  }

  return `Ultima execucao: ${date}. Produtos Criados: ${products.created}; Duplicados: ${products.duplicates}; Descartados: ${products.discarded}; falhas: ${products.failed}.`;
}

function extractProductLoadMetrics(metrics: unknown) {
  if (!metrics || typeof metrics !== "object" || !("products" in metrics)) {
    return null;
  }

  const products = (metrics as { products?: Record<string, unknown> }).products;
  if (!products) {
    return null;
  }

  return {
    created: Number(products.created || 0),
    duplicates: Number(products.duplicates || 0),
    discarded: Number(products.discarded || 0),
    failed: Number(products.failed || 0)
  };
}

function formatBatchSendResult(value: unknown) {
  if (!value || typeof value !== "object") {
    return "Ultima execucao: ainda nao executado.";
  }

  const result = value as Record<string, unknown>;
  const finishedAt = result.finishedAt ? new Date(String(result.finishedAt)) : null;
  const date = finishedAt
    ? finishedAt.toLocaleString("pt-BR", {
        timeZone: "America/Sao_Paulo",
        dateStyle: "short",
        timeStyle: "short"
      })
    : "data nao informada";

  return `Ultima execucao: ${date}. Pendentes avaliados: ${Number(result.total || 0)}; enviados: ${Number(result.sent || 0)}; falhas: ${Number(result.failed || 0)}.`;
}
