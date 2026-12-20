import { supabaseAdmin } from "./supabase-admin";
import { loadAllSalesRows } from "./sales-data";
import { dashboardMetrics, dashboardPeriods, dashboardStock, type DashboardAccount, type DashboardSale } from "./dashboard-metrics";
import { PENDING_PRODUCT_STATUSES } from "./product-sender";

// Select only the columns/JSON projections needed for this dashboard; page
// stably and bound the commercial reads to the three displayed periods.
const BASE = "id,marketplace,order_id,status_original,valor_produtos,data_venda,created_at,account_id:raw_data->>marketplace_account_id,nickname:raw_data->>marketplace_nickname";
type Projection = Omit<DashboardSale,"raw_data"> & {account_id:string|null;nickname:string|null;capture_state?:unknown;capture_net?:unknown;capture_errors?:unknown;capture_previous?:unknown;shopee_finance?:unknown;shopee_order?:unknown};
export async function getDashboardData(db:ReturnType<typeof supabaseAdmin>, now=new Date()) {
  const cal=dashboardPeriods(now), start=cal.periods[0].start.toISOString(), end=cal.today.end.toISOString();
  const dateFilter=`and(data_venda.gte.${start},data_venda.lt.${end}),and(data_venda.is.null,created_at.gte.${start},created_at.lt.${end})`;
  const mlShipPaths=["raw_data->payload->shipment","raw_data->payload->order->shipping","raw_data->payload->data->shipment","raw_data->shipment","raw_data->order->shipping","raw_data->data->shipment"];
  const pendingSelect="id,marketplace,order_id,status_original,valor_produtos,data_venda,created_at,shipment_id,raw_data";
  const [ml,sp,pendingMl,pendingSp,accounts,products] = await Promise.all([
    loadAllSalesRows((from,to)=>db.from("venda").select(BASE+",capture_state:raw_data->financial_capture->>state,capture_net:raw_data->financial_capture->commercial_net,capture_errors:raw_data->financial_capture->errors,capture_previous:raw_data->financial_capture->previous_success").eq("marketplace","mercado_livre").or(dateFilter).order("id").range(from,to),"vendas ML do painel"),
    loadAllSalesRows((from,to)=>db.from("venda").select(BASE+",shopee_finance:raw_data->shopee_finance,shopee_order:raw_data->payload->order").eq("marketplace","shopee").or(dateFilter).order("id").range(from,to),"vendas Shopee do painel"),
    // The label queue is operational and can include orders from past days;
    // restrict it at source to shipping candidates, not the entire history.
    loadAllSalesRows((from,to)=>db.from("venda").select(pendingSelect).eq("marketplace","mercado_livre").or(mlShipPaths.map(path=>`${path}->>status.eq.ready_to_ship`).join(",")).order("id").range(from,to),"etiquetas ML"),
    loadAllSalesRows((from,to)=>db.from("venda").select(pendingSelect).eq("marketplace","shopee").or(["READY_TO_SHIP","PROCESSED","TO_SHIP","CONFIRMED"].map(status=>`status_original.ilike.${status}`).join(",")).order("id").range(from,to),"etiquetas Shopee"),
    loadAllSalesRows((from,to)=>db.from("config_marketplace_accounts").select("id,marketplace,nickname,name").order("id").range(from,to),"contas do painel"),
    loadAllSalesRows((from,to)=>db.from("products").select("stock,status").order("id").range(from,to),"estoque do painel")
  ]);
  const sales=[...ml,...sp].map(row=>{
    const p=row as unknown as Projection;
    return {...p,raw_data:{marketplace_account_id:p.account_id,marketplace_nickname:p.nickname,financial_capture:{state:p.capture_state,commercial_net:p.capture_net,errors:p.capture_errors,previous_success:p.capture_previous},shopee_finance:p.shopee_finance,payload:{order:p.shopee_order}}} as DashboardSale;
  });
  return { sales:dashboardMetrics(sales,accounts as unknown as DashboardAccount[],[...pendingMl,...pendingSp] as unknown as DashboardSale[],now), stock:dashboardStock(products as unknown as {stock:number|null;status?:string}[],PENDING_PRODUCT_STATUSES) };
}
