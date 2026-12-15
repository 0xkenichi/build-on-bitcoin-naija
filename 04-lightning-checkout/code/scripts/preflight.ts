// Pre-mainnet check: npm run preflight  (module 6)
// Uses the real .env. Makes one 1-sat invoice that nobody should pay.
import { statSync } from "node:fs";
import { RateService, backendFromEnv, preflight, MANUAL_CHECKS, NwcBackend } from "../src/kit/index.ts";
import { loadEnv } from "./env.ts";

loadEnv();
const fileMode = (p: string) => {
  try {
    return statSync(p).mode & 0o777;
  } catch {
    return undefined;
  }
};
let built: ReturnType<typeof backendFromEnv> | undefined;
const results = await preflight({
  env: process.env,
  backend: () => (built = backendFromEnv()),
  rates: new RateService({ fallback: { nairaPerBtc: 85_000_000, asOf: "19 Nov 2026" } }),
  fileMode,
});
if (built instanceof NwcBackend) built.close();

console.log("\n  Automatic checks");
for (const r of results) console.log(`  ${r.ok ? "✓" : "✗"} ${r.name}: ${r.detail}`);
console.log("\n  Check these yourself");
for (const m of MANUAL_CHECKS) console.log(`  ☐ ${m}`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `\n  ${failed} check(s) failed. Not ready for real money.\n` : "\n  Automatic checks passed. Tick the list above, then start small.\n");
process.exit(failed ? 1 : 0);
