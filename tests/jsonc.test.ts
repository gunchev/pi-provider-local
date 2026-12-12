import assert from "node:assert/strict";
import test from "node:test";

import { parseJsonc, stripJsonc } from "../src/jsonc.ts";

test("JSONC: line and block comments are stripped", () => {
  const text = '{\n  // line\n  "a": 1, /* block */ "b": 2\n}';
  assert.deepEqual(parseJsonc(text), { a: 1, b: 2 });
});

test("JSONC: comment-like sequences inside strings are left alone", () => {
  const text = '{"url": "http://example.com/x", "note": "/* not a comment */"}';
  assert.deepEqual(parseJsonc(text), { url: "http://example.com/x", note: "/* not a comment */" });
});

test("JSONC: a multi-line block comment spanning values is stripped", () => {
  const text = '{\n  "a": 1, /*\n  a note about b\n  */\n  "b": 2\n}';
  assert.deepEqual(parseJsonc(text), { a: 1, b: 2 });
});

test("JSONC: trailing commas before braces and brackets are removed", () => {
  const text = '{"a": [1, 2,], "b": {"c": 3,},}';
  assert.deepEqual(parseJsonc(text), { a: [1, 2], b: { c: 3 } });
});

test("JSONC: a comma inside a string is not treated as a trailing comma", () => {
  assert.deepEqual(parseJsonc('{"a": "x,}", "b": [1]}'), { a: "x,}", b: [1] });
});

test("JSONC: malformed JSON still throws", () => {
  assert.throws(() => parseJsonc("{invalid"));
});

test("JSONC: plain JSON is unchanged", () => {
  const text = '{"a": 1}';
  assert.equal(stripJsonc(text), text);
});

test("a UTF-8 BOM is ignored", () => {
  assert.deepEqual(parseJsonc("\uFEFF{ \"a\": 1 }"), { a: 1 });
});
