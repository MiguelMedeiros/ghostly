// How test-affected.mjs prints a step's time in its summary.

/** `s` seconds as "12.3s" under a minute, else "2m05s": rounded once, so 119.6 s reads 2m00s, not 1m60s. */
export function duration(s) {
  const whole = Math.round(s);
  return s >= 59.95 ? `${Math.floor(whole / 60)}m${String(whole % 60).padStart(2, "0")}s` : `${s.toFixed(1)}s`;
}
