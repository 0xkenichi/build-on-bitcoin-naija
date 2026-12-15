// Refunds without custody (module 6).
// Lightning has no "reverse payment". To refund, the buyer makes an invoice
// for the refund amount in their own wallet, and the vendor pays it from
// THEIR wallet app. The shop's server only checks the invoice and keeps the
// record: its wallet connection can't spend, so it can't pay refunds, and a
// stolen server can't send the vendor's money anywhere.
import { decodeBolt11 } from "./bolt11.ts";
import type { Order, Refund } from "./types.ts";

/** A buyer's refund invoice must stay payable at least this long, so the
 *  vendor has time to open it in their wallet. */
export const MIN_REFUND_INVOICE_SECONDS = 300;

export class RefundError extends Error {}

/** Sats already promised back: refunded, or waiting for the vendor to pay.
 *  A waiting refund still counts even if its invoice has expired, because
 *  the vendor may have paid it and not recorded it yet. Only a refund the
 *  vendor cancels (after checking their wallet history) stops counting. */
export function satsPromisedBack(order: Order): number {
  return (order.refunds ?? []).filter((r) => r.status !== "cancelled").reduce((s, r) => s + r.sats, 0);
}

/** Check a buyer's refund invoice against the order. Returns what the vendor
 *  is about to pay. Throws RefundError with a message you can show the vendor. */
export function checkRefundInvoice(order: Order, bolt11: string, allOrders: Order[] = [order], nowMs = Date.now()) {
  if (order.status !== "paid") throw new RefundError("Only a paid order can be refunded.");
  let inv;
  try {
    inv = decodeBolt11(bolt11);
  } catch (e) {
    throw new RefundError(`That isn't a valid Lightning invoice (${(e as Error).message}).`);
  }
  const shopNetwork = decodeBolt11(order.bolt11).network;
  if (inv.network !== shopNetwork) {
    throw new RefundError(`The buyer's invoice is for ${inv.network}, but this shop takes ${shopNetwork} payments.`);
  }
  if (inv.amountMsat === undefined) {
    throw new RefundError("The invoice has no amount. Ask the buyer for an invoice with the refund amount in it.");
  }
  if (inv.amountMsat % 1000 !== 0) throw new RefundError("The invoice amount must be whole sats.");
  const sats = inv.amountMsat / 1000;
  const left = order.sats - satsPromisedBack(order);
  if (sats > left) {
    throw new RefundError(`The invoice asks for ${sats} sats, but only ${left} of the ${order.sats} sats paid can still be refunded.`);
  }
  // One invoice can be paid once, so it can be one refund on one order. Look
  // across ALL orders: otherwise the same refund could be "proved" on two
  // orders with one payment, or a shop invoice passed off as a buyer's.
  for (const o of allOrders) {
    if (o.paymentHash.toLowerCase() === inv.paymentHash) {
      throw new RefundError(o.id === order.id
        ? "That's the shop's own invoice for this order, not the buyer's refund invoice."
        : "That's one of the shop's own invoices, not the buyer's refund invoice.");
    }
    if ((o.refunds ?? []).some((r) => r.paymentHash === inv.paymentHash && r.status !== "cancelled")) {
      throw new RefundError(o.id === order.id ? "This refund invoice is already recorded." : "This refund invoice is already recorded on another order.");
    }
  }
  const secondsLeft = inv.timestamp + inv.expirySeconds - nowMs / 1000;
  if (secondsLeft < MIN_REFUND_INVOICE_SECONDS) {
    throw new RefundError("The invoice has expired or expires in under 5 minutes. Ask the buyer for a fresh one.");
  }
  return { sats, paymentHash: inv.paymentHash, network: inv.network };
}

export function findRefund(order: Order, refundId: string): Refund {
  const r = (order.refunds ?? []).find((x) => x.id === refundId);
  if (!r) throw new RefundError("No refund with that id on this order.");
  return r;
}
