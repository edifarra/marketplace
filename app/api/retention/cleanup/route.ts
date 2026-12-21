import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

// Retention now runs in the database only, after controlled activation.
// Keep the authenticated endpoint harmless for legacy scheduled callers.
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || (request.headers.get("authorization") !== `Bearer ${secret}`
    && request.headers.get("x-cron-secret") !== secret)) {
    return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  }
  return NextResponse.json({ ok: true, mode: "database-managed", removed: 0 });
}
