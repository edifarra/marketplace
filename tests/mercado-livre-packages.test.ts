import assert from "node:assert/strict";
import test from "node:test";
import {
  collectMercadoLivreShipmentOrderIds,
  groupMercadoLivrePackageRows,
  isMercadoLivreOrderEligibleForShipment
} from "../lib/mercado-livre-packages";
import { mercadoLivreStatusRank, shouldPreserveMercadoLivreStatus } from "../lib/mercado-livre-status";

test("package shipment merges direct, items, saved and pack order IDs without duplicates", () => {
  const ids = collectMercadoLivreShipmentOrderIds({
    shipment: { order_id: "101", orders: [{ id: "102" }, { id: "102" }, { id: "bad" }] },
    shipmentItems: [{ order_id: "103" }, { order: { id: "101" } }],
    savedOrderIds: ["104", "102"],
    pack: { orders: [{ id: "105" }, { order_id: "103" }] }
  });
  assert.deepEqual(ids, ["101", "102", "103", "104", "105"]);
});

test("order eligibility requires the same seller account and SHIPPING_ID", () => {
  assert.equal(isMercadoLivreOrderEligibleForShipment({ seller: { id: 7 }, shipping: { id: 88 } }, "88", "7"), true);
  assert.equal(isMercadoLivreOrderEligibleForShipment({ seller: { id: 8 }, shipping: { id: 88 } }, "88", "7"), false);
  assert.equal(isMercadoLivreOrderEligibleForShipment({ seller: { id: 7 }, shipping: { id: 89 } }, "88", "7"), false);
  assert.equal(isMercadoLivreOrderEligibleForShipment({ seller: { id: 7 }, shipping: { id: 88 } }, "88", ""), false);
});

test("shipment events never regress posted or delivered orders", () => {
  assert.equal(shouldPreserveMercadoLivreStatus("delivered", "ready_to_ship"), true);
  assert.equal(shouldPreserveMercadoLivreStatus("shipped", "ready_to_ship"), true);
  assert.equal(shouldPreserveMercadoLivreStatus("ready_to_ship", "delivered"), false);
  assert.equal(mercadoLivreStatusRank("delivered") > mercadoLivreStatusRank("shipped"), true);
});

test("individual cancellation survives a shared shipment status", () => {
  assert.equal(shouldPreserveMercadoLivreStatus("cancelled", "delivered"), true);
  assert.equal(shouldPreserveMercadoLivreStatus("shipped", "cancelled"), false);
});

test("package display combines order items, totals and all shipment IDs within account scope", () => {
  const row = (id: string, accountId: string, orderId: string, shipmentId: string, products: number, fee: number, sku: string) => ({
    id, accountId, packId: "pack-1", orderIds: [orderId], shipmentIds: [shipmentId], marketplaceCode: "mercado_livre",
    numericTotals: { products, shipping: 0, fees: fee, discounts: 0, net: products - fee }, financeConfirmed: true,
    items: [{ sku, quantity: 1 }], totalItems: 1, value: String(products), deliveryCode: shipmentId,
    status: "Pronta", inventoryAudit: { status: "success" as const, title: "ok", items: [{ sku }] },
    details: [{ label: "Pedido", value: orderId }, { label: "Descri\u00e7\u00e3o do status", value: "Pronta" }],
    shippingHistory: [], flex: false, shippingAction: "print_label", shippingActionText: "Imprimir etiqueta",
    sortGroup: 0, saleTimestamp: Number(id), deferredTimestamp: 0
  });
  const rows = [row("a", "seller-a", "101", "ship-a", 49, 14.12, "1452PPD"),
    row("b", "seller-a", "102", "ship-a", 20, 9.25, "383PF"),
    row("c", "seller-a", "103", "ship-b", 29.9, 10.54, "818PFD"),
    row("d", "seller-b", "104", "ship-c", 5, 1, "OTHER")];
  const grouped = groupMercadoLivrePackageRows(rows, value => value.toFixed(2));
  assert.equal(grouped.length, 2);
  const pack = grouped.find(item => item.accountId === "seller-a")!;
  assert.deepEqual(pack.orderIds, ["101", "102", "103"]);
  assert.deepEqual(pack.shipmentIds, ["ship-a", "ship-b"]);
  assert.deepEqual(pack.items.map(item => item.sku), ["1452PPD", "383PF", "818PFD"]);
  assert.equal(pack.totalItems, 3);
  assert.equal(pack.numericTotals.products, 98.9);
  assert.equal(pack.numericTotals.fees, 33.91);
  assert.equal(pack.shippingAction, "print_label");
});

test("traditional sales and packages without an account or PACK_ID remain ungrouped", () => {
  const rows = ["a", "b"].map(id => ({
    id, marketplaceCode: "mercado_livre", accountId: "", packId: "pack-1", orderIds: [id], shipmentIds: [],
    numericTotals: { products: 1, shipping: 0, fees: 0, discounts: 0, net: 1 }, financeConfirmed: true,
    status: "Pronta", items: [], inventoryAudit: { status: "success" as const, title: "", items: [] }, details: [], shippingHistory: [],
    totalItems: 1, value: "1", deliveryCode: "", flex: false, shippingAction: null, shippingActionText: null,
    sortGroup: 0, saleTimestamp: 0, deferredTimestamp: 0
  }));
  assert.equal(groupMercadoLivrePackageRows(rows, String).length, 2);
});
