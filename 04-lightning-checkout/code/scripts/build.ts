// Bundle the browser code with esbuild. Prints the size a phone downloads.
import { build } from "esbuild";
import { readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";

await build({
  entryPoints: { shop: "src/browser/shop.ts", hosted: "src/browser/hosted.ts", "naija-checkout": "src/browser/checkout.ts", "nwc-pay": "src/browser/nwc-pay.ts" },
  outdir: "public/dist",
  bundle: true,
  format: "esm",
  minify: true,
  target: ["es2022", "chrome92", "safari15"],
  logLevel: "warning",
});
const kb = (f: string) => (gzipSync(readFileSync(f)).length / 1024).toFixed(1) + " KB gzipped";
for (const f of ["public/dist/shop.js", "public/shop.css", "public/naija-checkout.css", "public/index.html", "public/dist/nwc-pay.js", "public/dist/hosted.js"]) {
  statSync(f);
  console.log(`  ${f.padEnd(26)} ${kb(f)}${f.includes("nwc") ? "  (only loaded if the buyer picks NWC)" : ""}`);
}

// Page-weight budget: what a buyer's phone downloads to open the shop.
// `npm run budget` fails the build (and CI) if it grows past 20 KB gzipped.
const SHOP_PAGE = ["public/dist/shop.js", "public/shop.css", "public/naija-checkout.css", "public/index.html"];
const BUDGET_KB = 20;
const total = SHOP_PAGE.reduce((s, f) => s + gzipSync(readFileSync(f)).length, 0) / 1024;
console.log(`  shop page total           ${total.toFixed(1)} KB gzipped (budget ${BUDGET_KB} KB)`);
if (process.argv.includes("--budget") && total > BUDGET_KB) {
  console.error(`Shop page is ${total.toFixed(1)} KB gzipped, over the ${BUDGET_KB} KB budget.`);
  process.exit(1);
}
