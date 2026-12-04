const nf = (d) => new Intl.NumberFormat("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const ok = (x) => x != null && Number.isFinite(x);
export const usd = (x, d = 2) => (!ok(x) ? "—" : `${x < 0 ? "−" : ""}$${nf(d).format(Math.abs(x))}`);
export const num = (x, d = 2) => (!ok(x) ? "—" : `${x < 0 ? "−" : ""}${nf(d).format(Math.abs(x))}`);
export const pct = (x, d = 1) => (!ok(x) ? "—" : `${x < 0 ? "−" : ""}${nf(d).format(Math.abs(x) * 100)}%`);
/** Profit and loss always carry a sign and an arrow. */
export const pnl = (x, d = 2) => (!ok(x) ? "—" : x >= 0 ? `▲ +${usd(x, d)}` : `▼ ${usd(x, d)}`);
export const change = (p) => (!ok(p) ? "—" : p >= 0 ? `▲ +${nf(1).format(p)}%` : `▼ −${nf(1).format(-p)}%`);
export const tone = (x) => (!ok(x) ? "" : x >= 0 ? "pos" : "neg");
/** Price precision: SOL, ETH 2 decimals; BTC whole dollars; long-tails up to 6. */
export const priceDecimals = (p) => { const a = Math.abs(p); return a >= 10_000 ? 0 : a >= 1 || a === 0 ? 2 : a >= 0.01 ? 4 : 6; };
export const price = (p) => usd(p, priceDecimals(p));
export const qty = (q) => num(q, q % 1 === 0 ? 0 : q < 1 ? 4 : 2);
export const short = (a) => (a ? `${String(a).slice(0, 4)}…${String(a).slice(-4)}` : "");

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n) => String(n).padStart(2, "0");
/** "Fri 11 Dec 08:00 UTC" */
export function when(t, { utc = true, time = true } = {}) {
  const d = new Date(t * 1000);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${time ? ` ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}` : ""}${utc && time ? " UTC" : ""}`;
}
export const hhmm = (t) => {
  const d = new Date(t * 1000);
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
};
/** "7d 4h", "3h 20m", "4m" */
export function span(secs) {
  const s = Math.max(0, Math.round(Math.abs(secs)));
  const d = Math.floor(s / 86400),
    h = Math.floor((s % 86400) / 3600),
    m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m`;
  return `${s}s`;
}
export const until = (t, now) => (t > now ? `in ${span(t - now)}` : `${span(now - t)} ago`);
export const mmss = (secs) => `${two(Math.floor(Math.max(0, secs) / 60))}:${two(Math.floor(Math.max(0, secs) % 60))}`;
/** Short label for an expiry: "+1h" for the hourly ones, else "Fri 11 Dec". */
export function expiryLabel(t, now) {
  const h = (t - now) / 3600;
  if (h <= 6) return `+${Math.max(1, Math.round(h))}h`;
  return when(t, { time: false });
}
