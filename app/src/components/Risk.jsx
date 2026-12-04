const POINTS = [
  "Buying an option: the premium is the most you can lose. If the option ends out of the money it pays nothing.",
  "Writing an option: your collateral pays the buyer if it ends in the money. You can lose most of it.",
  "The vault: LPs can lose money when payouts and hedging costs exceed premiums.",
  "Prices are signed by Torque's quote key and settlement prices by its oracle key. Settlement averages CoinGecko prices over an hour and checks them against Phoenix.",
  "Perp hedges on Phoenix are separate trades that can be liquidated.",
  "This is a hackathon build on Solana devnet. It is not audited and is not financial advice.",
];

export function RiskList() {
  return (
    <ul className="col" style={{ paddingLeft: 18, margin: 0, gap: 8 }}>
      {POINTS.map((p) => (
        <li key={p}>{p}</li>
      ))}
    </ul>
  );
}

/** Shown once, before the first trade. */
export function RiskGate({ onAccept, onClose }) {
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-labelledby="rg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2 id="rg" className="h3">Before your first trade</h2>
        <RiskList />
        <div className="row">
          <button className="btn primary grow" onClick={onAccept}>I understand</button>
          <button className="btn" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

export function RiskPage() {
  return (
    <main className="page" style={{ maxWidth: 760 }}>
      <h1 className="h2">Risk disclosure</h1>
      <RiskList />
    </main>
  );
}
