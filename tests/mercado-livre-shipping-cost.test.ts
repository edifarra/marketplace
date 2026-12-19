import test from "node:test";
import assert from "node:assert/strict";
import { captureMissingShipmentCost } from "../lib/mercado-livre-shipping-cost-capture";
import { missingCollectorShipping, sellerShipmentCost, statementShippingAllocation, type ShipmentCostProof } from "../lib/mercado-livre-shipping-cost";
import { linkedSalePaymentFinance } from "../lib/sales-data";

const orderId="2000020254714154", secondOrder="2000020254714155", shipmentId="48851319101";
const account={id:"acc",seller_id:"187049698",name:"ML-ED",marketplace:"mercado_livre",active:true};
const charge=(amount:number)=>({id:"ship-fee",type:"shipping",name:"shp_cross_docking",accounts:{from:"collector",to:"ml"},amounts:{original:amount,refunded:0}});
const payment=(id:string,net:number,charges:any[]=[]):any=>({id,status:"approved",api_updated_at:"2026-12-18T16:14:07Z",transaction_amount:net,shipping_amount:0,net_received_amount:net,transaction_amount_refunded:0,charges});
const p1=payment("195572973140",23.72),p2={...payment("195573234790",27.50),shipping_amount:25.99,transaction_amount:1.51};
const expected=[p1,p2];
const order=(id=orderId,packId?:string,payments=expected)=>({id,status:"paid",currency_id:"BRL",seller:{id:account.seller_id},shipping:{id:shipmentId},pack_id:packId,payments:payments.map(x=>({id:x.id}))});
const sale=(id=orderId,modality="xd_drop_off",packId?:string,payments=expected)=>({id,order_id:id,marketplace:"mercado_livre",shipment_id:shipmentId,
  raw_data:{marketplace_account_id:account.id,payload:{order:order(id,packId,payments),shipment:{id:shipmentId,logistic:{type:modality}}}}});
const linked=(id:string,p:any,proof?:ShipmentCostProof)=>({...p,payment_id:p.id,order_id_official:id,sale_id:id,account_id:account.id,currency:"BRL",approved_at:"2026-12-16T05:25:49Z",effective_release_at:null,shipment_cost_proof:proof});
const statement=(p:any,fee:number,oid=orderId,extra:any={})=>({id:p.id+"-statement",account_id:account.id,source:"mp_settlement_report",response_id:"report-1",signed_amount:Math.round((p.net_received_amount+fee)*100)/100,original_payload:{SOURCE_ID:p.id,ORDER_ID:oid,SHIPPING_ID:shipmentId,TRANSACTION_TYPE:"SETTLEMENT",SHIPPING_FEE_AMOUNT:String(fee)},...extra});
function fixture(options:{sales?:any[];statements?:any[];siblings?:any[];cost?:number;buyer?:number|null;packId?:string;prior?:any[];items?:string[]}={}){
  const calls:string[]=[];
  const sales=options.sales??[sale()];
  const db:any={from(table:string){
    const filters:Record<string,any>={};
    const q:any={select:()=>q,eq:(k:string,v:any)=>{filters[k]=v;return q;},in:()=>q,limit:()=>q,throwOnError:async()=>({data:
      table==="venda"?sales:table==="marketplace_payment_finance"?(filters.order_id_official?options.prior??[]:options.siblings??[]):
        (options.statements??[]).filter(r=>Object.entries(filters).every(([k,v])=>k.startsWith("original_payload->>")?r.original_payload[k.split("->>")[1]]===v:r[k]===v))})};
    return q;
  }};
  const deps:any={
    shipmentItems:async()=>{calls.push("items");return (options.items??sales.map(s=>s.order_id)).map(order_id=>({order_id}));},
    pack:async()=>{calls.push("pack");return {id:options.packId,orders:sales.map(s=>({id:s.order_id}))};},
    costs:async()=>{calls.push("costs");return {receiver:{cost:options.buyer===undefined?25.99:options.buyer},senders:[{user_id:account.seller_id,cost:options.cost??10.50}]};}
  };
  return {db,deps,calls};
}
const capture=(f:ReturnType<typeof fixture>,o=order(),payments=expected)=>captureMissingShipmentCost(f.db,account,o,{state:"complete",errors:[],payments},"mock-token",f.deps);

