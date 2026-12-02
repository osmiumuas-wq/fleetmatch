// RFC 8785 JSON Canonicalization Scheme (JCS).
// Deterministic serialisation is what makes evidence hashes reproducible on the
// driver device, the API server and any third-party auditor.

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function serializeNumber(n: number): string {
  if (!Number.isFinite(n)) throw new TypeError('JCS: non-finite numbers are not allowed');
  // ECMAScript Number.prototype.toString matches the RFC 8785 number format.
  return Object.is(n, -0) ? '0' : String(n);
}

export function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return serializeNumber(value);
    case 'bigint':
      return value.toString();
    case 'string':
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((v) => canonicalize(v === undefined ? null : v)).join(',')}]`;
      if (value instanceof Date) return JSON.stringify(value.toISOString());
      const obj = value as Record<string, unknown>;
      // RFC 8785 sorts by UTF-16 code units, which is JavaScript's default string ordering.
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`;
    }
    default:
      throw new TypeError(`JCS: unsupported type ${typeof value}`);
  }
}
