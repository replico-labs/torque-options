import { PRICER_URL } from "./config.js";

async function call(path, init) {
  let res;
  try {
    res = await fetch(PRICER_URL + path, init);
  } catch {
    throw new Error("The pricer is offline. Prices and quotes are unavailable right now.");
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error(body.error || `Pricer: HTTP ${res.status}`);
  return body;
}
const post = (path, body) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export const api = {
  health: () => call("/health"),
  markets: () => call("/markets"),
  chain: (asset) => call(`/chain?asset=${encodeURIComponent(asset)}`),
  history: (asset, days) => call(`/history?asset=${encodeURIComponent(asset)}&days=${days}`),
  settlement: (series) => call(`/settlement?series=${encodeURIComponent(series)}`),
  quote: (body) => post("/quote", body),
  faucet: (wallet, asset) => post("/faucet", { wallet, asset }),
  status: () => call("/status"),
  fork: () => call("/fork"),
};
