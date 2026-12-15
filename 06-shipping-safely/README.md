# Module 6: Shipping safely

Modules 4 and 5 got a buyer from "Pay with ⚡ Lightning" to a receipt. This module is about everything after that, and everything that goes wrong around it:

- **Payment states:** a buyer who paid and closed the tab, and money that arrives just after an order expired.
- **Refunds without custody:** paying a buyer back when your server can't spend, and shouldn't.
- **Testing before mainnet:** one command that checks the real server before a vendor takes real money.

The code is part of the kit in [`04-lightning-checkout/code`](../04-lightning-checkout/code), because a shop needs all of it together. Nothing here costs money: every test uses a fake wallet.

**You need:** modules 4 and 5 done, and about an hour and a half.

```bash
cd 04-lightning-checkout/code
npm install
npm run selftest      # 32 offline tests; the 16 in test/safety.test.ts are this module's
```

## 1. Payment states

An order in the kit is in one of three states:

```
           paid ──────────────▶ refunds (awaiting_vendor → refunded, or cancelled)
          ▲
pending ──┤
          ▼
           expired ──(late payment, caught by reconcile)──▶ paid, flagged paidAfterExpiry
```

The page asks the server "is it paid yet?" every couple of seconds, and the server asks the wallet. That works while the page is open. Two things slip through:

**The buyer who paid and closed the tab.** On a phone this is common: the wallet app opens, the payment goes through, and the buyer never comes back to the browser. Nobody asks the server again, so the order sits at `pending` even though the vendor has the money.

**Money that arrives after expiry.** The buyer's wallet can send a payment a second before the invoice expires and have it settle a few seconds after. Or the server was down at the deadline. The order says `expired`, but the money arrived.

Both are fixed the same way: ask the wallet again, on a timer, instead of waiting for a page to ask.

```bash
npm run reconcile
# 2026-12-15T11:43:32Z checked 3: 1 paid, 1 paid after expiry, 1 expired, 0 failed
#   PAID (nobody saw it): order 1597305b… Fulfil it.
#   PAID AFTER EXPIRY: order 8c2e41d0… Fulfil it or refund it (npm run refund).
```

It also tells two kinds of failure apart. **"Could not reach the wallet"** means try again next run. **"Wallet said paid with a bad proof"** means the wallet's preimage doesn't hash to the invoice: check the payment in the wallet app before shipping anything. A pending order the wallet still can't answer for 48 hours after it expired is listed as **STUCK** for a person to look up. The kit never guesses it was unpaid.

`Checkout.reconcile()` looks at every `pending` order and every order that expired in the last 48 hours. If the wallet says it's paid, the order becomes `paid`; if it had already been marked `expired`, it also gets `paidAfterExpiry: true` so the vendor knows to honour it or refund it. If the wallet is down, that order is listed as `failed` and checked again on the next run.

While it waits on the wallet, the page or the refund tool may change the same order. So `reconcile` never writes back the copy it started with: every change goes through `Store.update()`, which takes a lock, reads the latest copy, changes it and saves it. An order someone else already marked paid isn't reported again. Run it from cron:

```
*/5 * * * * cd /srv/shop && npm run -s reconcile >> logs/reconcile.log
```

**Why a "late" payment is still the vendor's to honour:** the buyer did nothing wrong. Their money is in the vendor's wallet. Ship the order, or give the money back. Never keep it and call it expired.

## 2. Refunds without custody

Lightning has no "reverse payment" and no chargeback. To refund, money has to go the other way, as a new payment from the vendor to the buyer.

The tempting shortcut is to let the shop's server pay refunds. Don't. The whole safety model of modules 4 and 5 is that the server's wallet connection can **only receive**: if the server is stolen, an attacker can make invoices but can't move a single sat. A server that can pay refunds can pay anyone.

So the kit splits the job:

| Who | Does what |
|---|---|
| **Buyer** | Makes an invoice for the refund amount in their own wallet ("Receive" → amount → copy) and sends it to the vendor |
| **The kit** (`npm run refund`) | Checks that invoice, records the refund, and later checks the proof |
| **Vendor** | Pays the invoice from their own wallet app, then copies the payment preimage from the wallet's payment details |

```bash
npm run refund -- list
npm run refund -- request <orderId> <buyer's invoice> "out of stock"
#   Refund 44e52f0c recorded: 2942 sats back to the buyer.
#   Now pay this invoice from the VENDOR's wallet app …
npm run refund -- confirm <orderId> 44e52f0c <preimage>
#   Refund 44e52f0c confirmed: 2942 sats, proof checked.
```

The refund tool never reads the wallet settings at all. It works on the orders file and nothing else.

### What the kit checks on a buyer's refund invoice
`checkRefundInvoice()` in [`refunds.ts`](../04-lightning-checkout/code/src/kit/refunds.ts) reads the invoice with the same no-library decoder from module 4 (now `decodeBolt11()`, which also reads the network, amount and expiry) and refuses it, with a reason the vendor can act on, if:

1. **The order isn't paid.** You can't refund money you never got.
2. **It's for the wrong network.** A testnet invoice on a mainnet shop can't be paid, and a mix-up usually means the buyer sent the wrong thing.
3. **It has no amount.** "Pay any amount" invoices invite mistakes. Ask for the exact refund.
4. **It asks for more than is left.** The cap is what the buyer paid, minus refunds already paid **or still waiting**. A waiting refund counts even if its invoice has expired, because the vendor may have paid it and not recorded it yet. That's the double-refund trap, and the kit closes it.
5. **It's one of the shop's own invoices,** for this order or any other, pasted back by mistake.
6. **It's already recorded,** on this order or another. One payment can only be one refund, so it can't "prove" refunds on two orders.
7. **It expires in under 5 minutes.** The vendor needs time to open their wallet.

