import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

async function typescriptFiles(directory: string): Promise<string[]> {
  const entries = await readdir(join(root, directory), { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(directory, entry.name));
}

test("style: every TypeScript file is LF, 2-space indented and 120 columns", async () => {
  const files = [...(await typescriptFiles("src")), ...(await typescriptFiles("tests"))];
  assert.ok(files.length > 0);
  for (const file of files) {
    const content = await readFile(join(root, file), "utf8");
    assert.equal(content.includes("\r"), false, `${file} contains CR`);
    assert.equal(content.includes("\t"), false, `${file} contains a tab`);
    assert.equal(content.endsWith("\n"), true, `${file} has no trailing newline`);
    assert.equal(content.endsWith("\n\n"), false, `${file} has more than one trailing newline`);
    for (const [index, line] of content.split("\n").entries()) {
      assert.ok(line.length <= 120, `${file}:${index + 1} is ${line.length} columns`);
      assert.equal(line.endsWith(" "), false, `${file}:${index + 1} has trailing whitespace`);
    }
  }
});

test("architecture: the generic provider lifecycle comes from pi-provider-kit", async () => {
  const sources = await typescriptFiles("src");
  const contents = await Promise.all(sources.map((file) => readFile(join(root, file), "utf8")));
  const combined = contents.join("\n");
  assert.equal(combined.includes('from "pi-provider-kit"'), true, "no source imports the kit");
  for (const duplicate of [
    "export function globMatch",
    "export function withDeadline",
    "export function apiKeyOf",
    "export function storedModels",
    "export function publishCatalog",
    "function matchesAnyGlob",
    "function completeModel",
    "function fetchJson",
  ]) {
    assert.equal(combined.includes(duplicate), false, `local copy of ${duplicate}`);
  }
});
