/**
 * dsh-heic-preview client bundle builder.
 *
 * Inlines `lib/heic-core.mjs` into `src/client-src.js` at `/*__HEIC_CORE__*\/`
 * to produce the zero-dependency DSH browser bundle `lib/client.js`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const template = readFileSync(join(root, "src", "client-src.js"), "utf8");
const core = readFileSync(join(root, "lib", "heic-core.mjs"), "utf8").replace(
  /^export (?=async function |function |const |let |var )/gm,
  "",
);

if (!template.includes("/*__HEIC_CORE__*/")) {
  console.error("build-client: placeholder /*__HEIC_CORE__*/ missing from src/client-src.js");
  process.exit(1);
}

const output = template.replace("/*__HEIC_CORE__*/", () => core);
const target = join(root, "lib", "client.js");

if (process.argv.includes("--check")) {
  const current = readFileSync(target, "utf8");
  if (current !== output) {
    console.error("build-client --check: lib/client.js is out of sync. Run `npm run build`.");
    process.exit(1);
  }
  console.log("build-client: lib/client.js is up to date.");
} else {
  writeFileSync(target, output);
  console.log(`build-client: wrote ${target} (${output.length} bytes)`);
}
