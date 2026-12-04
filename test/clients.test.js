import { test } from "node:test";
import assert from "node:assert/strict";
import { CoinGecko, toDaily } from "../src/clients/coingecko.js";
import { walletExposure } from "../src/clients/solana.js";

test("toDaily keeps the last price per UTC day, oldest first, drops bad rows", () => {
  const d = 86400000;
  const rows = [
    [2 * d + 5, 12],
    [0, 10],
    [d, 11],
    [2 * d + 3600000, 13],
    [3 * d, 0],
  ];
  assert.deepEqual(
    toDaily(rows).map((r) => r.price),
    [10, 11, 13]
  );
});

test("CoinGecko client refuses without a key and sends it as a header", async () => {
  await assert.rejects(new CoinGecko({ apiKey: "" }).simplePrice(["solana"]), /COINGECKO_API_KEY/);
  let seen;
  const fake = async (url, init) => {
    seen = { url: String(url), key: init.headers["x-cg-pro-api-key"] };
    return { ok: true, json: async () => ({ solana: { usd: 68 } }) };
  };
  const cg = new CoinGecko({ apiKey: "test-key", fetchImpl: fake });
  assert.deepEqual(await cg.simplePrice(["solana"]), { solana: { usd: 68 } });
  assert.equal(seen.key, "test-key");
  assert.ok(!seen.url.includes("test-key"), "key never goes in the URL");
  assert.equal(cg.calls, 1);
});

test("wallet exposure adds native SOL, wSOL and wrapped BTC; ignores other tokens", async () => {
  const acct = (mint, ui) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { uiAmountString: ui } } } } } });
  const connection = {
    getBalance: async () => 2.5e9,
    getParsedTokenAccountsByOwner: async (_o, { programId }) =>
      programId.toBase58().startsWith("Tokenkeg")
        ? { value: [acct("So11111111111111111111111111111111111111112", "1.5"), acct("cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", "0.1"), acct("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "500")] }
        : { value: [] },
  };
  const e = await walletExposure("11111111111111111111111111111111", { connection });
  assert.equal(e.SOL.total, 4);
  assert.equal(e.BTC.total, 0.1);
  assert.equal(e.USDC, undefined);
});
