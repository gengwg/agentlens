const MASK = "[REDACTED:connection-string]";
// The backslashes before a quote at each depth of JSON inside JSON.
const ESCAPES = ["", "\\", "\\\\\\", "\\\\\\\\\\\\\\"];

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

// Tool arguments are often JSON kept in a string. A guess one level too shallow
// still parses on the outside and breaks what is inside.
const innerJsonParses = (value: unknown): boolean => {
  if (typeof value === "string") {
    if (!value.includes(MASK) || !/^\s*[{[]/.test(value)) return true;
    const inner = parse(value);
    return inner !== undefined && innerJsonParses(inner);
  }
  return value === null || typeof value !== "object" || Object.values(value).every(innerJsonParses);
};

function* guesses(gaps: number) {
  // Many quotes in one text nearly always sit at the same depth.
  for (const escape of ESCAPES) yield Array<string>(gaps).fill(escape);
  for (let n = 0; n < ESCAPES.length ** gaps; n++)
    yield Array.from({ length: gaps }, (_, gap) => ESCAPES[Math.floor(n / ESCAPES.length ** gap) % ESCAPES.length]);
}

/**
 * Restore the backslashes that masking removed before a quote. Whether a quote
 * was escaped, and how deeply, is not recorded, so try the possibilities until
 * the text parses. Text that never does is kept as the content of a valid
 * object: still readable in the trace, and no longer able to break a query.
 */
export function repairMaskedJson(raw: string): string {
  const parts = raw.split(MASK + '"');
  let budget = 50_000_000; // characters parsed, so one huge row cannot stall startup
  let outerOnly: string | undefined;
  for (const escapes of guesses(parts.length - 1)) {
    if ((budget -= raw.length) < 0) break;
    const text = parts.reduce((done, part, i) => done + MASK + escapes[i - 1] + '"' + part);
    const value = parse(text);
    if (value === undefined) continue;
    if (innerJsonParses(value)) return text;
    outerOnly ??= text;
  }
  return outerOnly ?? JSON.stringify({ content: raw });
}
