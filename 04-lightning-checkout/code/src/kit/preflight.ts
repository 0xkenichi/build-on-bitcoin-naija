// Pre-mainnet check (module 6). Run `npm run preflight` on the real server,
// with the real .env, before a vendor takes real money. Every automatic
// check must pass; the manual ones are printed as a list to tick yourself.
import { decodeBolt11, type Bolt11Network } from "./bolt11.ts";
import { NwcBackend } from "./backends/nwc.ts";
import type { RateService } from "./rates.ts";
import type { LightningBackend } from "./types.ts";
import { ordersFileFromEnv } from "./store-file.ts";

export type CheckResult = { name: string; ok: boolean; detail: string };

export interface PreflightDeps {
  env: Record<string, string | undefined>;
  /** Builds the shop's wallet backend from the env (backendFromEnv). */
  backend: () => LightningBackend;
  rates: RateService;
  /** File permission bits (e.g. 0o600), or undefined if the file doesn't exist. */
  fileMode: (path: string) => number | undefined;
}

export const MANUAL_CHECKS = [
  "The site is served over HTTPS, with the security headers from src/demo/server.ts.",
  "You paid a ₦200 test order from a real wallet, saw the receipt, then refunded it with `npm run refund`.",
  "`npm run reconcile` runs from cron every 5 minutes, and someone reads its output.",
  "The orders file (ORDERS_FILE, default data/orders.json) is backed up, and the backup is private.",
  "The site says how refunds work: the buyer sends a Lightning invoice, and how soon the vendor pays it.",
  "phoenixd only: PHOENIXD_PASSWORD is the limited-access password (http-password-limited-access), not the full one.",
];

export async function preflight(d: PreflightDeps): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const add = (name: string, ok: boolean, detail: string) => out.push({ name, ok, detail });
  const expect = (d.env.EXPECT_NETWORK ?? "mainnet") as Bolt11Network;

  const kind = d.env.LN_BACKEND ?? "nwc";
  add("Real wallet backend", kind !== "fake", kind === "fake" ? "LN_BACKEND=fake makes invoices nobody can pay" : `LN_BACKEND=${kind}`);

  const testSwitches = [
    d.env.ALLOW_SPEND_PERMISSIONS === "1" && "ALLOW_SPEND_PERMISSIONS=1",
    d.env.DEMO_MODE === "1" && "DEMO_MODE=1",
    d.env.BUYER_TEST_NWC_URL && "BUYER_TEST_NWC_URL is set",
  ].filter(Boolean);
  add("Test-only switches are off", testSwitches.length === 0, testSwitches.length ? `remove: ${testSwitches.join(", ")}` : "none set");

  for (const f of [".env", ordersFileFromEnv(d.env)]) {
    const mode = d.fileMode(f);
    if (mode === undefined) continue;
    const ok = (mode & 0o077) === 0;
    add(`${f} is private`, ok, ok ? `mode ${mode.toString(8)}` : `mode ${mode.toString(8)}: run chmod 600 ${f}`);
  }

  let backend: LightningBackend | undefined;
  try {
    backend = d.backend();
  } catch (e) {
    add("Wallet settings", false, (e as Error).message);
  }
  if (backend instanceof NwcBackend) {
    try {
      const p = await backend.checkPermissions();
      add("Wallet connection is receive-only", !p.canSpend, p.canSpend ? "this connection can SPEND: make a receive-only one" : p.methods.join(", "));
    } catch (e) {
      add("Wallet connection is receive-only", false, (e as Error).message);
    }
  }
  if (backend && kind !== "fake") {
    try {
      const inv = await backend.createInvoice({ sats: 1, description: "preflight check (do not pay)", expirySeconds: 60 });
      const dec = decodeBolt11(inv.bolt11);
      add(`Wallet makes ${expect} invoices`, dec.network === expect, `got a ${dec.network} invoice`);
      add("Invoice matches its payment hash", dec.paymentHash === inv.paymentHash.toLowerCase(), "checked the hash inside the invoice");
      const l = await backend.lookupInvoice(inv.paymentHash);
      add("Wallet answers lookups", l.settled === false, l.settled ? "a brand-new invoice came back as paid" : "unpaid, as expected");
    } catch (e) {
      add("Wallet is reachable", false, (e as Error).message.slice(0, 200));
    }
  }

  const r = await d.rates.get();
  add("Naira rate is fresh", !r.stale, `${r.source}: ₦${Math.round(r.nairaPerBtc).toLocaleString("en-NG")} per BTC`);
  return out;
}
