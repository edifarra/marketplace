import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { runProductLoadStage } from "@/lib/dashboard-product-load";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  return executeProductLoad(request);
}

export async function GET(request: NextRequest) {
  return executeProductLoad(request);
}

async function executeProductLoad(request: NextRequest) {
  const secret = request.headers.get("x-cron-secret");
  const authorization = request.headers.get("authorization");
  const bearer = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  const dashboardAuthenticated = request.headers.get("x-dashboard-authenticated") === "1";
  if (!dashboardAuthenticated && (!process.env.CRON_SECRET || (secret !== process.env.CRON_SECRET && bearer !== process.env.CRON_SECRET))) {
    return NextResponse.json({ error: "Nao autorizado" }, { status: 401 });
  }

  return runProductLoadStage(supabaseAdmin());
}
