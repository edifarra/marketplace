import { getOperationalMercadoLivreAccounts } from "../lib/mercado-livre";
import { isMlMeiAccountName, mercadoLivreFiscalReader, MercadoLivreFiscalHttpError } from "../lib/mercado-livre-fiscal-reader";

async function main() {
  const [sku, orderId, shipmentId, itemId] = process.argv.slice(2);
  if (!sku || !orderId || !shipmentId) throw new Error("Uso: tsx scripts/check-ml-mei-fiscal.ts SKU ORDER_ID SHIPMENT_ID [ITEM_ID]");
  const accounts = (await getOperationalMercadoLivreAccounts()).filter(a => isMlMeiAccountName(a.name));
  if (accounts.length !== 1) throw new Error("É necessária exatamente uma conta ML-MEI operacional.");
  const reader = mercadoLivreFiscalReader(accounts[0]);

  async function check(name: string, fn: () => Promise<unknown>, summarize: (body: Record<string, any>) => unknown) {
    try {
      const response = await fn();
      const body = (response && typeof response === "object" && !Array.isArray(response) ? response : {}) as Record<string, any>;
      console.log(JSON.stringify({check:name,result:summarize(body)}));
    } catch (error) {
      console.log(JSON.stringify({check:name,error:error instanceof MercadoLivreFiscalHttpError ? "HTTP " + error.status : "consulta não concluída"}));
      process.exitCode = 1;
    }
  }
  await check("sku", () => reader.getSku(sku), body => ({
    sku:body.sku, measurement_unit:body.measurement_unit,
    ncm:body.tax_information?.ncm, cest:body.tax_information?.cest,
    origin_type:body.tax_information?.origin_type, origin_detail:body.tax_information?.origin_detail,
    csosn:body.tax_information?.csosn, net_weight:body.tax_information?.net_weight,
    gross_weight:body.tax_information?.gross_weight, can_invoice:body.can_invoice
  }));
  if (itemId) await check("can_invoice", () => reader.getListingReadiness(itemId), body => ({status:body.status,item_id:body.item_id}));
  const invoiceSummary = (body: Record<string, any>) => ({
    id:body.id, status:body.status, transaction_status:body.transaction_status,
    transaction_type:body.fiscal_data?.transaction_type,
    has_xml:Boolean(body.attributes?.xml_location), has_danfe:Boolean(body.attributes?.danfe_location)
  });
  await check("invoice_order", () => reader.getInvoiceByOrder(orderId), invoiceSummary);
  await check("invoice_shipment", () => reader.getInvoiceByShipment(shipmentId), invoiceSummary);
  await check("shipping_preferences", () => reader.getShippingPreferences(), body => ({print_danfe:body.label?.print_danfe ?? body.print_danfe ?? null}));
}
main().catch(() => { console.error("Não foi possível iniciar o diagnóstico fiscal ML-MEI."); process.exitCode = 1; });
