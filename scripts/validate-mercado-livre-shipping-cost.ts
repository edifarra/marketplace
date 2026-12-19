// Read-only production evidence check for the three approved GMUD cases.
// No queue, persistence RPC, OAuth refresh, migration or external write.
import { loadEnvConfig } from "@next/env";
import { supabaseAdmin } from "../lib/supabase-admin";
import { getMercadoLivreAccountById, mlGet } from "../lib/mercado-livre";
import { captureSaleFinance } from "../lib/mercado-livre-sale-finance";
import { captureMissingShipmentCost } from "../lib/mercado-livre-shipping-cost-capture";

const cases = [
  {account:"ML-ED",orderId:"2000020254714154",sellerId:"187049698",costCents:3649,seller:1050,buyer:2599,gross:3649,included:2599,credits:0},
  {account:"ML-GI",orderId:"2000019857147966",sellerId:"181345701",costCents:1050,seller:1050,buyer:1999,gross:3049,included:0,credits:1999},
  {account:"ML-GI",orderId:"2000020168436946",sellerId:"181345701",costCents:3958,seller:3958,buyer:1499,gross:5457,included:0,credits:1499}
];
async function main(){
  loadEnvConfig(process.cwd());
  const db=supabaseAdmin();
  let failed=false;
  for(const c of cases){
    try {
      const {data:sale}=await db.from("venda").select("order_id,marketplace_account_id:raw_data->>marketplace_account_id")
        .eq("marketplace","mercado_livre").eq("order_id",c.orderId).single().throwOnError();
      const account=await getMercadoLivreAccountById(String(sale.marketplace_account_id));
      if(account.marketplace!=="mercado_livre"||account.name!==c.account||String(account.seller_id||account.account_id)!==c.sellerId)
        throw Error("account_mismatch");
      if(!account.access_token||!Number.isFinite(Date.parse(account.token_expires_at||""))||Date.parse(account.token_expires_at||"")<=Date.now()+60_000)
        throw Error("token_not_current_no_refresh");
      const token=account.access_token;
      const readMl=(path:string,header:Record<string,string>={})=>mlGet(path,token,header,AbortSignal.timeout(8000)) as Promise<Record<string,any>>;
      const order=await readMl("/orders/"+encodeURIComponent(c.orderId));
      if(String(order.id)!==c.orderId||String(order.seller?.id)!==c.sellerId)throw Error("order_mismatch");
      const finance=await captureSaleFinance(order,c.sellerId,async id=>{
        const r=await fetch("https://api.mercadopago.com/v1/payments/"+encodeURIComponent(id),{headers:{authorization:"Bearer "+token},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(8000)});
        if(!r.ok)throw Error("payment_read_failed");return r.json();
      });
      let apiCosts:Record<string,any>|null=null;
      const proof=await captureMissingShipmentCost(db,account,order,finance,token,{
        shipmentItems:async id=>await readMl("/shipments/"+encodeURIComponent(id)+"/items",{"x-format-new":"true"}) as any,
        pack:async id=>readMl("/packs/"+encodeURIComponent(id)),
        costs:async id=>{const costs=await readMl("/shipments/"+encodeURIComponent(id)+"/costs",{"x-format-new":"true"});apiCosts=costs;return costs;}
      });
      const creditCents=proof?.separateCredits.reduce((sum,credit)=>sum+credit.cents,0);
      const ok=proof?.costCents===c.costCents&&Boolean(proof.statement)
        &&proof.sellerCostCents===c.seller&&proof.buyerCostCents===c.buyer
        &&proof.grossShippingDebitCents===c.gross&&proof.includedBuyerFreightCents===c.included&&creditCents===c.credits;
      const observed=apiCosts as Record<string,any>|null;
      if(!ok)failed=true;
      console.log(JSON.stringify({account:c.account,orderId:c.orderId,mode:"read_only",confirmed:ok,
        sellerCostCents:proof?.sellerCostCents??null,buyerCostCents:proof?.buyerCostCents??null,
        grossShippingDebitCents:proof?.grossShippingDebitCents??null,includedBuyerFreightCents:proof?.includedBuyerFreightCents??null,
        separateShippingCreditCents:creditCents??null,
        apiSellerCost:observed?.senders?.find((s:any)=>String(s.user_id)===c.sellerId)?.cost??null,
        apiBuyerCost:observed?.receiver?.cost??null,
        observedCostCents:proof?.costCents??null,expectedCostCents:c.costCents,paymentNetCents:finance.commercial_net===null?null:Math.round(finance.commercial_net*100),
        adjustedNetCents:proof&&finance.commercial_net!==null?Math.round(finance.commercial_net*100)-proof.costCents:null,
        shipmentId:proof?.shipmentId??null,shipmentOrders:proof?.shipmentOrderIds.length??null,statementPayment:proof?.statement?.paymentId??null}));
    }catch(error){
      failed=true;
      // Never print API bodies, credentials or raw observations.
      const code=error instanceof Error&&["account_mismatch","token_not_current_no_refresh","order_mismatch"].includes(error.message)?error.message:"read_unavailable";
      console.log(JSON.stringify({account:c.account,orderId:c.orderId,mode:"read_only",confirmed:false,error:code}));
    }
  }
  if(failed)process.exitCode=1;
}
void main().catch(()=>{console.error("Read-only shipment cost validation unavailable.");process.exitCode=1;});
