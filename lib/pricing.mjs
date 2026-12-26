/**
 * What a paid call costs, for display. Nothing here gates or changes a payment.
 *
 * The router's live quote is the full price of a call: the seller's price plus
 * whatever markup the router applies at that moment (none as of 2026-12-25).
 * The markup is a router setting, so no rate is assumed here. Without a live
 * quote, all there is to show is the seller's catalog price.
 *
 * Calls paid with prepaid credits cost 5% more. The account service adds that
 * to the router's quote; wallet calls never pay it.
 */

const CREDITS_CALL_FEE_PCT = 5;

/** What a call costs in credits, rounded up to a millionth of a dollar as the service does. */
export function creditsCallPrice(quotedUsd) {
  const micros = Math.round(quotedUsd * 1e6);
  return Math.ceil((micros * (100 + CREDITS_CALL_FEE_PCT)) / 100) / 1e6;
}

/** { feeUsd, feePct, totalUsd } for a call paid with credits. */
export function creditsPriceFields(quotedUsd) {
  const totalUsd = creditsCallPrice(quotedUsd);
  return { feeUsd: Math.round((totalUsd - quotedUsd) * 1e6) / 1e6, feePct: CREDITS_CALL_FEE_PCT / 100, totalUsd };
}

/** The router's quote from selat-pay's stderr, or null. The last one is what was signed. */
export function livePriceFromStderr(stderr) {
  const quotes = [...String(stderr ?? "").matchAll(/^\[selat-pay\] price=\$(\d+(?:\.\d+)?) /gm)];
  return quotes.length ? Number(quotes.at(-1)[1]) : null;
}

/** "$0.001" style, enough precision that sub-cent prices stay visible. */
export function formatUsd(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "?";
  if (v >= 1) return `$${v.toFixed(2)}`;
  return `$${String(Math.round(v * 1e6) / 1e6)}`;
}

/**
 * Extra JSON fields for --json output; `priceUsd` stays the catalog price.
 * feeUsd and feePct are kept for existing readers. They are left out when the
 * live quote differs from the catalog, because a markup and a changed price
 * look the same from here. With `credits` they are the credits fee, which is
 * known. Apify prepaid tokens disclose their own price.
 */
export function priceFields(plan, livePriceUsd = null, { credits = false } = {}) {
  if (plan?.exec_hints?.[0]?.flow === "apify-prepaid-token") return {};
  const catalog = plan?.minAmountUsd == null ? NaN : Number(plan.minAmountUsd);
  const known = Number.isFinite(catalog) && catalog >= 0;
  if (livePriceUsd == null && !known) return {};
  const totalUsd = livePriceUsd ?? catalog;
  return {
    ...(livePriceUsd == null ? {} : { livePriceUsd }),
    ...(known ? { upstreamUsd: catalog } : {}),
    ...(totalUsd === catalog ? { feeUsd: 0, feePct: 0 } : {}),
    totalUsd,
    ...(credits ? creditsPriceFields(totalUsd) : {}),
  };
}
