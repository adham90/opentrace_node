const DEFAULT_PATTERNS: [string, RegExp][] = [
  // Match either 4 groups of 4 digits separated by a single space/hyphen
  // (canonical card formatting) or 15-16 consecutive digits. This avoids
  // redacting 13-digit epoch-ms timestamps and shorter numeric IDs.
  ["credit_card", /\b(?:\d{4}[ -]){3}\d{4}\b|\b\d{15,16}\b/g],
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  ["ssn", /\b\d{3}-\d{2}-\d{4}\b/g],
  ["phone", /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g],
  ["bearer_token", /Bearer\s+[A-Za-z0-9\-._~+/]+=*/g],
  ["api_key", /(?:sk|pk|api[_-]?key)[_-][A-Za-z0-9_]{20,}/gi],
];

const SENSITIVE_KEYS = new Set([
  "password",
  "passwd",
  "secret",
  "token",
  "api_key",
  "apikey",
  "authorization",
  "auth_token",
  "access_token",
  "refresh_token",
  "credit_card",
  "card_number",
  "cvv",
  "ssn",
]);

const REDACTED = "[REDACTED]";
const CIRCULAR = "[Circular]";
const MAX_DEPTH = 20;

export function scrub(obj: unknown, extraPatterns: RegExp[] = []): unknown {
  return scrubValue(obj, extraPatterns, new WeakSet<object>(), 0);
}

function scrubValue(obj: unknown, extraPatterns: RegExp[], seen: WeakSet<object>, depth: number): unknown {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === "string") return scrubString(obj, extraPatterns);
  if (typeof obj !== "object") return obj;

  // Guard against circular references and pathologically deep structures so a
  // single bad metadata object can never blow the stack and drop the payload.
  if (seen.has(obj)) return CIRCULAR;
  if (depth >= MAX_DEPTH) return REDACTED;

  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      return obj.map((item) => scrubValue(item, extraPatterns, seen, depth + 1));
    }
    return scrubObject(obj as Record<string, unknown>, extraPatterns, seen, depth);
  } finally {
    // Backtrack so shared (non-cyclic) references aren't mistaken for cycles.
    seen.delete(obj);
  }
}

function scrubString(value: string, extraPatterns: RegExp[]): string {
  let result = value;
  for (const [, pattern] of DEFAULT_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }
  for (const pattern of extraPatterns) {
    result = result.replace(pattern, REDACTED);
  }
  return result;
}

function scrubObject(
  obj: Record<string, unknown>,
  extraPatterns: RegExp[],
  seen: WeakSet<object>,
  depth: number,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      result[key] = REDACTED;
    } else {
      result[key] = scrubValue(obj[key], extraPatterns, seen, depth + 1);
    }
  }
  return result;
}
