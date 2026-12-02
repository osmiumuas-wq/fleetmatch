// Shipper procurement (RFQ lane bidding) and carrier QuickPay. Pure functions used by the API and the web.

// ---------------------------------------------------------------- RFQ
export interface RfqBid { carrierOrgId: string; rateMinor: number; capacityPerMonth: number; trustScore: number | null; onTimePct: number | null }

// Ranks bids on one lane. Price matters most, but a cheap carrier with poor delivery or too little capacity
// does not win by default: 60 % price, 25 % trust and on-time record, 15 % capacity against the lane's volume.
export function rankBids(bids: RfqBid[], loadsPerMonth: number) {
  if (!bids.length) return [];
  const low = Math.min(...bids.map((b) => b.rateMinor));
  return bids
    .map((b) => {
      const price = (low / b.rateMinor) * 100;
      const trust = b.trustScore ?? 60;
      const onTime = b.onTimePct ?? 80;
      const reliability = trust * 0.6 + onTime * 0.4;
      const capacity = Math.min(100, (100 * b.capacityPerMonth) / Math.max(1, loadsPerMonth));
      const score = Math.round(price * 0.6 + reliability * 0.25 + capacity * 0.15);
      return { ...b, score, priceRank: 0, aboveLowestPct: Math.round(((b.rateMinor - low) / low) * 1000) / 10 };
    })
    .sort((a, b) => b.score - a.score || a.rateMinor - b.rateMinor)
    .map((b, _i, all) => ({ ...b, priceRank: 1 + all.filter((x) => x.rateMinor < b.rateMinor).length }));
}

// What a carrier is told while bidding: their price rank only, never other carriers' names or rates.
export function bidFeedback(myRateMinor: number, allRatesMinor: number[]) {
  const rank = 1 + allRatesMinor.filter((r) => r < myRateMinor).length;
  return { rank, of: allRatesMinor.length };
}

// ---------------------------------------------------------------- QuickPay
// Money already held in escrow: QuickPay only skips the T+1 batch, so the fee is small and flat.
export const QUICKPAY_ESCROW_BPS = 25; // 0.25 %
// Off-escrow (credit terms): the platform pays now and waits for the shipper. Priced per 30 days of waiting.
export const QUICKPAY_CREDIT_BPS_PER_30D = 150; // 1.5 % per 30 days
export const QUICKPAY_MIN_BPS = 50; // 0.5 %
export const QUICKPAY_MAX_BPS = 300; // 3 %
export const QUICKPAY_MIN_FEE_MINOR = 2_500; // ₹25

export function quickPayQuote(amountMinor: number, track: 'PA_ESCROW' | 'OFF_ESCROW_UTR', daysToDue: number) {
  const bps = track === 'PA_ESCROW'
    ? QUICKPAY_ESCROW_BPS
    : Math.min(QUICKPAY_MAX_BPS, Math.max(QUICKPAY_MIN_BPS, Math.round((QUICKPAY_CREDIT_BPS_PER_30D * Math.max(0, daysToDue)) / 30)));
  const feeMinor = Math.min(amountMinor, Math.max(QUICKPAY_MIN_FEE_MINOR, Math.round((amountMinor * bps) / 10_000)));
  return { rateBps: bps, feeMinor, receiveMinor: amountMinor - feeMinor };
}
