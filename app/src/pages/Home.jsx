import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ASSETS } from "../lib/config.js";
import MarketBoard from "../components/MarketBoard.jsx";

const FEATURED = ["BTC", "SOL", "ETH", "NVDA", "ANT", "GOLD"];
const KINDS = ["Stocks", "Tokens", "Commodities"];

/** The headline's last word, cycling through the kinds of asset (static if the user prefers less motion). */
function Rotating() {
  const [i, setI] = useState(0);
  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const t = setInterval(() => setI((x) => (x + 1) % KINDS.length), 2200);
    return () => clearInterval(t);
  }, []);
  return (
    <>
      <span className="sr-only">Stocks, Tokens and Commodities</span>
      {/* Every word sits in the same grid cell, so the line is always as wide as the longest and the headline never reflows. */}
      <span aria-hidden="true" className="rotbox">
        {KINDS.map((k, j) => (
          <span key={j === i ? `on-${i}` : k} className={j === i ? "rotword ac" : "rotghost"}>{k}</span>
        ))}
      </span>
    </>
  );
}

/** Home: what Torque does in plain words, then straight to the markets. */
export default function Home() {
  const n = Object.keys(ASSETS).length;
  return (
    <main>
      <section className="page">
        <div className="col" style={{ gap: 20, maxWidth: 820, paddingTop: 24 }}>
          <h1 className="h1">
            Earn yield on your idle long-tail assets on Solana: <Rotating />
          </h1>
          <p className="mu" style={{ fontSize: 18, maxWidth: "60ch", margin: 0 }}>
            Holders of stocks, long-tail tokens and commodities have to wait for prices to rise before they can earn by selling. Torque lets you earn income now by agreeing to sell your assets if the price goes above a set price, or to buy if it falls below one.
          </p>
          <div className="row" style={{ gap: 10 }}>
            <Link className="btn primary" to="/vault">Earn from our vault</Link>
            <Link className="btn" to="/markets">Select a price and earn</Link>
          </div>
        </div>

        <div className="between" style={{ marginTop: 16 }}>
          <div className="col" style={{ gap: 4 }}>
            <h2 className="h3">Markets</h2>
            <span className="small mu">Live prices. Open a market to protect or earn on it.</span>
          </div>
          <Link to="/markets" style={{ fontWeight: 700 }}>See all {n} markets →</Link>
        </div>
        <MarketBoard only={FEATURED} />

        <h2 className="h2" style={{ marginTop: 24 }}>Three ways to use Torque</h2>
        <div className="grid g3">
          <Way
            title="Protect a position"
            body="Worried about a drop? Choose a price. If the market ends below it, you're paid the difference in USDC. The cost is fixed upfront and is the most you can lose."
            to="/markets"
            cta="Choose a market →"
          />
          <Way
            title="Earn upfront"
            body="Agree to cover someone else's protection and get paid right away. Your USDC is set aside until the option ends, or until you close early."
            to="/markets"
            cta="Choose a market →"
          />
          <Way
            title="Let the vault do it"
            body="Deposit USDC once. The vault provides protection across every market and offsets its risk on Phoenix. Withdraw any time from funds not in use."
            to="/vault"
            cta="Open the vault →"
          />
        </div>

        <span className="small mu">
          Earning isn't risk-free: if prices move past the level you covered, you pay the difference. <Link to="/risk">Read the risks →</Link>
        </span>
      </section>
    </main>
  );
}

const Way = ({ title, body, to, cta }) => (
  <div className="card">
    <b className="h3">{title}</b>
    <span className="mu">{body}</span>
    <Link to={to} style={{ fontWeight: 700 }}>{cta}</Link>
  </div>
);
