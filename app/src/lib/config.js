import deploy from "../../../deploy/devnet.json";
import { MARKETS } from "../../../src/markets.js";
export { symbolOf } from "../../../src/markets.js";

export const NETWORK = "devnet";
export const CHAIN = "solana:devnet";
export const RPC_URL = import.meta.env.VITE_RPC_URL || "https://api.devnet.solana.com";
export const PRICER_URL = import.meta.env.VITE_PRICER_URL || `${location.protocol}//${location.hostname}:8787`;
export const DEPLOY = deploy;
/** Every listed market (src/markets.js): { name, group, qtyStep, source }. */
export const ASSETS = Object.fromEntries(Object.entries(MARKETS).map(([k, m]) => [k, { name: m.name, group: m.group, qtyStep: m.qtyStep, source: m.coinGeckoId ? "coingecko" : "phoenix" }]));
export const GROUPS = [["crypto", "Crypto and gold"], ["stocks", "Stocks"]];
export const explorer = (kind, id) => `https://explorer.solana.com/${kind}/${id}?cluster=${NETWORK}`;
export const PHOENIX_TRADE = (sym) => `https://app.phoenix.trade/trade/${sym}`;
