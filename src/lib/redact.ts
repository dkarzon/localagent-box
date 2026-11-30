/**
 * Redaction applied wherever run output is written to disk or streamed
 * (logs, events, transcripts, agent records, SSE). Patterns catch well-known
 * credential shapes; `registerSecret` adds exact values known to this process
 * (API token, provider keys, GitHub installation tokens).
 */

const MASK = '***';
const MIN_SECRET_LENGTH = 8;

const PATTERNS: ReadonlyArray<{ re: RegExp; replacement: string }> = [
  // PEM first: its body could otherwise be partly matched by shorter patterns.
  {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: MASK,
  },
  { re: /x-access-token:[^@\s]+@/g, replacement: 'x-access-token:***@' },
  { re: /AUTHORIZATION: basic [A-Za-z0-9+/=]+/gi, replacement: 'AUTHORIZATION: basic ***' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, replacement: MASK },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, replacement: MASK },
  { re: /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/g, replacement: 'Bearer ***' },
  { re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, replacement: MASK },
  { re: /\b[a-f0-9]{32}\.[A-Za-z0-9_-]{16,}\b/g, replacement: MASK },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replacement: MASK },
  {
    re: /\b(postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|mssql):\/\/([^:/\s@]+):([^@\s]+)@/g,
    replacement: '$1://$2:***@',
  },
];

/** Longest first, so a secret that contains another is masked whole. */
let registeredSecrets: string[] = [];

/** Mask this exact value wherever it appears. Values shorter than 8 characters are ignored. */
export function registerSecret(value: string | null | undefined): void {
  if (typeof value !== 'string') {
    return;
  }
  const secret = value.trim();
  if (secret.length < MIN_SECRET_LENGTH || registeredSecrets.includes(secret)) {
    return;
  }
  registeredSecrets = [...registeredSecrets, secret].sort((a, b) => b.length - a.length);
}

/** Test seam: forget registered secrets. */
export function clearRegisteredSecrets(): void {
  registeredSecrets = [];
}

export function redactText(s: string): string {
  if (!s) {
    return s;
  }
  let out = s;
  for (const secret of registeredSecrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join(MASK);
    }
  }
  for (const { re, replacement } of PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

/** Copy of `v` with every string (including object keys' values, nested) redacted. */
export function redactDeep<T>(v: T): T {
  if (typeof v === 'string') {
    return redactText(v) as T;
  }
  if (Array.isArray(v)) {
    return v.map((item) => redactDeep(item)) as T;
  }
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(v as Record<string, unknown>)) {
      out[key] = redactDeep(value);
    }
    return out as T;
  }
  return v;
}
