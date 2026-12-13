/**
 * The publish guard: npm publishes `file:`/`link:`/`workspace:` specs verbatim,
 * so a release must refuse them until pi-provider-kit is published.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function runGuard(directory: string): number | null {
  return spawnSync(process.execPath, [join(directory, "tools", "check-publish-deps.mjs")], {
    encoding: "utf8",
  }).status;
}

test("the publish guard refuses local dependency specs and allows a version range", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-publish-guard-"));
  try {
    mkdirSync(join(directory, "tools"));
    copyFileSync(join(ROOT, "tools", "check-publish-deps.mjs"), join(directory, "tools", "check-publish-deps.mjs"));
    const manifest = join(directory, "package.json");

    writeFileSync(manifest, JSON.stringify({ dependencies: { "pi-provider-kit": "file:../pi-provider-kit" } }));
    assert.equal(runGuard(directory), 1);

    writeFileSync(manifest, JSON.stringify({ peerDependencies: { "pi-provider-kit": "workspace:*" } }));
    assert.equal(runGuard(directory), 1);

    writeFileSync(manifest, JSON.stringify({ dependencies: { "pi-provider-kit": "^0.0.1" } }));
    assert.equal(runGuard(directory), 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
