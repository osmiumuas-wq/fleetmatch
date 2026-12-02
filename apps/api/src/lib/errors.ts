// Typed application errors and PostgreSQL error translation.

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (code: string, message: string, details?: Record<string, unknown>) => new AppError(400, code, message, details);
export const unauthenticated = (message = 'Authentication required') => new AppError(401, 'UNAUTHENTICATED', message);
export const forbidden = (message = 'You do not have permission to do this', code = 'FORBIDDEN') => new AppError(403, code, message);
export const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, message: string, details?: Record<string, unknown>) => new AppError(409, code, message, details);
export const unprocessable = (code: string, message: string, details?: Record<string, unknown>) => new AppError(422, code, message, details);

interface PgLikeError {
  code?: string;
  message?: string;
  constraint?: string;
  detail?: string;
}

const DOMAIN_CODES: Record<string, number> = {
  TRACK_COMMINGLING_VIOLATION: 409,
  CURRENCY_MISMATCH: 409,
  LEDGER_UNBALANCED: 500,
  LEDGER_IMMUTABLE: 409,
  IMMUTABLE_RECORD: 409,
};

// Translate database errors into stable API error codes; unknown errors pass through.
export function fromDbError(err: unknown): AppError | null {
  const e = err as PgLikeError;
  if (!e || typeof e !== 'object' || typeof e.code !== 'string') return null;
  const msg = e.message ?? '';
  switch (e.code) {
    case '23P01':
      return conflict('CAPACITY_CONFLICT', 'The vehicle or driver is already committed to an overlapping trip', { constraint: e.constraint });
    case '23505':
      return conflict('DUPLICATE', 'A record with the same unique value already exists', { constraint: e.constraint });
    case '23514':
      if (e.constraint === 'accounts_non_negative') return conflict('LEDGER_NEGATIVE_BALANCE', 'Posting would overdraw a liability account');
      return badRequest('CHECK_VIOLATION', 'A business rule check failed', { constraint: e.constraint });
    case '23503':
      return badRequest('REFERENCE_INVALID', 'Referenced record does not exist', { constraint: e.constraint });
    case '42501':
      return forbidden(msg.includes('row-level security') ? 'Row-level security denied this operation' : 'Insufficient database privilege', 'RLS_DENIED');
    case '42704':
    case '22P02':
      if (msg.includes('app.org_id') || msg.includes('uuid')) return new AppError(500, 'RLS_CONTEXT_MISSING', 'Tenant context missing');
      return null;
    case '55P03':
      return conflict('LOCK_TIMEOUT', 'The record is busy, please retry');
    case '40001':
    case '40P01':
      return conflict('RETRY', 'Concurrent update detected, please retry');
    case 'P0001': {
      const m = /^([A-Z_]+):\s*(.*)$/s.exec(msg);
      if (m) return new AppError(DOMAIN_CODES[m[1]!] ?? 409, m[1]!, m[2]!);
      return conflict('BUSINESS_RULE', msg);
    }
    default:
      return null;
  }
}
