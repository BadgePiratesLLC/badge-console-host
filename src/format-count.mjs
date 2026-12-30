// Whole-number counts as exact text with thousands commas (Nexus 7570e7e5,
// Kevin 2026-12-30: "our tokens count on desktop console needs commas.. so I
// can see what the real count is easier").
//
// Why text and not a number: the console's older firmware (2.6.1) turned a
// JSON number into card text with "%g" on a float, which keeps 6 digits, so
// 12345678 arrived as "1.23457e+07". A string reaches the card verbatim
// (up to 15 characters, enough for 999,999,999,999).
//
// Only for true counts. Times, scores, codes, sensor readings and money
// (always "x.xx" text) must NOT go through this.
export function formatCount(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  const whole = Math.round(v);
  // Integers past 2^53 are not exact in a JS number anyway; BigInt keeps the
  // digits we do have intact and avoids exponent notation.
  const neg = whole < 0;
  const digits = BigInt(Math.abs(whole)).toString();
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return neg ? `-${grouped}` : grouped;
}
