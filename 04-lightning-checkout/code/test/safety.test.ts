// Module 6 self-test: payment states, refunds, reconciliation and the
// pre-mainnet check. No network, no wallet. Run: npm run selftest
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Checkout, OrderStore, RateService, FakeBackend, decodeBolt11, preflight, MemoryStore } from "../src/kit/index.ts";
import type { CatalogItem, LightningBackend } from "../src/kit/index.ts";
import { fakeBolt11 } from "../src/kit/bolt11.ts";
import { randomHex, sha256Hex } from "../src/kit/checkout.ts";

const catalog: CatalogItem[] = [{ id: "hat", name: "Hat", note: "", priceNaira: 2500, emoji: "" }];
const rates = () => new RateService({ fallback: { nairaPerBtc: 85_000_000, asOf: "test" }, sources: [{ name: "test", fetch: async () => 85_000_000 }] });
const quiet = () => {};
const REAL = "lnbc106210n1p407w2rdp4t9skycfq2358y6txwssyxmmjdejhygr0wfjx2u3q8qurjvtzxpjnwnp4qwmtpr4p72ms7gnq3pkfk2876y2msvl33s3840dlp6xsv2w59dpscpp55dslvz7j96pjveg6jh8ylz3ken43k5q8kuqhxmv6g052c45a2ylqsp505djn2cewp4tmn9d9g35ulcck66hfk8qz08cjqrxq0dxey6t0nps9qyysgqcqzp2xqzjcvvz327rphj2u03469wqd4pv0v7shh2afltdzmu6xv86n08yfl374np57l99sxgx2cwgt62th4uycjmrvvms6mt0hvmz0456f4ak09yqq34r5d6";

/** A paid order on the fake backend, plus a way to make buyer refund invoices on the same network. */
async function paidOrder(store = new MemoryStore()) {
  const backend = new FakeBackend();
  const co = new Checkout({ backend, rates: rates(), catalog, store, shopName: "T", log: quiet });
  const o = await co.create([{ id: "hat", qty: 1 }]);
  backend.settle(o.paymentHash);
  await co.reconcile();
  return { co, backend, order: store.get(o.id)! };
}
async function buyerInvoice(sats: number | undefined, opts: { hrp?: string; expirySeconds?: number; timestamp?: number } = {}) {
  const preimage = randomHex(32);
  const hash = await sha256Hex(preimage);
  const amount = sats === undefined ? "" : `${sats * 10}n`; // 1 sat = 10n
  return { bolt11: fakeBolt11(hash, (opts.hrp ?? "lntbs") + amount, opts), preimage, hash };
}

test("bolt11: network, amount and expiry are read from a real invoice", () => {
  const d = decodeBolt11(REAL);
  assert.equal(d.network, "mainnet");
  assert.equal(d.amountMsat, 10_621_000); // lnbc106210n = 10,621 sats
  assert.equal(d.expirySeconds, 600);
  assert.ok(d.timestamp > 1_750_000_000);
  assert.equal(decodeBolt11(fakeBolt11("12".repeat(32), "lntbs25u")).amountMsat, 2_500_000);
  assert.equal(decodeBolt11(fakeBolt11("12".repeat(32), "lntb")).amountMsat, undefined);
  assert.equal(decodeBolt11(fakeBolt11("12".repeat(32), "lntb")).network, "testnet");
  assert.equal(decodeBolt11(fakeBolt11("12".repeat(32), "lnbcrt1m", { expirySeconds: 86_400 })).expirySeconds, 86_400);
  assert.throws(() => decodeBolt11(fakeBolt11("12".repeat(32), "lnxx10n")), /network/);
  assert.throws(() => decodeBolt11(fakeBolt11("12".repeat(32), "lnbc15p")), /amount/); // pico amounts must be whole msat
});

test("reconcile: a buyer who paid and closed the tab is still marked paid", async () => {
  const backend = new FakeBackend();
  const store = new MemoryStore();
  const co = new Checkout({ backend, rates: rates(), catalog, store, shopName: "T", log: quiet });
  const o = await co.create([{ id: "hat", qty: 1 }]);
  backend.settle(o.paymentHash); // paid, but the page never polled again
  const r = await co.reconcile();
  assert.deepEqual(r.paid, [o.id]);
  assert.equal(store.get(o.id)!.status, "paid");
  assert.equal(store.get(o.id)!.proofVerified, true);
  assert.equal((await co.reconcile()).checked, 0); // paid orders aren't checked again
});

