import deploy from "../../../deploy/devnet.json";

export const NETWORK = "devnet";
export const CHAIN = "solana:devnet";
export const RPC_URL = import.meta.env.VITE_RPC_URL || "https://api.devnet.solana.com";
export const PRICER_URL = import.meta.env.VITE_PRICER_URL || `${location.protocol}//${location.hostname}:8787`;
export const DEPLOY = deploy;
export const ASSETS = {
  SOL: { name: "Solana", qtyStep: 1 },
  BTC: { name: "Bitcoin", qtyStep: 0.01 },
  ETH: { name: "Ethereum", qtyStep: 0.1 },
};
export const explorer = (kind, id) => `https://explorer.solana.com/${kind}/${id}?cluster=${NETWORK}`;
export const PHOENIX_TRADE = (sym) => `https://app.phoenix.trade/trade/${sym}`;
