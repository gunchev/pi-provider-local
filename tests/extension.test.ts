import test from "node:test";
import assert from "node:assert/strict";

import extension from "../src/extension.ts";

test("the extension exports a factory", () => {
  assert.equal(typeof extension, "function");
});