test("reconcile: money that arrives after expiry is caught and flagged", async () => {
  const backend = new FakeBackend();
  const store = new MemoryStore();
  const co = new Checkout({ backend, rates: rates(), catalog, store, shopName: "T", invoiceExpirySeconds: 1, log: quiet });
  const o = await co.create([{ id: "hat", qty: 1 }]);
  await new Promise((r) => setTimeout(r, 1100));
  assert.deepEqual((await co.reconcile()).expired, [o.id]);
  backend.settle(o.paymentHash); // the payment was in flight at the deadline
  const r = await co.reconcile();
  assert.deepEqual(r.paidAfterExpiry, [o.id]);
  assert.equal(store.get(o.id)!.status, "paid");
  assert.equal(store.get(o.id)!.paidAfterExpiry, true);
  // Old expired orders aren't checked forever.
  assert.equal((await co.reconcile({ lookbackMs: 0 })).checked, 0);
});

test("reconcile: a wallet that's down doesn't break the run", async () => {
  const store = new MemoryStore();
  const fb = new FakeBackend();
  let down = false;
  const flaky: LightningBackend = { name: "flaky", createInvoice: (r) => fb.createInvoice(r), lookupInvoice: async (h) => { if (down) throw new Error("relay down"); return fb.lookupInvoice(h); } };
  const co = new Checkout({ backend: flaky, rates: rates(), catalog, store, shopName: "T", invoiceExpirySeconds: 1, log: quiet });
  const o = await co.create([{ id: "hat", qty: 1 }]);
  down = true;
  const r = await co.reconcile();
  assert.deepEqual(r.failed, [{ id: o.id, reason: "wallet_error" }]);
  assert.equal(store.get(o.id)!.status, "pending");
  assert.deepEqual(r.stuck, []);
  await new Promise((res) => setTimeout(res, 1100));
  assert.deepEqual((await co.reconcile({ lookbackMs: 0 })).stuck, [o.id]); // past expiry and lookback: a person should look
  assert.equal(store.get(o.id)!.status, "pending"); // never guessed to be unpaid
});

test("reconcile: a bad payment proof is reported as such, not as 'wallet down'", async () => {
  const store = new MemoryStore();
  const fb = new FakeBackend();
  const liar: LightningBackend = { name: "liar", createInvoice: (r) => fb.createInvoice(r), lookupInvoice: async () => ({ settled: true, preimage: "cd".repeat(32) }) };
  const co = new Checkout({ backend: liar, rates: rates(), catalog, store, shopName: "T", log: quiet });
  const o = await co.create([{ id: "hat", qty: 1 }]);
  assert.deepEqual((await co.reconcile()).failed, [{ id: o.id, reason: "proof_mismatch" }]);
  assert.equal(store.get(o.id)!.status, "pending");
});

