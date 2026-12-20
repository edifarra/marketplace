export type RefundReadInput = {from?:string;to?:string;account?:string};
export type RefundEvidence = {id:string;reportId:string;runId:string;type:string;paymentId:string;date:string;cents:number};
export type RefundRow = {
  accountId:string;accountName:string;saleId:string|null;orderId:string;date:string|null;linked:boolean;paymentIds:string[];
  state:'confirmed'|'pending'|'mediation';reason:string|null;netCents:number|null;shippingCents:number|null;
  marketplaceFeeCents:number|null;feeCents:number|null;financingCents?:number;coveredThrough?:string;evidence:RefundEvidence[];
};
export type RefundReadResult = {window:{from:string;to:string;start:string;end:string;today:string};accounts:{id:string;name:string}[];rows:RefundRow[]};
export function refundWindow(input?:RefundReadInput,now?:Date):RefundReadResult['window'];
export function loadMercadoLivreRefunds(db:unknown,input?:RefundReadInput,now?:Date):Promise<RefundReadResult>;
