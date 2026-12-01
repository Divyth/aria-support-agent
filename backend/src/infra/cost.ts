// USD per 1M tokens [input, output] at Gemini **paid-tier list prices**, from
// https://ai.google.dev/gemini-api/docs/pricing (read 2026-11-28). The demo runs on the free tier,
// where the real spend is $0; we report the "would cost" figure so the observability numbers are
// still meaningful. Output prices include thinking tokens.
const PRICES_PER_MTOK: Record<string, [number, number]> = {
  // $1.50 / $7.50 from 2027-01-01 — update these then.
  "gemini-3.8-flash": [0.75, 3.75],
  "gemini-3.6-flash": [0.75, 3.75],
  "gemini-3.5-flash-lite": [0.3, 2.5],
  "gemini-3.1-flash-lite": [0.25, 1.5],
  "gemini-embedding-001": [0.15, 0],
};

/** Not every served model is on the public price list (e.g. gemini-3.5-flash), so unknown models are
 *  costed at the most expensive Flash tier: an upper bound, never an under-estimate. */
const DEFAULT_PRICE: [number, number] = [0.75, 3.75];

export function priceFor(model: string): [number, number] {
  // Longest prefix wins, so "gemini-3.5-flash-lite" is not priced as "gemini-3.5-flash".
  const match = Object.keys(PRICES_PER_MTOK)
    .filter((k) => model.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  return match ? PRICES_PER_MTOK[match] : DEFAULT_PRICE;
}

/** True when the model is on the published price list; false means `estimateCost` is an upper-bound guess. */
export function isPriced(model: string): boolean {
  return Object.keys(PRICES_PER_MTOK).some((k) => model.startsWith(k));
}

export function estimateCost(model: string, tokensIn: number, tokensOut: number): number {
  const [pIn, pOut] = priceFor(model);
  return Number(((tokensIn * pIn + tokensOut * pOut) / 1_000_000).toFixed(8));
}
