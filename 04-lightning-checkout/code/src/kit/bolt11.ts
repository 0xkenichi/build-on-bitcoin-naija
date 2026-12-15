// Read the payment hash straight out of a BOLT11 invoice, with no library.
// Why: the buyer's wallet pays the *invoice*, so the hash inside the invoice
// is the one that matters, not a hash some server tells you.
//
// A BOLT11 invoice is bech32 text: "lnbc" + amount, then "1", then 5-bit
// words. After a 35-bit timestamp come tagged fields: tag (5 bits), length
// (10 bits) and data. Tag "p" (value 1) holds the 256-bit payment hash.
// The last 104 words are the signature and the last 6 a checksum.

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function polymod(values: number[]): number {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk;
}

export type Bolt11Network = "mainnet" | "testnet" | "signet" | "regtest";

export interface DecodedBolt11 {
  network: Bolt11Network;
  /** Amount in millisatoshis, or undefined for a "pay any amount" invoice. */
  amountMsat?: number;
  timestamp: number; // unix seconds, when the invoice was made
  expirySeconds: number; // 3600 if the invoice doesn't say
  paymentHash: string; // hex
}

const NETWORKS: Record<string, Bolt11Network> = { bc: "mainnet", tb: "testnet", tbs: "signet", bcrt: "regtest" };
// Amount multipliers, in millisatoshis per unit: 1 BTC = 100,000,000,000 msat.
const MSAT_PER: Record<string, number> = { "": 100_000_000_000, m: 100_000_000, u: 100_000, n: 100, p: 0.1 };

/** Read the parts of a BOLT11 invoice the checkout needs. The signature is
 *  NOT checked: use this to sanity-check an invoice (network, amount,
 *  expiry, hash), not to prove who made it. Throws if the text isn't a
 *  valid invoice. */
export function decodeBolt11(invoice: string): DecodedBolt11 {
  const s = invoice.trim().toLowerCase().replace(/^lightning:/, "");
  const sep = s.lastIndexOf("1");
  if (!s.startsWith("ln") || sep < 3 || s.length - sep < 8) throw new Error("not a BOLT11 invoice");
  const hrp = s.slice(0, sep);
  const words = [...s.slice(sep + 1)].map((c) => {
    const v = CHARSET.indexOf(c);
    if (v < 0) throw new Error("bad character in invoice");
    return v;
  });
  // Checksum: catches typos and truncated copy-pastes.
  const hrpExpand = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat(0, [...hrp].map((c) => c.charCodeAt(0) & 31));
  if (polymod([...hrpExpand, ...words]) !== 1) throw new Error("invoice checksum failed");

  // The human-readable part: "ln" + network + optional amount, e.g. lnbc106210n.
  const m = hrp.slice(2).match(/^(bcrt|bc|tbs|tb)(?:(\d+)([munp]?))?$/);
  if (!m) throw new Error("unknown invoice network or amount");
  const network = NETWORKS[m[1]];
  let amountMsat: number | undefined;
  if (m[2] !== undefined) {
    if (m[2].length > 1 && m[2].startsWith("0")) throw new Error("bad invoice amount");
    const raw = Number(m[2]) * MSAT_PER[m[3]];
    if (!Number.isSafeInteger(Math.round(raw)) || raw <= 0 || (m[3] === "p" && Number(m[2]) % 10 !== 0)) {
      throw new Error("bad invoice amount");
    }
    amountMsat = Math.round(raw);
  }

  const data = words.slice(0, -6 - 104); // drop checksum and signature
  let timestamp = 0;
  for (let k = 0; k < 7; k++) timestamp = timestamp * 32 + data[k];
  let paymentHash: string | undefined;
  let expirySeconds = 3600;
  let i = 7; // skip the timestamp
  while (i + 3 <= data.length) {
    const tag = data[i];
    const len = (data[i + 1] << 5) | data[i + 2];
    if (i + 3 + len > data.length) throw new Error("invoice field runs past the end");
    const field = data.slice(i + 3, i + 3 + len);
    if (tag === 1 && len === 52 && paymentHash === undefined) {
      // 52 words x 5 bits = 260 bits; the hash is the first 256.
      let bits = "";
      for (const w of field) bits += w.toString(2).padStart(5, "0");
      paymentHash = bits.slice(0, 256).match(/.{8}/g)!.map((b) => parseInt(b, 2).toString(16).padStart(2, "0")).join("");
    }
    if (tag === 6) {
      // "x": expiry in seconds. 7 words = 35 bits, about 1,000 years: plenty.
      if (len > 7) throw new Error("invoice expiry is too long");
      expirySeconds = field.reduce((n, w) => n * 32 + w, 0);
    }
    i += 3 + len;
  }
  if (!paymentHash) throw new Error("invoice has no payment hash");
  return { network, amountMsat, timestamp, expirySeconds, paymentHash };
}

/** Returns the invoice's payment hash as hex. Throws if the text isn't a valid invoice. */
export function paymentHashFromBolt11(invoice: string): string {
  return decodeBolt11(invoice).paymentHash;
}

/** Test helper: build a bech32 string shaped like a BOLT11 invoice (timestamp,
 *  "p" field, dummy signature, valid checksum). NOT payable: the signature is zeros. */
export function fakeBolt11(paymentHashHex: string, hrp = "lntbs", opts: { timestamp?: number; expirySeconds?: number } = {}): string {
  const bits = [...paymentHashHex.match(/../g)!].map((b) => parseInt(b, 16).toString(2).padStart(8, "0")).join("") + "0000";
  const hashWords = bits.match(/.{5}/g)!.map((b) => parseInt(b, 2)); // 52 words
  const ts = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const tsWords = Array.from({ length: 7 }, (_, i) => (ts >>> (5 * (6 - i))) & 31);
  const expiry: number[] = [];
  if (opts.expirySeconds !== undefined) {
    for (let n = opts.expirySeconds; n > 0; n = Math.floor(n / 32)) expiry.unshift(n % 32);
    if (!expiry.length) expiry.push(0);
  }
  const expiryField = expiry.length ? [6, expiry.length >> 5, expiry.length & 31, ...expiry] : [];
  const data = [...tsWords, 1, 52 >> 5, 52 & 31, ...hashWords, ...expiryField, ...new Array(104).fill(0)];
  const hrpExpand = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat(0, [...hrp].map((c) => c.charCodeAt(0) & 31));
  const mod = polymod([...hrpExpand, ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return hrp + "1" + [...data, ...checksum].map((v) => CHARSET[v]).join("");
}
