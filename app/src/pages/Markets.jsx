import MarketBoard from "../components/MarketBoard.jsx";
import { ASSETS } from "../lib/config.js";

/** Every listed market. Each opens its market page, where you protect or earn. */
export default function Markets() {
  const n = Object.keys(ASSETS).length;
  return (
    <main className="page">
      <div className="col" style={{ gap: 6 }}>
        <h1 className="h2">Markets</h1>
        <span className="mu">{n} markets, each hedged on Phoenix. Open one to protect a position or earn on it.</span>
      </div>
      <MarketBoard grouped />
    </main>
  );
}
