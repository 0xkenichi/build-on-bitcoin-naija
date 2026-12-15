// Refunds without custody (module 6). The vendor pays; this tool keeps the record.
//
//   npm run refund -- list
//   npm run refund -- request <orderId> <buyer's invoice> "<reason>"
//   npm run refund -- confirm <orderId> <refundId> <preimage from your wallet>
//   npm run refund -- cancel  <orderId> <refundId>     (only if you did NOT pay it)
//
// It never touches the wallet: no wallet settings are read at all.
import { Checkout, CheckoutError, FakeBackend, OrderStore, RateService, formatNaira, ordersFileFromEnv } from "../src/kit/index.ts";
import { loadEnv } from "./env.ts";

loadEnv();
const store = new OrderStore(ordersFileFromEnv());
const checkout = new Checkout({
  backend: new FakeBackend(), // never called: refunds don't talk to the wallet
  catalog: [],
  rates: new RateService({ fallback: { nairaPerBtc: 85_000_000, asOf: "unused" } }),
  store,
  shopName: "shop",
  log: () => {},
});
const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === "list") {
    const paid = store.list().filter((o) => o.status === "paid").sort((a, b) => (b.paidAt ?? 0) - (a.paidAt ?? 0));
    for (const o of paid.slice(0, 30)) {
      const back = (o.refunds ?? []).map((r) => `${r.id} ${r.sats} sats ${r.status}`).join("; ");
      console.log(`${o.id}  ${new Date(o.paidAt ?? 0).toISOString().slice(0, 16)}  ${formatNaira(o.totalNaira)}  ${o.sats} sats${o.paidAfterExpiry ? "  (paid after expiry)" : ""}${back ? `  refunds: ${back}` : ""}`);
    }
    if (!paid.length) console.log("No paid orders yet.");
  } else if (cmd === "request" && args.length >= 2) {
    const r = checkout.requestRefund(args[0], args[1], args.slice(2).join(" ") || "refund");
    console.log(`\nRefund ${r.id} recorded: ${r.sats} sats back to the buyer.`);
    console.log("Now pay this invoice from the VENDOR's wallet app (paste it, or open the link on the phone):\n");
    console.log(`  lightning:${r.bolt11}\n`);
    console.log(`Then copy the payment preimage from the wallet's payment details and run:\n  npm run refund -- confirm ${args[0]} ${r.id} <preimage>\n`);
  } else if (cmd === "confirm" && args.length === 3) {
    const r = await checkout.confirmRefund(args[0], args[1], args[2]);
    console.log(`Refund ${r.id} confirmed: ${r.sats} sats, proof checked. Send the buyer the preimage as their receipt.`);
  } else if (cmd === "cancel" && args.length === 2) {
    const r = checkout.cancelRefund(args[0], args[1]);
    console.log(`Refund ${r.id} cancelled. Its ${r.sats} sats can be refunded again with a new invoice.`);
  } else {
    console.log("usage: npm run refund -- list | request <orderId> <invoice> [reason] | confirm <orderId> <refundId> <preimage> | cancel <orderId> <refundId>");
    process.exit(2);
  }
} catch (e) {
  console.error(e instanceof CheckoutError ? `✗ ${e.message}` : e);
  process.exit(1);
}