test("conventional split payment missing seller freight consults costs only once, retains official net",async()=>{
  const f=fixture({statements:[statement(p1,0),statement(p2,-36.49)]});
  const proof=await capture(f);
  assert.ok(proof);
  assert.equal(proof.costCents,3649);
  assert.equal(proof.sellerCostCents,1050);
  assert.equal(proof.grossShippingDebitCents,3649);
  assert.equal(proof.includedBuyerFreightCents,2599);
  assert.equal(proof.statement?.paymentId,p2.id);
  assert.deepEqual(f.calls,["items","costs"]);
  const rows=expected.map(p=>linked(orderId,p,proof));
  assert.equal(linkedSalePaymentFinance(sale(),"xd_drop_off",rows)?.net,14.73);
  assert.equal(rows.reduce((sum,p)=>sum+p.net_received_amount,0),51.22);
});
test("no costs call for FLEX, existing positive or zero shipping, unknown freight data, partial or refunded",async()=>{
  for(const [modality,ps,state] of [
    ["self_service",expected,"complete"],["xd_drop_off",[payment(p1.id,23.72,[charge(36.49)]),p2],"complete"],
    ["xd_drop_off",[payment(p1.id,23.72,[charge(0)]),p2],"complete"],
    ["xd_drop_off",[{...p1,charges:null},p2],"complete"],["xd_drop_off",expected,"partial"],
    ["xd_drop_off",[{...p1,transaction_amount_refunded:1},p2],"complete"]
  ] as const){
    const f=fixture({sales:[sale(orderId,modality)]});
    assert.equal(await captureMissingShipmentCost(f.db,account,order(),{state,errors:[],payments:ps},"token",f.deps),null);
    assert.deepEqual(f.calls,[]);
  }
});
test("official cost uses the matching seller only; conflicts and missing shipment membership are not deductions",async()=>{
  assert.equal(sellerShipmentCost({senders:[{user_id:"other",cost:1}]},account.seller_id),null);
  assert.equal(sellerShipmentCost({senders:[{user_id:account.seller_id,cost:0}]},account.seller_id),0);
  const f=fixture({statements:[statement(p1,0),statement(p2,-36.49)],cost:35});
  assert.equal(await capture(f),null);
  const g=fixture({items:[secondOrder]});assert.equal(await capture(g),null);assert.deepEqual(g.calls,["items"]);
});
test("valid cost proof is reused when payment versions have not changed",async()=>{
  const first=fixture({statements:[statement(p1,0),statement(p2,-36.49)]});
  const proof=await capture(first);assert.ok(proof);
  const f=fixture({statements:[statement(p1,0),statement(p2,-36.49)],prior:expected.map(p=>({payment_id:p.id,current_snapshot:{...p,shipment_cost_proof:proof}}))});
  assert.equal((await capture(f))?.costCents,3649);
  assert.deepEqual(f.calls,[]);
});
test("package freight is attributed only by the matching statement and confirmed seller shipment cost",async()=>{
  const packId="2000016611356111",other=payment("194909008846",17.40),s1=sale(orderId,"xd_drop_off",packId),s2=sale(secondOrder,"xd_drop_off",packId,[other]);
  const sibling=linked(secondOrder,other);
  const f=fixture({sales:[s1,s2],siblings:[sibling],packId,statements:[statement(p1,0),statement(p2,-36.49),statement(other,0,secondOrder)]});
  const proof=await capture(f,order(orderId,packId));assert.ok(proof);
  assert.deepEqual(f.calls,["items","pack","costs"]);
  const rows=expected.map(p=>linked(orderId,p,proof));
  const group=[{sale:s1,payments:rows},{sale:s2,payments:[sibling]}];
  assert.equal(linkedSalePaymentFinance(s1,"xd_drop_off",rows,group)?.net,14.73);
  assert.equal(linkedSalePaymentFinance(s2,"xd_drop_off",[sibling],group)?.net,17.40);
  assert.equal(linkedSalePaymentFinance(s1,"xd_drop_off",rows,[{sale:s1,payments:rows}])?.net,51.22);
  const changed={...sibling,charges:[charge(36.49)]};
  assert.equal(linkedSalePaymentFinance(s1,"xd_drop_off",rows,[{sale:s1,payments:rows},{sale:s2,payments:[changed]}])?.net,51.22);
  const absent=fixture({sales:[s1,s2],siblings:[sibling],packId});
  assert.equal(await capture(absent,order(orderId,packId)),null);assert.deepEqual(absent.calls,[]);
});
test("payment rows with subsequently populated logistics or malformed proofs never deduct twice",async()=>{
  const proof=await capture(fixture({statements:[statement(p1,0),statement(p2,-36.49)]}));assert.ok(proof);
  const rows=expected.map(p=>linked(orderId,p,proof));
  const corrected=[rows[0],{...rows[1],net_received_amount:-8.99,charges:[charge(36.49)]}];
  assert.equal(linkedSalePaymentFinance(sale(),"xd_drop_off",corrected)?.net,14.73);
  assert.equal(linkedSalePaymentFinance(sale(orderId,"self_service"),"self_service",rows)?.net,51.22);
  assert.equal(linkedSalePaymentFinance(sale(),"xd_drop_off",rows.map(p=>({...p,shipment_cost_proof:{source:proof.source}})))?.net,51.22);
});
test("multiple precision observations cannot fabricate a second shipping deduction",()=>{
  const s=statement(p2,-36.49);
  const input={accountId:account.id,orderId,shipmentId,payments:expected};
  assert.equal(statementShippingAllocation([statement(p1,0),s,{...s,id:"alternate",response_id:"report-2"}],input).status,"allocated");
  assert.equal(statementShippingAllocation([statement(p1,0),s,{...s,id:"duplicate"}],input).status,"ambiguous");
  assert.equal(statementShippingAllocation([statement(p1,0),s,statement(p2,-34,orderId,{response_id:"report-2"})],input).status,"ambiguous");
  assert.equal(missingCollectorShipping([p1,p2]),true);
});

