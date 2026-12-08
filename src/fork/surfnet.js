/**
 * A small client for the Surfpool mainnet fork: plain Solana RPC plus the
 * surfnet_* cheatcodes this project uses (set an account, fund a token
 * account). Talks only to the fork; nothing here reaches mainnet.
 */
import {
  address,
  createTransactionMessage,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  signTransactionMessageWithSigners,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
} from "@solana/kit";

export class Surfnet {
  constructor(url) {
    this.url = url;
  }

  async call(method, params = []) {
    const r = await fetch(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const j = await r.json();
    if (j.error) throw new Error(`${method}: ${j.error.message ?? JSON.stringify(j.error)}`);
    return j.result;
  }

  /** Raw account bytes (Buffer) or null. */
  async account(pubkey) {
    const r = await this.call("getAccountInfo", [String(pubkey), { encoding: "base64", commitment: "confirmed" }]);
    return r?.value ? { ...r.value, data: Buffer.from(r.value.data[0], "base64") } : null;
  }

  async accounts(pubkeys) {
    const out = [];
    for (let i = 0; i < pubkeys.length; i += 100) {
      const r = await this.call("getMultipleAccounts", [pubkeys.slice(i, i + 100).map(String), { encoding: "base64", commitment: "confirmed" }]);
      out.push(...r.value.map((v) => (v ? { ...v, data: Buffer.from(v.data[0], "base64") } : null)));
    }
    return out;
  }

  /** Overwrite an account on the fork (cheatcode; data is hex). */
  setAccount(pubkey, { lamports, owner, data, executable = false }) {
    return this.call("surfnet_setAccount", [String(pubkey), { lamports: Number(lamports), owner: String(owner), executable, data: Buffer.from(data).toString("hex") }]);
  }

  /** Give `owner` a token balance of `amount` atoms (creates the ATA if needed). */
  setTokenAccount(owner, mint, amount) {
    return this.call("surfnet_setTokenAccount", [String(owner), String(mint), { amount: Number(amount), state: "initialized" }]);
  }

  airdrop(pubkey, lamports) {
    return this.call("requestAirdrop", [String(pubkey), Number(lamports)]);
  }

  slot() {
    return this.call("getSlot", [{ commitment: "confirmed" }]);
  }

  /** Sign, send and wait for confirmation; throws with the program logs on failure. */
  async send(ixs, feePayer, signers = []) {
    const byKey = new Map([feePayer, ...signers].map((s) => [s.address, s]));
    const attached = ixs.map((ix) => ({ ...ix, accounts: ix.accounts.map((a) => (byKey.has(a.address) && a.role & 2 ? { ...a, signer: byKey.get(a.address) } : a)) }));
    const { value: bh } = await this.call("getLatestBlockhash", [{ commitment: "confirmed" }]);
    const msg = appendTransactionMessageInstructions(
      attached,
      setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.blockhash, lastValidBlockHeight: BigInt(bh.lastValidBlockHeight) }, setTransactionMessageFeePayerSigner(feePayer, createTransactionMessage({ version: 0 })))
    );
    const tx = await signTransactionMessageWithSigners(msg);
    const sig = getSignatureFromTransaction(tx);
    await this.call("sendTransaction", [getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }]);
    for (let i = 0; i < 60; i++) {
      const { value } = await this.call("getSignatureStatuses", [[sig]]);
      const s = value[0];
      if (s?.err) {
        const t = await this.call("getTransaction", [sig, { encoding: "json", maxSupportedTransactionVersion: 0 }]).catch(() => null);
        throw new Error(`${JSON.stringify(s.err)}\n  ${(t?.meta?.logMessages ?? []).slice(-8).join("\n  ")}`);
      }
      if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return sig;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`not confirmed: ${sig}`);
  }
}

export { address };
