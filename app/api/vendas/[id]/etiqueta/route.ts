import { NextResponse } from "next/server";
import {
  getMercadoLivreAccountById,
  getMercadoLivreAccountForNotification,
  getMercadoLivreShipment,
  getValidMercadoLivreAccessToken
} from "@/lib/mercado-livre";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getOperationalShopeeAccounts, getValidShopeeAccessToken } from "@/lib/shopee";
import { createShopeeClient, getShopeeOAuthConfig } from "@/lib/shopee-oauth";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const resolvedParams = await params;
  try {
    const { data: sale } = await supabaseAdmin()
      .from("venda")
      .select("id,marketplace,order_id,shipment_id,status_original,raw_data")
      .eq("id", resolvedParams.id)
      .single()
      .throwOnError();

    if (sale.marketplace === "shopee") {
      return shopeeLabel(sale);
    }
    if (sale.marketplace !== "mercado_livre") {
      return NextResponse.json({ error: "Etiqueta ainda não disponível para este marketplace." }, { status: 400 });
    }
    if (!sale.shipment_id) {
      return NextResponse.json({ error: "Venda sem código de envio." }, { status: 400 });
    }

    const raw = (sale.raw_data || {}) as Record<string, any>;
    const payload = (raw.payload || raw) as Record<string, any>;
    const accountId = String(raw.marketplace_account_id || "");
    const sellerId = payload.notification?.user_id || payload.order?.seller?.id;
    const account = accountId
      ? await getMercadoLivreAccountById(accountId)
      : await getMercadoLivreAccountForNotification(sellerId);
    const packId = extractPackId(raw, payload);
    const requestedOrderIds = [...new Set((new URL(request.url).searchParams.get("orderIds") || "")
      .split(",").map(value => value.trim()).filter(value => /^\d+$/.test(value)))].slice(0, 100);
    let packageSales = [sale];
    if (packId && requestedOrderIds.length > 1) {
      const { data } = await supabaseAdmin().from("venda")
        .select("id,marketplace,order_id,shipment_id,status_original,raw_data")
        .eq("marketplace", "mercado_livre").in("order_id", requestedOrderIds)
        .eq("raw_data->>marketplace_account_id", accountId).throwOnError();
      packageSales = (data || []).filter((candidate: Record<string, any>) => {
        const candidateRaw = (candidate.raw_data || {}) as Record<string, any>;
        return extractPackId(candidateRaw, (candidateRaw.payload || candidateRaw) as Record<string, any>) === packId;
      });
      if (!packageSales.some(candidate => String(candidate.id) === String(sale.id))) packageSales.push(sale);
    }
    const shipmentIds = [...new Set(packageSales.map(candidate => String(candidate.shipment_id || "")).filter(Boolean))];
    const shipments = await Promise.all(shipmentIds.map(id => getMercadoLivreShipment(id, account)));
    const printableShipmentIds = shipmentIds.filter((_, index) => shipments[index].status === "ready_to_ship"
      && ["ready_to_print", "printed"].includes(String(shipments[index].substatus || "")));
    if (!printableShipmentIds.length) {
      const unprintable = shipments[0] || {};
      return labelUnavailablePage(
        String(sale.order_id),
        String(unprintable.status || sale.status_original || ""),
        String(unprintable.substatus || "")
      );
    }

    const accessToken = await getValidMercadoLivreAccessToken(account);
    const response = await fetch(
      `https://api.mercadolibre.com/shipment_labels?shipment_ids=${encodeURIComponent(printableShipmentIds.join(","))}&response_type=pdf`,
      { headers: { authorization: `Bearer ${accessToken}` }, cache: "no-store" }
    );
    if (!response.ok) {
      const error = await response.text();
      return NextResponse.json({ error: `Falha ao gerar etiqueta: ${error}` }, { status: response.status });
    }
    for (const packageSale of packageSales) {
      if (printableShipmentIds.includes(String(packageSale.shipment_id || ""))) await markLabelPrinted(packageSale);
    }

    return new NextResponse(await response.arrayBuffer(), {
      status: 200,
      headers: {
        "content-type": response.headers.get("content-type") || "application/pdf",
        "content-disposition": `inline; filename="etiqueta-${packId || sale.order_id}.pdf"`,
        "cache-control": "private, no-store"
      }
    });
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : "Não foi possível obter a etiqueta."
    }, { status: 500 });
  }
}

function extractPackId(raw: Record<string, any>, payload: Record<string, any>) {
  const identifier = raw.sale_identifiers?.identifiers?.find((item: Record<string, any>) => item.identifierType === "PACK_ID")?.identifierValue;
  const value = payload.order?.pack_id || identifier;
  return value == null ? "" : String(value);
}

