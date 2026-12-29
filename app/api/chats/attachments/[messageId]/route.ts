import { NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { getMercadoLivreAccountById, getMercadoLivreAttachment, getMercadoLivreClaimAttachment } from "@/lib/mercado-livre";
import { serveMercadoLivreAttachment } from "@/lib/marketplace-attachment-proxy";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest, { params }: { params: Promise<{ messageId: string }> }) {
  const resolvedParams = await params;
  const index = Number(request.nextUrl.searchParams.get("index") || "0");
  return serveMercadoLivreAttachment(resolvedParams.messageId, index, {
    authenticated: async () => Boolean(await getCurrentUser()),
    loadMessage: async messageId => {
      const result = await supabaseAdmin().from("marketplace_conversation_messages")
        .select("id,conversation_id,raw_data").eq("id", messageId).maybeSingle().throwOnError();
      return result.data;
    },
    loadConversation: async conversationId => {
      const result = await supabaseAdmin().from("marketplace_conversations")
        .select("id,marketplace,marketplace_account_id,conversation_type,external_conversation_id").eq("id", conversationId).maybeSingle().throwOnError();
      return result.data;
    },
    loadAccount: accountId => getMercadoLivreAccountById(accountId),
    fetchClaimAttachment: (claimId, filename, account) => getMercadoLivreClaimAttachment(claimId, filename, account as any),
    fetchAttachment: (attachmentId, tag, account) => getMercadoLivreAttachment(attachmentId, tag, account as any)
  });
}
