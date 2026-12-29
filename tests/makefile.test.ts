import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const MAKEFILE = join(dirname(fileURLToPath(import.meta.url)), "..", "Makefile");
/** The packages that `make link` links (PI_PKGS in the Makefile). */
const PACKAGES = ["pi-coding-agent", "pi-ai"];

interface Workspace {
  checkout: string;
  piHome: string;
}

/** A checkout without sources and a pi home where pi 2.0.0 is installed beside 1.0.0. */
async function workspace(t: TestContext): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), "pi-provider-local-make-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  const piHome = join(root, "install");
  for (const version of ["1.0.0", "2.0.0"]) {
    await installPackages(join(piHome, "releases", version, "node_modules"), version);
  }
  await writeFile(join(piHome, "current-version"), "2.0.0\n", "utf8");
  await mkdir(join(checkout, "node_modules", "pi-provider-kit"), { recursive: true });
  await writeFile(join(checkout, "package.json"), "{}", "utf8");
  return { checkout, piHome };
}

/** Real package directories, as `npm install` leaves them. */
async function installPackages(nodeModules: string, version: string): Promise<void> {
  for (const name of PACKAGES) {
    const directory = join(nodeModules, "@earendil-works", name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({ name, version }), "utf8");
  }
}

function make({ checkout, piHome }: Workspace, ...args: string[]): Promise<{ code: number; output: string }> {
  const env = { ...process.env };
  // `make check PI_VER=...` hands its variables to every make below it.
  for (const name of ["MAKEFLAGS", "MAKEOVERRIDES", "MFLAGS", "MAKELEVEL", "PI_VER"]) delete env[name];
  return new Promise((resolve) => {
    const argv = ["-f", MAKEFILE, "-C", checkout, `PI_HOME=${piHome}`, ...args];
    execFile("make", argv, { env }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
      resolve({ code, output: `${stdout}${stderr}` });
    });
  });
}

test("make check-pi refuses a pi in node_modules that is not the installed one", async (t) => {
  const space = await workspace(t);
  await installPackages(join(space.checkout, "node_modules"), "1.0.0");
  const stale = await make(space, "check-pi");
  assert.notEqual(stale.code, 0);
  assert.match(stale.output, /node_modules has pi-[a-z-]+ 1\.0\.0, the installed pi is 2\.0\.0; run 'make link'/u);
  // Testing against another version on purpose still works.
  assert.equal((await make(space, "check-pi", "PI_VER=1.0.0")).code, 0);
});

test("make check-pi refuses a node_modules without pi", async (t) => {
  const result = await make(await workspace(t), "check-pi");
  assert.notEqual(result.code, 0);
  assert.match(result.output, /node_modules has no pi-[a-z-]+, the installed pi is 2\.0\.0; run 'make link'/u);
});

test("make check-pi refuses an installed version whose release is gone", async (t) => {
  const space = await workspace(t);
  await installPackages(join(space.checkout, "node_modules"), "2.0.0");
  assert.equal((await make(space, "check-pi")).code, 0);
  await rm(join(space.piHome, "releases", "2.0.0"), { recursive: true });
  const result = await make(space, "check-pi");
  assert.notEqual(result.code, 0);
  assert.match(result.output, /Error: pi 2\.0\.0 is not installed in /u);
});

test("make check-pi only prints a note where no pi is installed", async (t) => {
  const space = await workspace(t);
  await rm(space.piHome, { recursive: true });
  const result = await make(space, "check-pi");
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /Note: no installed pi in /u);
});

test("make link replaces a real install and an old link", async (t) => {
  const space = await workspace(t);
  const nodeModules = join(space.checkout, "node_modules");
  await installPackages(nodeModules, "1.0.0");
  // The first run meets the real install, the second one the links to 1.0.0.
  for (const [version, args] of [["1.0.0", ["PI_VER=1.0.0"]], ["2.0.0", []]] as const) {
    const result = await make(space, "link", ...args);
    assert.equal(result.code, 0, result.output);
    for (const name of PACKAGES) {
      const link = join(nodeModules, "@earendil-works", name);
      const release = join(space.piHome, "releases", version, "node_modules", "@earendil-works", name);
      assert.ok((await lstat(link)).isSymbolicLink());
      assert.equal(await readlink(link), release);
    }
  }
  assert.equal((await make(space, "check-pi")).code, 0);
  // Replacing a link leaves the release it pointed to alone.
  const old = join(space.piHome, "releases", "1.0.0", "node_modules", "@earendil-works", PACKAGES[0], "package.json");
  assert.equal(JSON.parse(await readFile(old, "utf8")).version, "1.0.0");
});

test("make link removes nothing when the release lacks a package", async (t) => {
  const space = await workspace(t);
  const nodeModules = join(space.checkout, "node_modules");
  await installPackages(nodeModules, "1.0.0");
  // The last package, so that a check made one by one would already have replaced the others.
  const missing = PACKAGES[PACKAGES.length - 1];
  await rm(join(space.piHome, "releases", "2.0.0", "node_modules", "@earendil-works", missing), { recursive: true });
  const result = await make(space, "link");
  assert.notEqual(result.code, 0);
  assert.match(result.output, new RegExp(`Error: pi 2\\.0\\.0 has no ${missing}`, "u"));
  for (const name of PACKAGES) {
    const manifest = await readFile(join(nodeModules, "@earendil-works", name, "package.json"), "utf8");
    assert.equal(JSON.parse(manifest).version, "1.0.0", name);
  }
});

test("make check compares the pi versions", async (t) => {
  const space = await workspace(t);
  await installPackages(join(space.checkout, "node_modules"), "1.0.0");
  const result = await make(space, "check");
  assert.notEqual(result.code, 0);
  assert.match(result.output, /run 'make link'/u);
});
