export type ShopeeFinanceCapture = {
  version: number; accountId: string; orderSn: string;
  order: { updateTime: number|null; status: string; itemCents: number|null; buyerTotalCents: number|null; paidAt: number|null; actualShippingCents: number|null; actualShippingConfirmed: boolean|null };
  invoice: { status: string; values: Record<string,number|null>|null; updateTime: number|null };
  olderVerifiedInvoice: unknown;
  preview: ShopeePreview|null;
  settlement: Record<string,unknown>|null;
};
export type ShopeePreview = {accountId:string;orderSn:string;basis:string;attemptedAt:string;state:string;netCents:number|null;netFeesCents:number|null;buyerShippingCents:number|null;finalShippingCents:number|null;financialFields:Record<string,number>|null;buyerPaymentFields:Record<string,number>|null};
export type ShopeeProjection = { products:number|null; buyerShipping:number|null; netShipping:number|null; signedLogistics:number|null; shippingRebate:number|null; estimatedShipping:number|null; actualShipping:number|null; componentDifference:number|null; fees:number|null; sellerDiscounts:number|null; buyerTotal:number|null; invoiceValue:number|null; released:number|null; net:number|null; expectedNet:number|null; previewObservedAt:string|null; confirmed:boolean; feeBasis:string; releaseDate:string|null; paidAt:string|null };
export function moneyCents(v:unknown):number|null;
export function itemTotalCents(order:Record<string,any>):number|null;
export function parseInvoiceValues(v:unknown):{status:string;values:Record<string,number|null>|null};
export function captureShopeeOrderFinance(accountId:string,orderSn:string,order:Record<string,any>,previous?:unknown):ShopeeFinanceCapture;
export function reconcileShopeeSettlement(accountId:string,orderSn:string,release:Record<string,any>,detail?:Record<string,any>|null):Record<string,unknown>;
export function attachShopeeSettlement(capture:ShopeeFinanceCapture,settlement:Record<string,unknown>):ShopeeFinanceCapture;
export function shopeeFinanceProjection(capture:unknown):ShopeeProjection;
export function shopeeSaleFinancialColumns(capture:ShopeeFinanceCapture):{valor_produtos:number;valor_frete:number;valor_taxas:number;valor_descontos:number;valor_liquido:number|null;data_pagamento?:string;data_liberacao?:string};
export function mayReuseShopeeEscrowDetail(accountId:string,orderSn:string,release:Record<string,any>,detail:Record<string,any>|null,walletMovements?:Record<string,any>[]):boolean;

export function planShopeeSaleWrite(capture:ShopeeFinanceCapture,previous?:Record<string,any>|null):{columns:Partial<ReturnType<typeof shopeeSaleFinancialColumns>>;legacy:unknown;protectedLegacy:boolean};

export function shouldFetchShopeePreview(capture:ShopeeFinanceCapture,now?:number):boolean;
export function makeShopeePreview(capture:ShopeeFinanceCapture,response:unknown,attemptedAt?:string):ShopeePreview;
export function attachShopeePreview(capture:ShopeeFinanceCapture,preview?:ShopeePreview|null):ShopeeFinanceCapture;

export function reconcileShopeePreviewRelease(capture:ShopeeFinanceCapture,release:Record<string,any>,walletMovements:Record<string,any>[],coverage:{start:string;end:string}):Record<string,unknown>|null;
