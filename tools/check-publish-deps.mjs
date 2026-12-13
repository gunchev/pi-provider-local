/**
 * Refuses to publish a package that depends on a local checkout.
 *
 * npm publishes a `file:` (and `link:`/`workspace:`/`portal:`) spec verbatim,
 * so a consumer would get a dependency it cannot install. The kit must be
 * published first - built to JS + .d.ts, because plain Node cannot type-strip a
 * package inside node_modules - and only then do the consumers declare a
 * version range. Run from `make publish` and from npm's `prepublishOnly` hook.
 */
import { readFileSync } from "node:fs";

const manifest = new URL("../package.json", import.meta.url);
const pkg = JSON.parse(readFileSync(manifest, "utf8"));
const deps = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies };
const local = Object.entries(deps).filter(([, spec]) => /^(file|link|workspace|portal):/u.test(String(spec)));

for (const [name, spec] of local) {
  console.error(`Error: dependency "${name}" is "${spec}" and npm would publish it as-is.`);
}
if (local.length > 0) {
  console.error("Publish pi-provider-kit first (compiled JS + .d.ts), then declare a version range.");
  process.exit(1);
}
