// Minimal JSONC support (PRD R1): strip line comments, block comments and
// trailing commas while leaving string literals untouched, then JSON.parse.
// Pure function; no pi imports.

/** Strip JSONC comments and trailing commas, preserving string literals. */
export function stripJsonc(input: string): string {
  let out = "";
  let i = 0;
  const n = input.length;
  let inString = false;
  while (i < n) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        // Copy the escaped character verbatim.
        if (i + 1 < n) {
          out += input[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && i + 1 < n && input[i + 1] === "/") {
      // Line comment: skip to (but not including) the next newline.
      while (i < n && input[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && i + 1 < n && input[i + 1] === "*") {
      // Block comment: skip past the closing marker.
      i += 2;
      while (i < n && !(input[i] === "*" && i + 1 < n && input[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return stripTrailingCommas(out);
}

/** Remove commas that directly precede a closing brace or bracket (whitespace allowed). */
function stripTrailingCommas(input: string): string {
  let out = "";
  let i = 0;
  const n = input.length;
  let inString = false;
  while (i < n) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        if (i + 1 < n) {
          out += input[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ",") {
      // Look ahead past whitespace for a closing bracket.
      let j = i + 1;
      while (j < n && /\s/u.test(input[j])) j += 1;
      if (j < n && (input[j] === "}" || input[j] === "]")) {
        i += 1; // Drop the comma.
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Parse JSONC text into a value; throws on malformed JSON. */
export function parseJsonc(input: string): unknown {
  // A UTF-8 BOM is legal at the start of a file but not in JSON.
  return JSON.parse(stripJsonc(input.replace(/^\uFEFF/u, "")));
}
