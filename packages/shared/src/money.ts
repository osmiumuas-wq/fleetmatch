// Money is always an integer count of minor units (paise for INR) plus an ISO-4217 code.
// Never use floating point for amounts (constitution DEC-003).

export interface Money {
  minor: number;
  currency: string;
}

export const MINOR_EXPONENT: Record<string, number> = { INR: 2, USD: 2, EUR: 2, AED: 2, BHD: 3, JPY: 0 };

// Half-up basis-point math on bigint: (amount * bps + 5000) / 10000.
export function bpsOf(amountMinor: bigint, bps: number | bigint): bigint {
  const b = BigInt(bps);
  const prod = amountMinor * b;
  return prod >= 0n ? (prod + 5000n) / 10000n : -((-prod + 5000n) / 10000n);
}

export function bpsOfNum(amountMinor: number, bps: number): number {
  return Number(bpsOf(BigInt(Math.round(amountMinor)), bps));
}

export function formatMoney(minor: number | bigint | null | undefined, currency = 'INR', opts: { compact?: boolean; decimals?: boolean } = {}): string {
  if (minor === null || minor === undefined) return '—';
  const exp = MINOR_EXPONENT[currency] ?? 2;
  const major = Number(minor) / 10 ** exp;
  const locale = currency === 'INR' ? 'en-IN' : 'en-US';
  if (opts.compact && Math.abs(major) >= 100000) {
    if (currency === 'INR') {
      if (Math.abs(major) >= 1e7) return `₹${(major / 1e7).toFixed(2)} Cr`;
      return `₹${(major / 1e5).toFixed(2)} L`;
    }
    return new Intl.NumberFormat(locale, { style: 'currency', currency, notation: 'compact', maximumFractionDigits: 1 }).format(major);
  }
  const showDecimals = opts.decimals ?? !Number.isInteger(major);
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    minimumFractionDigits: showDecimals ? exp : 0,
    maximumFractionDigits: showDecimals ? exp : 0,
  }).format(major);
}

export function rupees(major: number): number {
  return Math.round(major * 100);
}

// Indian financial year label for a date, e.g. 2026-12-01 -> "2026-27".
export function financialYear(d: Date = new Date()): string {
  const y = d.getUTCFullYear();
  const start = d.getUTCMonth() >= 3 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}
