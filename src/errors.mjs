export class JunctionError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'JunctionError';
    this.code = code;
    this.status = status;
  }
}

export function requireThat(condition, message, code = 'INVALID_ARGUMENT', status = 400) {
  if (!condition) throw new JunctionError(code, message, status);
}

export function requireString(value, field, { min = 1, max = 200 } = {}) {
  requireThat(typeof value === 'string', `${field} must be a string`);
  const trimmed = value.trim();
  requireThat(trimmed.length >= min && trimmed.length <= max, `${field} length must be ${min}..${max}`);
  return trimmed;
}

export function requireUtf8String(value, field, { minBytes = 1, maxBytes = 65536 } = {}) {
  requireThat(typeof value === 'string', `${field} must be a string`);
  const bytes = Buffer.byteLength(value, 'utf8');
  requireThat(bytes >= minBytes && bytes <= maxBytes, `${field} UTF-8 byte length must be ${minBytes}..${maxBytes}`);
  return value;
}

export function requireOptionalBoolean(value, fallback, field) {
  if (value === undefined) return fallback;
  requireThat(typeof value === 'boolean', `${field} must be a boolean`);
  return value;
}

const SLUG_RE = /^[a-z][a-z0-9-]{0,49}$/;

export function requireSlug(value, field) {
  const s = requireString(value, field, { min: 1, max: 50 });
  requireThat(SLUG_RE.test(s), `${field} must match ^[a-z][a-z0-9-]{0,49}$`);
  return s;
}

export function requirePlainObject(value, allowedKeys = null) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value), 'Expected JSON object');
  if (allowedKeys) {
    const allowed = new Set(allowedKeys);
    for (const key of Object.keys(value)) {
      requireThat(allowed.has(key), `Unexpected field: ${key}`);
    }
  }
  return value;
}

export function requireInt(value, fallback, min, max, field) {
  if (value === undefined) return fallback;
  requireThat(Number.isSafeInteger(value) && value >= min && value <= max, `${field} must be an integer ${min}..${max}`);
  return value;
}
