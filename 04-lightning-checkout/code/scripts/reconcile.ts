// Catch payments nobody saw: npm run reconcile  (module 6)
// Run it from cron every 5 minutes, e.g.
//   */5 * * * * cd /srv/shop && npm run -s reconcile >> logs/reconcile.log
import { Checkout, OrderStore, RateService, backendFromEnv, NwcBackend, ordersFileFromEnv } from "../src/kit/index.ts";
import { loadEnv } from "./env.ts";

loadEnv();
const backend = backendFromEnv();
const checkout = new Checkout({
  backend,
  catalog: [], // not needed to check payments
  rates: new RateService({ fallback: { nairaPerBtc: 85_000_000, asOf: "unused" } }),
  store: new OrderStore(ordersFileFromEnv()),
  shopName: process.env.SHOP_NAME ?? "shop",
  // Only ids, states and amounts are logged; never invoices or preimages.
  log: (e, f) => { if (e === "reconcile_failed" || e === "preimage_mismatch") console.error(JSON.stringify({ e, ...f })); },
});
const r = await checkout.reconcile();
const t = new Date().toISOString();
console.log(`${t} checked ${r.checked}: ${r.paid.length} paid, ${r.paidAfterExpiry.length} paid after expiry, ${r.expired.length} expired, ${r.failed.length} failed`);
for (const id of r.paid) console.log(`  PAID (nobody saw it): order ${id}. Fulfil it.`);
for (const id of r.paidAfterExpiry) console.log(`  PAID AFTER EXPIRY: order ${id}. Fulfil it or refund it (npm run refund).`);
for (const f of r.failed) {
  console.log(f.reason === "proof_mismatch"
    ? `  WALLET SAID PAID WITH A BAD PROOF: order ${f.id}. Check the payment in the wallet app before shipping.`
    : `  could not reach the wallet for order ${f.id}; will retry next run`);
}
for (const id of r.stuck) console.log(`  STUCK: order ${id} expired over 48 h ago and the wallet still can't answer. Look it up in the wallet app.`);
if (backend instanceof NwcBackend) backend.close();
process.exit(r.failed.length ? 1 : 0);
