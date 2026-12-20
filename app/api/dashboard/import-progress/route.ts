import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";
export async function GET() {
  if (!await getCurrentUser()) return NextResponse.json({error:"Nao autorizado"},{status:401});
  const { data, error } = await supabaseAdmin().from("settings").select("key,value")
    .in("key",["DRIVE_COLLECT_PROGRESS","PRODUCT_LOAD_PROGRESS"]);
  if(error)return NextResponse.json({error:error.message},{status:500});
  return NextResponse.json({drive:data?.find(row=>row.key==="DRIVE_COLLECT_PROGRESS")?.value,products:data?.find(row=>row.key==="PRODUCT_LOAD_PROGRESS")?.value});
}