const shippingCredit=(sourceId:string,amount:number,oid:string,packId:string,extra:any={})=>({
  id:sourceId+"-credit",account_id:account.id,source:"mp_settlement_report",response_id:"report-1",signed_amount:amount,
  original_payload:{SOURCE_ID:sourceId,ORDER_ID:oid,SHIPPING_ID:shipmentId,PACK_ID:packId,TRANSACTION_TYPE:"SETTLEMENT_SHIPPING",TRANSACTION_AMOUNT:String(amount),FEE_AMOUNT:"0.00",SHIPPING_FEE_AMOUNT:"0.00"},...extra
});
test("separate buyer shipping receipt offsets gross debit; only seller expense adjusts the commercial net",async()=>{
  const packId="pack-single",p=payment("191132685779",25.23),s=sale(orderId,"xd_drop_off",packId,[p]);
  const credit=shippingCredit("192246846466",19.99,orderId,packId);
  const f=fixture({sales:[s],buyer:19.99,packId,statements:[statement(p,-30.49),credit,{...credit,id:"alternate",response_id:"report-2"}]});
  const proof=await capture(f,order(orderId,packId,[p]),[p]);
  assert.ok(proof);
  assert.equal(proof.costCents,1050);
  assert.equal(proof.grossShippingDebitCents,3049);
  assert.equal(proof.separateCredits.length,1);
  const result=linkedSalePaymentFinance(s,"xd_drop_off",[linked(orderId,p,proof)]);
  assert.equal(result?.net,14.73);
  assert.equal(result?.logistics,10.50);
  assert.equal(result?.separateShippingCredit,19.99);
  assert.equal(result?.includedBuyerFreight,0);
});
test("four-order shipment: credit may belong to a sibling, package commercial net stays 53.51",async()=>{
  const packId="pack-four",ids=[orderId,secondOrder,"2000020254714156","2000020254714157"];
  const ps=[payment("p-charge",33.93),payment("p-credit-order",17.40),payment("p-third",24.36),payment("p-fourth",17.40)];
  const ss=ids.map((id,i)=>sale(id,"xd_drop_off",packId,[ps[i]]));
  const credit=shippingCredit("194908727142",14.99,ids[1],packId);
  const statements=[...ps.map((p,i)=>statement(p,i===0?-54.57:0,ids[i])),credit];
  const f=fixture({sales:ss,siblings:ps.slice(1).map((p,i)=>linked(ids[i+1],p)),buyer:14.99,cost:39.58,packId,statements});
  const proof=await capture(f,order(orderId,packId,[ps[0]]),[ps[0]]);
  assert.ok(proof);assert.equal(proof.costCents,3958);assert.equal(proof.grossShippingDebitCents,5457);
  const group=ss.map((s,i)=>({sale:s,payments:[linked(ids[i],ps[i],i===0?proof:undefined)]}));
  assert.equal(linkedSalePaymentFinance(ss[0],"xd_drop_off",group[0].payments,group)?.net,-5.65);
  assert.equal(Math.round(group.reduce((sum,g)=>sum+linkedSalePaymentFinance(g.sale,"xd_drop_off",g.payments,group)!.net,0)*100),5351);
  assert.equal(proof.separateCredits[0].orderId,ids[1]);
});
test("unknown, missing, duplicate or contradictory separate receipt cannot establish complement",async()=>{
  const packId="pack-single",p=payment("pay",25.23),s=sale(orderId,"xd_drop_off",packId,[p]);
  const credit=shippingCredit("source",19.99,orderId,packId);
  for(const [buyer,rows] of [
    [19.99,[]],
    [19.99,[credit,{...credit,id:"duplicate"}]],
    [19.99,[credit,{...credit,id:"conflict",response_id:"report-2",signed_amount:20}]],
    [19.99,[{...credit,original_payload:{...credit.original_payload,ORDER_ID:secondOrder}}]],
    [19.99,[{...credit,original_payload:{...credit.original_payload,PACK_ID:"wrong"}}]],
    [null,[credit]],
    [20,[credit]]
  ] as const){
    const f=fixture({sales:[s],buyer,packId,statements:[statement(p,-30.49),...rows]});
    assert.equal(await capture(f,order(orderId,packId,[p]),[p]),null);
  }
});
test("without statement, only the identifiable buyer amount and seller cost can support a provisional single-order proof",async()=>{
  const f=fixture();
  const proof=await capture(f);
  assert.ok(proof);assert.equal(proof.statement,undefined);assert.equal(proof.costCents,3649);
  const mismatch=fixture({buyer:30});
  assert.equal(await capture(mismatch),null);
});