test("refund: request, then confirm with the preimage from the vendor's wallet", async () => {
  const { co, order } = await paidOrder();
  const inv = await buyerInvoice(order.sats);
  const r = co.requestRefund(order.id, inv.bolt11, "out of stock");
  assert.equal(r.status, "awaiting_vendor");
  assert.equal(r.sats, order.sats);
  await assert.rejects(co.confirmRefund(order.id, r.id, randomHex(32)), /doesn't match/);
  const done = await co.confirmRefund(order.id, r.id, inv.preimage);
  assert.equal(done.status, "refunded");
  await assert.rejects(co.confirmRefund(order.id, r.id, inv.preimage), /already refunded/);
});

test("refund: never more than was paid, counting refunds still waiting", async () => {
  const { co, order } = await paidOrder();
  const half = Math.floor(order.sats / 2);
  const a = await buyerInvoice(half);
  co.requestRefund(order.id, a.bolt11, "part");
  const tooMuch = await buyerInvoice(order.sats - half + 1);
  assert.throws(() => co.requestRefund(order.id, tooMuch.bolt11, "x"), /only \d+ of the/);
  const rest = await buyerInvoice(order.sats - half);
  co.requestRefund(order.id, rest.bolt11, "rest");
  const one = await buyerInvoice(1);
  assert.throws(() => co.requestRefund(order.id, one.bolt11, "x"), /only 0 of the/);
});

test("refund: cancelling a refund the vendor didn't pay frees its amount", async () => {
  const { co, order } = await paidOrder();
  const a = await buyerInvoice(order.sats);
  const r = co.requestRefund(order.id, a.bolt11, "x");
  const b = await buyerInvoice(order.sats);
  assert.throws(() => co.requestRefund(order.id, b.bolt11, "x"), /only 0 of the/);
  co.cancelRefund(order.id, r.id);
  assert.equal(co.requestRefund(order.id, b.bolt11, "x").status, "awaiting_vendor");
  assert.throws(() => co.cancelRefund(order.id, r.id), /already cancelled/);
});

test("refund: bad invoices are refused with a reason the vendor can act on", async () => {
  const { co, order } = await paidOrder();
  const mainnet = await buyerInvoice(10, { hrp: "lnbc" });
  assert.throws(() => co.requestRefund(order.id, mainnet.bolt11, "x"), /for mainnet, but this shop takes signet/);
  const noAmount = await buyerInvoice(undefined);
  assert.throws(() => co.requestRefund(order.id, noAmount.bolt11, "x"), /no amount/);
  const old = await buyerInvoice(10, { timestamp: Math.floor(Date.now() / 1000) - 7200 });
  assert.throws(() => co.requestRefund(order.id, old.bolt11, "x"), /expired/);
  const soon = await buyerInvoice(10, { expirySeconds: 120 });
  assert.throws(() => co.requestRefund(order.id, soon.bolt11, "x"), /under 5 minutes/);
  assert.throws(() => co.requestRefund(order.id, order.bolt11, "x"), /no amount|shop's own invoice/);
  assert.throws(() => co.requestRefund(order.id, "lnbc1garbage", "x"), /valid Lightning invoice/);
  const dup = await buyerInvoice(10);
  co.requestRefund(order.id, dup.bolt11, "x");
  assert.throws(() => co.requestRefund(order.id, dup.bolt11, "x"), /already recorded/);
});

test("refund: unpaid orders can't be refunded, and refunds never reach the browser or the logs", async () => {
  const lines: string[] = [];
  const backend = new FakeBackend();
  const store = new MemoryStore();
  const co = new Checkout({ backend, rates: rates(), catalog, store, shopName: "T", log: (e, f) => lines.push(e + JSON.stringify(f)) });
  const o = await co.create([{ id: "hat", qty: 1 }]);
  const inv = await buyerInvoice(10);
  assert.throws(() => co.requestRefund(o.id, inv.bolt11, "x"), /Only a paid order/);
  backend.settle(o.paymentHash);
  await co.reconcile();
  co.requestRefund(o.id, inv.bolt11, "x");
  const pub = await co.status(o.id);
  assert.equal("refunds" in pub, false);
  assert.ok(!lines.join("\n").includes(inv.bolt11));
});

test("refund: one invoice can't be a refund on two orders, or be another order's shop invoice", async () => {
  const store = new MemoryStore();
  const backend = new FakeBackend();
  const co = new Checkout({ backend, rates: rates(), catalog, store, shopName: "T", log: quiet });
  const a = await co.create([{ id: "hat", qty: 1 }]);
  const b = await co.create([{ id: "hat", qty: 1 }]);
  backend.settle(a.paymentHash);
  backend.settle(b.paymentHash);
  await co.reconcile();
  const inv = await buyerInvoice(10);
  const r = co.requestRefund(a.id, inv.bolt11, "x");
  assert.throws(() => co.requestRefund(b.id, inv.bolt11, "x"), /already recorded on another order/);
  co.cancelRefund(a.id, r.id); // the vendor didn't pay it: now it may be used once more
  assert.equal(co.requestRefund(b.id, inv.bolt11, "x").status, "awaiting_vendor");
  const pending = await co.create([{ id: "hat", qty: 1 }]);
  const shopInv = fakeBolt11(pending.paymentHash, `lntbs${10 * 10}n`, { expirySeconds: 3600 });
  assert.throws(() => co.requestRefund(a.id, shopInv, "x"), /one of the shop's own invoices/);
});

test("a slow reconcile never erases a refund recorded while it waited", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nc-"));
  try {
    const file = join(dir, "orders.json");
    const fb = new FakeBackend();
    let pause: (() => void) | undefined;
    const slow: LightningBackend = {
      name: "slow",
      createInvoice: (r) => fb.createInvoice(r),
      lookupInvoice: async (h) => { await new Promise<void>((res) => (pause = res)); return fb.lookupInvoice(h); },
    };
    const reconciler = new Checkout({ backend: slow, rates: rates(), catalog, store: new OrderStore(file), shopName: "T", log: quiet });
    const server = new Checkout({ backend: fb, rates: rates(), catalog, store: new OrderStore(file), shopName: "T", log: quiet });
    const o = await server.create([{ id: "hat", qty: 1 }]);
    fb.settle(o.paymentHash);
    const run = reconciler.reconcile(); // reads the order while it's still pending, then waits on the wallet
    await new Promise((r) => setTimeout(r, 10));
    assert.equal((await server.status(o.id)).status, "paid"); // meanwhile the page sees it paid...
    const inv = await buyerInvoice(10);
    const tool = new Checkout({ backend: new FakeBackend(), rates: rates(), catalog, store: new OrderStore(file), shopName: "T", log: quiet });
    tool.requestRefund(o.id, inv.bolt11, "x"); // ...and the vendor records a refund
    pause!();
    const r = await run;
    assert.deepEqual(r.paid, []); // not reported as "nobody saw it"
    assert.equal(new OrderStore(file).get(o.id)!.refunds!.length, 1); // the refund survived
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bolt11: an absurd expiry is refused", () => {
  const h = "12".repeat(32);
  assert.throws(() => decodeBolt11(fakeBolt11(h, "lntbs10n", { expirySeconds: 2 ** 40 })), /expiry is too long/);
  const ok = fakeBolt11(h, "lntbs10n", { expirySeconds: 600 });
  assert.equal(decodeBolt11(ok).expirySeconds, 600);
});

test("order file: the server and the refund tool don't overwrite each other", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nc-"));
  try {
    const file = join(dir, "orders.json");
    const { co, order } = await paidOrder(new OrderStore(file) as unknown as MemoryStore);
    const tool = new OrderStore(file); // a second process, e.g. npm run refund
    const t = tool.get(order.id)!;
    (t.refunds ??= []).push({ id: "abcd1234", createdAt: 1, bolt11: "x", paymentHash: "00", sats: 1, reason: "r", status: "awaiting_vendor" });
    tool.put(t);
    const o2 = await co.create([{ id: "hat", qty: 2 }]); // the server writes a new order afterwards
    assert.equal(new OrderStore(file).get(order.id)!.refunds!.length, 1);
    assert.ok(new OrderStore(file).get(o2.id));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preflight: test switches, a testnet wallet, open file modes and a stale rate all fail", async () => {
  const fb = new FakeBackend(); // makes signet-style invoices
  const staleRates = new RateService({ fallback: { nairaPerBtc: 85_000_000, asOf: "x" }, sources: [{ name: "down", fetch: async () => { throw new Error("offline"); } }] });
  const res = await preflight({
    env: { LN_BACKEND: "phoenixd", DEMO_MODE: "1", ALLOW_SPEND_PERMISSIONS: "1" },
    backend: () => fb,
    rates: staleRates,
    fileMode: (p) => (p === ".env" ? 0o644 : undefined),
  });
  const failed = res.filter((r) => !r.ok).map((r) => r.name);
  assert.deepEqual(failed.sort(), [".env is private", "Naira rate is fresh", "Test-only switches are off", "Wallet makes mainnet invoices"].sort());
});

test("preflight: a clean mainnet setup passes", async () => {
  const fb = new FakeBackend();
  const mainnet: LightningBackend = {
    name: "main",
    createInvoice: async (r) => {
      const inv = await fb.createInvoice(r);
      return { ...inv, bolt11: fakeBolt11(inv.paymentHash, "lnbc10n") };
    },
    lookupInvoice: (h) => fb.lookupInvoice(h),
  };
  const res = await preflight({ env: { LN_BACKEND: "phoenixd" }, backend: () => mainnet, rates: rates(), fileMode: () => 0o600 });
  assert.deepEqual(res.filter((r) => !r.ok), []);
  const fake = await preflight({ env: { LN_BACKEND: "fake" }, backend: () => fb, rates: rates(), fileMode: () => undefined });
  assert.deepEqual(fake.filter((r) => !r.ok).map((r) => r.name), ["Real wallet backend"]);
});
