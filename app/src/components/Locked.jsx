import { Link } from "react-router-dom";
import { usd, price, when, span, qty as fq } from "../lib/format.js";

/** Covered calls: tokens locked for income, and what comes back at settlement. */
export function LockedTab({ items, now, dispute, onClaim, asset }) {
  if (!items.length)
    return (
      <div className="card empty">
        <b>{asset ? `You haven't locked any ${asset}.` : "You haven't locked any tokens."}</b>
        <span className="mu">{asset ? "Switch to Open to lock some and earn now." : "Lock a token on a market page to earn now for agreeing to sell above a price."}</span>
        {!asset && <Link className="btn primary" to="/markets">See markets</Link>}
      </div>
    );
  return (
    <>
      <span className="small mu">Your tokens come back automatically after settlement. Return them by hand only if they have not arrived.</span>
      <div className="tablewrap">
        <table>
          <thead><tr><th>Locked</th><th className="num">Sell above</th><th>Until</th><th className="num">Earned</th><th>At settlement</th><th>Actions</th></tr></thead>
          <tbody>
            {items.map((l) => {
              const s = l.series;
              const back = s.settled ? (s.settlePrice > s.strike ? l.qty * (s.strike / s.settlePrice) : l.qty) : null;
              const ready = s.settled && now >= s.settledAt + dispute;
              return (
                <tr key={l.address}>
                  <td><b>{fq(l.qty)} {s.asset}</b></td>
                  <td className="num">{price(s.strike)}</td>
                  <td>{when(s.expiry)}</td>
                  <td className="num pos">{usd(l.premiumReceived)}</td>
                  <td>
                    {!s.settled
                      ? now < s.expiry ? `Locked · ends in ${span(s.expiry - now)}` : "Settling…"
                      : s.settlePrice > s.strike
                        ? `Ended at ${price(s.settlePrice)}: ${fq(back)} ${s.asset} back (worth ${usd(back * s.settlePrice)})`
                        : `Ended at ${price(s.settlePrice)}: all ${fq(l.qty)} ${s.asset} back`}
                  </td>
                  <td>
                    <div className="row" style={{ gap: 6 }}>
                      {ready && <button className="btn small primary" onClick={() => onClaim(l)}>Return my {s.asset}</button>}
                      {s.settled && <Link className="btn small" to={`/settlement/${s.address}`}>Settlement</Link>}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