### The preimage is the refund receipt too
Module 4's big idea works backwards here. When the vendor's wallet pays the buyer's invoice, the wallet gets the preimage, and its SHA-256 must equal the payment hash inside the buyer's invoice. `confirmRefund()` checks exactly that. A refund marked `refunded` comes with proof the buyer can check themselves, the same way their receipt did.

If the vendor didn't pay a waiting refund (the buyer sent a new invoice, or changed their mind), they check their wallet history first, then `npm run refund -- cancel <orderId> <refundId>`. Only then does its amount become refundable again.

### Naira or sats?
The buyer paid ₦9,000, which was 10,589 sats at the time. A week later 10,589 sats might be ₦8,400 or ₦9,800. The kit caps refunds in sats (it can't refund more sats than it received), and the vendor decides the policy: refund the sats that were paid, or the naira value at today's rate. Whichever it is, **write it on the site** before the first sale.

## 3. Testing before mainnet

Everything in modules 4 and 5 ran on test wallets. Before a vendor takes real money, run this on the real server with the real `.env`:

```bash
npm run preflight
```

```
  Automatic checks
  ✓ Real wallet backend: LN_BACKEND=nwc
  ✓ Test-only switches are off: none set
  ✓ .env is private: mode 600
  ✓ Wallet connection is receive-only: make_invoice, lookup_invoice
  ✓ Wallet makes mainnet invoices: got a mainnet invoice
  ✓ Invoice matches its payment hash: checked the hash inside the invoice
  ✓ Wallet answers lookups: unpaid, as expected
  ✓ Naira rate is fresh: coingecko: ₦… per BTC

  Check these yourself
  ☐ The site is served over HTTPS …
  ☐ You paid a ₦200 test order from a real wallet, saw the receipt, then refunded it …
  …
```

It makes one 1-sat invoice (don't pay it) to prove the wallet is reachable and on the right network, and fails with exit code 1 if anything is wrong. The commonest real mistakes it catches:

- **A testnet wallet left in** after testing. Buyers' mainnet wallets can't pay a testnet invoice, so every checkout fails.
- **`DEMO_MODE=1` or `ALLOW_SPEND_PERMISSIONS=1` left on** from the demo.
- **An NWC wallet connection that can spend.** (For phoenixd it can't tell the limited password from the full one, so that's on the manual list.)
- **`.env` or the orders file readable by other users** on the server (`chmod 600`).
- **A stale naira rate,** because every rate API is unreachable from the server.

To run it against a test node on purpose, set `EXPECT_NETWORK=testnet` (or `signet`, `regtest`).

### The ₦200 rule
After preflight passes: add a ₦200 item, pay it from your own real wallet, check the receipt, then refund it to yourself with `npm run refund`. You've now run every money path the shop has, for ₦200. Then remove the item.

## Never holding users' money

This is the rule under the whole course. Read it as a checklist:

- **Payments go straight to the vendor's wallet.** The developer's server never holds a balance, so there's nothing to steal from it and nothing to freeze.
- **The server's wallet connection can only receive.** It can't pay refunds, payouts or "withdrawals". People do those in their own wallet apps.
- **The developer never has the vendor's keys or seed phrase.** If a vendor offers them, say no.
- **Converting sats to naira is the vendor's own choice,** done with an exchange or a trade they pick. The kit doesn't touch it, and neither should the developer.

The day a design needs the server to spend, stop and ask why. That's when it stops being a checkout and starts being someone else's bank.

## How the kit changed in this module

| File | What's new |
|---|---|
| `src/kit/bolt11.ts` | `decodeBolt11()`: network, amount, timestamp and expiry, as well as the payment hash |
| `src/kit/checkout.ts` | `reconcile()`, `requestRefund()`, `confirmRefund()`, `cancelRefund()`; `paidAfterExpiry` |
| `src/kit/refunds.ts` | `checkRefundInvoice()`: the seven checks above |
| `src/kit/preflight.ts` | The pre-mainnet checks, written to be tested offline |
| `src/kit/store-file.ts` | `update()`: every change takes a lock file, reads the latest copy, changes it and writes it atomically, so the server, `reconcile` and the refund tool can run at the same time |
| `scripts/reconcile.ts`, `scripts/refund.ts`, `scripts/preflight.ts` | The three commands |
| `test/safety.test.ts` | 16 offline tests for all of it, including a slow `reconcile` racing a refund |

Refunds stay on the server side only: they're never sent to the browser, and like everything else, the logs hold ids, states and amounts, never invoices or preimages.

## Constraints
- **The vendor runs the refund commands** on the server (or over SSH). A small admin page would be friendlier; it needs a login, which this course doesn't cover yet.
- **The orders file is for one small shop.** Every request reads the whole file. Use a database for more, and give it an `update()` that changes an order in one transaction.
- **Preflight can't tell a phoenixd limited password from the full one,** so that's on the manual list.
- **Not audited.** Start small.

## Exercises
1. Send the vendor a WhatsApp or Telegram message when `reconcile` finds a payment nobody saw.
2. Add a `--naira` option to `npm run refund -- request` that shows what the refund is worth at today's rate next to the sats.
3. Make `reconcile` stop checking an order after 10 failed lookups in a row, and list it for a human to look at.
4. Write a test that proves an order can't be refunded twice by two refund requests made at the same moment.

**Next:** modules 2 and 3 (reading the chain, and BTCPay Server), then the Lagos build sessions.
