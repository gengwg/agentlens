// Very short quotes match unrelated text too easily to support a finding.
export const MIN_EVIDENCE_QUOTE_LENGTH = 8;

// Quotes are copied out of JSON tool output, so compare modulo JSON escaping
// (an escaped newline counts as a space) and runs of whitespace.
export const normalizeEvidenceQuote = (s: string) => s.replace(/\\+[nrt]/g, " ").replace(/\\/g, "").replace(/\s+/g, " ").trim();

// JSON text, not just string values: the trace tools show tool arguments as
// JSON, so a quote can include keys and the quotes around a value.
export function evidenceTexts(events: { raw: unknown }[]): string[] {
  return events.map((event) => {
    try {
      return normalizeEvidenceQuote(JSON.stringify(event.raw) ?? "");
    } catch {
      return "";
    }
  });
}

export function quoteInTexts(texts: string[], quote: string): boolean {
  const needle = normalizeEvidenceQuote(quote);
  return needle.length >= MIN_EVIDENCE_QUOTE_LENGTH && texts.some((text) => text.includes(needle));
}

export function quoteInTrace(events: { raw: unknown }[], quote: string): boolean {
  return quoteInTexts(evidenceTexts(events), quote);
}
