import { NextResponse } from "next/server";
import { loadProductsFromDriveImages } from "@/lib/product-loader";
import type { supabaseAdmin } from "@/lib/supabase-admin";

export async function runProductLoadStage(supabase: ReturnType<typeof supabaseAdmin>, importId?: string) {
  const saveProgress = (progress: Record<string, unknown>) => saveProductProgress(supabase, progress, importId);
  const run = await supabase
    .from("pipeline_runs")
    .insert({ status: "running", stage: "product_load", started_at: new Date().toISOString() })
    .select()
    .single()
    .throwOnError();

  try {
    await saveProgress({
      status: "running",
      runId: run.data.id,
      totalFiles: 0,
      processedFiles: 0,
      percent: 0,
      currentFile: "",
      message: "Iniciando carregamento de produtos."
    });
    const result = await loadProductsFromDriveImages(async (progress) => {
      await saveProgress({
        status: "running",
        runId: run.data.id,
        ...progress,
        message: progress.totalFiles > 0
          ? `Processando ${progress.processedFiles} de ${progress.totalFiles} foto(s).`
          : "Nenhuma foto valida localizada."
      });
    });
    const finishedAt = new Date().toISOString();
    await saveProgress({
      status: result.failed > 0 ? "failed" : "done",
      runId: run.data.id,
      totalFiles: result.totalFiles,
      processedFiles: result.totalFiles,
      percent: 100,
      currentFile: "",
      message: `Concluido. Criados: ${result.created}; duplicados: ${result.duplicates}; descartados: ${result.discarded}; falhas: ${result.failed}.`
    });
    await supabase
      .from("pipeline_runs")
      .update({
        status: result.failed > 0 ? "failed" : "done",
        stage: "product_load",
        metrics: { products: result },
        error_message: result.failed > 0 ? "Alguns produtos falharam no carregamento." : null,
        finished_at: finishedAt
      })
      .eq("id", run.data.id)
      .throwOnError();

    return NextResponse.json({ ok: result.failed === 0, runId: run.data.id, products: result });
  } catch (error) {
    const finishedAt = new Date().toISOString();
    const message = error instanceof Error ? error.message : "Erro desconhecido no carregamento de produtos.";
    await saveProgress({
      status: "failed",
      runId: run.data.id,
      totalFiles: 0,
      processedFiles: 0,
      percent: 0,
      currentFile: "",
      message
    });
    await supabase
      .from("pipeline_runs")
      .update({
        status: "failed",
        stage: "product_load",
        error_message: message,
        finished_at: finishedAt
      })
      .eq("id", run.data.id)
      .throwOnError();

    return NextResponse.json({ ok: false, runId: run.data.id, error: message }, { status: 500 });
  }
}

async function saveProductProgress(supabase: ReturnType<typeof supabaseAdmin>, progress: Record<string, unknown>, importId?: string) {
  await supabase.from("settings").upsert({
    key: "PRODUCT_LOAD_PROGRESS",
    value: {
      ...progress,
      ...(importId?{importId}:{}),
      updatedAt: new Date().toISOString()
    },
    description: "[CONFIG_GERAL] Progresso do carregamento de produtos"
  });
}
