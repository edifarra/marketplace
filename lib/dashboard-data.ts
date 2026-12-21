import { supabaseAdmin } from "./supabase-admin";
import { loadAllSalesRows,loadSalePaymentBatches,type LinkedPaymentFinance } from "./sales-data";
import { dashboardMetrics, dashboardPeriods, dashboardStock, type DashboardAccount, type DashboardSale } from "./dashboard-metrics";
import { dashboardFinanceBySale } from "./dashboard-finance";
import { parseShipmentProof } from "./mercado-livre-shipping-cost";
import { PENDING_PRODUCT_STATUSES } from "./product-sender";

// The three-month financial reads use small JSON projections and stable pages.
// Open dispatch rows are fetched separately, including older pending orders.
const BASE = "id,marketplace,order_id,status_original,valor_produtos,data_venda,created_at,shipment_id,account_id:raw_data->>marketplace_account_id,nickname:raw_data->>marketplace_nickname";
const ML_SELECT=BASE+",capture_state:raw_data->financial_capture->>state,capture_net:raw_data->financial_capture->commercial_net,capture_errors:raw_data->financial_capture->errors,capture_previous:raw_data->financial_capture->previous_success,order_status:raw_data->payload->order->>status,order_payments:raw_data->payload->order->payments,seller_id:raw_data->payload->order->seller->>id,logistic:raw_data->payload->shipment->logistic,logistic_type:raw_data->payload->shipment->>logistic_type,shipping_mode:raw_data->payload->shipment->>shipping_mode,shipping_tags:raw_data->payload->shipment->tags";
const SP_SELECT=BASE+",shopee_finance:raw_data->shopee_finance,shopee_order:raw_data->payload->order";
const PAYMENT_SELECT="sale_id,account_id,order_id_official,payment_id,currency,status,approved_at,effective_release_at,transaction_amount,transaction_amount_refunded,net_received_amount,shipping_amount,charges:current_snapshot->charges,shipment_cost_proof:current_snapshot->shipment_cost_proof";
type Projection = Omit<DashboardSale,"raw_data"> & {account_id:string|null;nickname:string|null;capture_state?:unknown;capture_net?:unknown;capture_errors?:unknown;capture_previous?:unknown;shopee_finance?:unknown;shopee_order?:unknown;order_status?:unknown;order_payments?:unknown;seller_id?:unknown;logistic?:unknown;logistic_type?:unknown;shipping_mode?:unknown;shipping_tags?:unknown};
function projected(row:unknown):DashboardSale {
  const p=row as Projection;
  return {id:p.id,marketplace:p.marketplace,order_id:p.order_id,status_original:p.status_original,valor_produtos:p.valor_produtos,data_venda:p.data_venda,created_at:p.created_at,shipment_id:p.shipment_id,
    raw_data:{marketplace_account_id:p.account_id,marketplace_nickname:p.nickname,
      ...(p.marketplace==="mercado_livre"?{financial_capture:{state:p.capture_state,commercial_net:p.capture_net,errors:p.capture_errors,previous_success:p.capture_previous},
        payload:{order:{status:p.order_status,payments:p.order_payments,seller:{id:p.seller_id}},shipment:{logistic:p.logistic,logistic_type:p.logistic_type,shipping_mode:p.shipping_mode,tags:p.shipping_tags}}}:
        {shopee_finance:p.shopee_finance,payload:{order:p.shopee_order}})}
  };
}
export async function getDashboardData(db:ReturnType<typeof supabaseAdmin>, now=new Date()) {
  const cal=dashboardPeriods(now), start=cal.periods[0].start.toISOString(), end=cal.today.end.toISOString();
  const dateFilter=`and(data_venda.gte.${start},data_venda.lt.${end}),and(data_venda.is.null,created_at.gte.${start},created_at.lt.${end})`;
  const mlShipPaths=["raw_data->payload->shipment","raw_data->payload->order->shipping","raw_data->payload->data->shipment","raw_data->shipment","raw_data->order->shipping","raw_data->data->shipment"];
  const pendingSelect="id,marketplace,order_id,status_original,valor_produtos,data_venda,created_at,shipment_id,raw_data";
  const mlPending=["pending","ready_to_ship","handling","paid","pronta_para_envio"];
  const [ml,sp,pendingMl,pendingSp,accounts,products] = await Promise.all([
    loadAllSalesRows((from,to)=>db.from("venda").select(ML_SELECT).eq("marketplace","mercado_livre").or(dateFilter).order("id").range(from,to),"vendas ML do painel"),
    loadAllSalesRows((from,to)=>db.from("venda").select(SP_SELECT).eq("marketplace","shopee").or(dateFilter).order("id").range(from,to),"vendas Shopee do painel"),
    loadAllSalesRows((from,to)=>db.from("venda").select(pendingSelect).eq("marketplace","mercado_livre").or([...mlPending.map(status=>`status_original.ilike.${status}`),...mlShipPaths.flatMap(path=>["pending","ready_to_ship","handling"].map(status=>`${path}->>status.eq.${status}`))].join(",")).order("id").range(from,to),"expedição ML"),
    loadAllSalesRows((from,to)=>db.from("venda").select(pendingSelect).eq("marketplace","shopee").or(["READY_TO_SHIP","PROCESSED","TO_SHIP","CONFIRMED"].map(status=>`status_original.ilike.${status}`).join(",")).order("id").range(from,to),"expedição Shopee"),
    loadAllSalesRows((from,to)=>db.from("config_marketplace_accounts").select("id,marketplace,nickname,name").order("id").range(from,to),"contas do painel"),
    loadAllSalesRows((from,to)=>db.from("products").select("stock,status").order("id").range(from,to),"estoque do painel")
  ]);
  const sales=[...ml,...sp].map(projected);
  const pending=[...pendingMl,...pendingSp] as unknown as DashboardSale[];
  const union=new Map([...sales,...pending].map(s=>[s.id,s]));
  const fetchPayments=(ids:string[])=>loadSalePaymentBatches(ids,(batch,from,to)=>db.from("marketplace_payment_finance").select(PAYMENT_SELECT).in("sale_id",batch).order("account_id").order("payment_id").range(from,to));
  const paymentIds=[...union.values()].filter(s=>s.marketplace==="mercado_livre").map(s=>s.id);
  const payments=await fetchPayments(paymentIds);
  // The same shipment may cross a reporting boundary. Retrieve only missing
  // members of an observed cost proof, never scan the whole sales history.
  const knownOrder=new Set([...union.values()].filter(s=>s.marketplace==="mercado_livre").map(s=>JSON.stringify([s.raw_data?.marketplace_account_id,s.order_id])));
  const missingShipments=new Set<string>();
  for(const payment of payments){
    const proof=parseShipmentProof(payment.shipment_cost_proof);
    if(proof?.costCents&&proof.shipmentOrderIds.some(id=>!knownOrder.has(JSON.stringify([proof.accountId,id]))))missingShipments.add(proof.shipmentId);
  }
  const missing=[...missingShipments];
  const extraIds:string[]=[];
  for(let i=0;i<missing.length;i+=100){
    const rows=await loadAllSalesRows((from,to)=>db.from("venda").select(ML_SELECT).eq("marketplace","mercado_livre").in("shipment_id",missing.slice(i,i+100)).order("id").range(from,to),"membros de frete do painel");
    for(const p of rows.map(projected))if(!union.has(p.id)){union.set(p.id,p);extraIds.push(p.id);}
  }
  if(extraIds.length)payments.push(...await fetchPayments(extraIds));
  const finance=dashboardFinanceBySale([...union.values()],payments as LinkedPaymentFinance[]);
  const enriched=(s:DashboardSale)=>({...union.get(s.id)!,finance:finance.get(s.id)});
  return { sales:dashboardMetrics(sales.map(enriched),accounts as unknown as DashboardAccount[],pending.map(enriched),now), stock:dashboardStock(products as unknown as {stock:number|null;status?:string}[],PENDING_PRODUCT_STATUSES) };
}