async function shopeeLabel(sale: Record<string, any>) {
  const raw = (sale.raw_data || {}) as Record<string, any>;
  const shippingArranged = Boolean(raw.shopee_shipping_arranged_at)
    || String(sale.status_original || "").toUpperCase() === "PROCESSED";
  if (!shippingArranged) {
    return NextResponse.json({
      error: "Primeiro clique em Organizar envio para a Shopee aceitar o despacho."
    }, { status: 409 });
  }
  const accountId = String(raw.marketplace_account_id || "");
  const accounts = await getOperationalShopeeAccounts();
  const account = accounts.find((item) => item.id === accountId)
    || (accounts.length === 1 ? accounts[0] : null);
  if (!account) throw new Error("Conta Shopee da venda não encontrada.");
  const shopId = account.shop_id || account.account_id;
  if (!shopId) throw new Error("Shop ID da Shopee não configurado.");

  const accessToken = await getValidShopeeAccessToken(account);
  const client = createShopeeClient(await getShopeeOAuthConfig(account.id));
  const payload = (raw.payload || raw) as Record<string, any>;
  const orderPackages = Array.isArray(payload.order?.package_list) ? payload.order.package_list : [];
  const storedPackageNumber = orderPackages.find(
    (item: Record<string, any>) => item?.package_number
  )?.package_number;
  const packageNumber = raw.shopee_shipping_package_number
    ? String(raw.shopee_shipping_package_number)
    : storedPackageNumber ? String(storedPackageNumber) : null;
  const trackingResult = await client.getTrackingNumber(
    accessToken,
    shopId,
    String(sale.order_id),
    packageNumber
  );
  const trackingResponse = (trackingResult.response || {}) as Record<string, any>;
  const trackingNumber = String(trackingResponse.tracking_number || "");
  if (!trackingNumber) {
    return NextResponse.json({ error: "A Shopee ainda não informou o código de rastreio." }, { status: 409 });
  }
  try {
    await client.createShippingDocument(
      accessToken,
      shopId,
      String(sale.order_id),
      packageNumber,
      trackingNumber
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isShopeeLabelPendingError(message)) return labelPendingPage(String(sale.order_id), "aguardando liberação pela Shopee");
    if (!/already|exist|created|process/i.test(message)) throw error;
  }
  let result: Record<string, unknown> = {};
  try {
    result = await client.getShippingDocumentResult(
      accessToken, shopId, String(sale.order_id), packageNumber
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!isShopeeLabelPendingError(message)) throw error;
  }
  const response = (result.response || {}) as Record<string, any>;
  const documentResult = Array.isArray(response.result_list) ? response.result_list[0] || {} : response;
  const status = String(documentResult.status || documentResult.shipping_document_status || "");
  try {
    const document = await client.downloadShippingDocument(
      accessToken, shopId, String(sale.order_id), packageNumber
    );
    await markLabelPrinted(sale);
    return new NextResponse(document.body, {
      status: 200,
      headers: {
        "content-type": document.contentType,
        "content-disposition": `inline; filename="etiqueta-shopee-${sale.order_id}.pdf"`,
        "cache-control": "private, no-store"
      }
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isShopeeLabelPendingError(message)) {
      return labelPendingPage(String(sale.order_id), status || "em processamento pela Shopee");
    }
    throw error;
  }
}

async function markLabelPrinted(sale: Record<string, any>) {
  const raw = (sale.raw_data || {}) as Record<string, any>;
  const printedAt = new Date().toISOString();
  await supabaseAdmin().from("venda").update({
    raw_data: { ...raw, marketplace_label_printed_at: printedAt },
    updated_at: printedAt
  }).eq("id", sale.id).throwOnError();
}

function isShopeeLabelPendingError(message: string) {
  return /can_not_print|not yet ready|should_print|should print first|processing/i.test(message);
}

function labelPendingPage(orderId: string, status: string) {
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Etiqueta Shopee em processamento</title></head>
  <body style="font-family:Arial,sans-serif;padding:40px"><h1>Etiqueta em processamento</h1>
  <p>Pedido ${orderId}</p><p>A Shopee informou o estado ${status}. Aguarde alguns instantes e clique novamente em Imprimir etiqueta.</p>
  <a href="/vendas">Voltar para Vendas</a></body></html>`;
  return new NextResponse(html, { status: 409, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store" } });
}

function labelUnavailablePage(orderId: string, status: string, substatus: string) {
  const invoicePending = substatus === "invoice_pending";
  const title = invoicePending ? "Etiqueta aguardando documento fiscal" : "Etiqueta ainda não liberada";
  const message = invoicePending
    ? "O Mercado Livre informa que este envio está A enviar, mas a etiqueta permanece bloqueada até a emissão ou importação do documento fiscal."
    : `O Mercado Livre ainda não permite imprimir esta etiqueta. Estado atual: ${status || "não informado"}${substatus ? ` / ${substatus}` : ""}.`;
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${title}</title>
  <style>body{font-family:Arial,sans-serif;background:#f6f7f9;color:#17202a;margin:0;padding:40px}.card{max-width:650px;margin:auto;background:#fff;border:1px solid #d9dde5;border-radius:10px;padding:28px}.warning{display:inline-grid;place-items:center;width:34px;height:34px;border-radius:50%;background:#fff3cd;color:#8a5700;font-weight:800}h1{font-size:22px}p{line-height:1.5;color:#475467}a{display:inline-block;margin-top:12px;padding:9px 13px;border-radius:6px;background:#165dff;color:#fff;text-decoration:none}</style>
  </head><body><div class="card"><span class="warning">!</span><h1>${title}</h1><p>Pedido ${orderId}</p><p>${message}</p><p>Assim que o marketplace liberar o PDF, este mesmo botão abrirá a etiqueta pronta para impressão.</p><a href="/vendas">Voltar para Vendas</a></div></body></html>`;
  return new NextResponse(html, {
    status: 409,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store" }
  });
}
