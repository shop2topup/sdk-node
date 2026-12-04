/**
 * Money is a six-decimal USD string ("0.950000"), never a float.
 * Do math on it with a decimal library or integer micro-units, never with `Number`.
 */
export type Money = string;

const DECIMAL = /^-?\d+(\.\d+)?$/;

/** true for a plain decimal string such as "0.950000" or "12" (no sign, exponent or spaces). */
export function isDecimalString(v: unknown): v is string {
  return typeof v === 'string' && /^\d+(\.\d+)?$/.test(v);
}

/**
 * Server value → Money.
 * - A decimal string is kept as sent (padded to six decimals when it has fewer; never rounded).
 * - A number (the pack list and `discount_applied` send numbers) is formatted to six decimals.
 * - Anything else → null.
 */
export function formatMoney(v: unknown): Money | null {
  if (typeof v === 'string') {
    const s = v.trim();
    if (!DECIMAL.test(s)) return null;
    const dot = s.indexOf('.');
    if (dot === -1) return s + '.000000';
    const decimals = s.length - dot - 1;
    return decimals >= 6 ? s : s + '0'.repeat(6 - decimals);
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v.toFixed(6);
  }
  return null;
}
