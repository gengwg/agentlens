const MASK = '[REDACTED:connection-string]"';

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * Read `text` as the next piece of a JSON document, starting inside a string or
 * just after one. Returns whether it ends inside a string, or undefined when no
 * JSON document continues like this.
 */
function scan(text: string, inString: boolean): boolean | undefined {
  let last = '"';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') (inString = false), (last = c);
    } else if (c === '"') {
      if (!"{[,:".includes(last)) return undefined;
      inString = true;
    } else if (!" \t\r\n".includes(c)) {
      if (last === '"' && !",:}]".includes(c)) return undefined;
      if (!/[{}[\],:\d.+\-eEtrufalsn]/.test(c)) return undefined;
      last = c;
    }
  }
  return inString;
}

function repair(raw: string): string | undefined {
  // After each mask, a quote either ends the string or belongs to its content.
  const [head, ...rest] = raw.split(MASK);
  const fits = (i: number, ends: boolean) => scan(rest[i], !ends) === i < rest.length - 1;
  const ends: boolean[] = [];
  for (let steps = 0; steps < 10_000 + 2 * rest.length; steps++) {
    if (ends.length === rest.length) {
      const text = head + rest.map((part, i) => MASK.slice(0, -1) + (ends[i] ? '"' : '\\"') + part).join("");
      const value = parse(text);
      if (value !== undefined) return repairInside(value) ? JSON.stringify(value) : text;
    } else if (fits(ends.length, true)) {
      ends.push(true);
      continue;
    } else if (fits(ends.length, false)) {
      ends.push(false);
      continue;
    }
    // Dead end: go back to the last quote that could also have been content.
    while (ends.length && !(ends.at(-1) && fits(ends.length - 1, false))) ends.pop();
    if (!ends.length) return undefined;
    ends[ends.length - 1] = false;
  }
  return undefined;
}

// Tool arguments are often JSON kept in a string, broken in the same way.
function repairInside(value: any): boolean {
  let changed = false;
  if (value === null || typeof value !== "object") return changed;
  for (const [key, inner] of Object.entries(value)) {
    if (typeof inner !== "string") changed = repairInside(inner) || changed;
    else if (inner.includes(MASK) && /^\s*[{[]/.test(inner) && parse(inner) === undefined) {
      const fixed = repair(inner);
      if (fixed !== undefined) (value[key] = fixed), (changed = true);
    }
  }
  return changed;
}

/**
 * Restore the backslashes that masking removed before a quote. Text that cannot
 * be read as JSON either way is kept as the content of a valid object: still
 * readable in the trace, and no longer able to break a query.
 */
export const repairMaskedJson = (raw: string): string => repair(raw) ?? JSON.stringify({ content: raw });
