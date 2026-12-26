# Hourly Momentum Pyramid: Press Adds, Harvest High

![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)
![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/gevakenzie7/hourly-momentum-pyramid-solana/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/gevakenzie7/hourly-momentum-pyramid-solana/reward.svg)

Entry for the make.fun bounty [Hourly Solana Trading Bot Sprint (Dec 26)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2):
a deterministic TypeScript bot for the house `solana-bars-1h`
(bars-forward-72h) replay over hourly FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH and WIF bars, ranked by Net PnL, with a prize only for beating the
equal-weight buy-and-hold baseline. Paper replay only; no real funds trade.

## Mechanism

One idea, executed deep: concentrate in the strongest hourly momentum,
press adds into winners instead of locking profit early, and harvest only
in high tranches.

- **Score** every symbol each bar: `0.25*r3 + 0.35*r6 + 0.05*r1 + 0.35*r12`
  trailing close returns, plus a small bonus for a close in the top 30% of
  an expanded range (the kit bars carry `v=null`, so range expansion and
  close location are the volume-confirmation proxy on the wire).
- **Entry** from bar 3, then every 6 bars: top 4 by score at target
  weights 25/25/15/15% of equity (25% is the per-symbol cap, so the two
  strongest sit at the cap). After the opening bars a new position needs
  score > 0.8% — a loose gate, but cash stays a position when nothing
  qualifies, which is how this can beat buy-and-hold in a falling window.
- **Pyramiding**: first tranche 60% of target; on later epochs a held
  symbol >0.5% above average cost with positive score is pressed to full
  target weight.
- **Harvest high**: sell 30% at +8% over average cost, 34% more at +16%;
  the remainder rides a 4% trailing exit from the peak close (armed after
  +1%). Hard stop -5%. Rotation exit only on a 6-bar epoch after a 12-bar
  minimum hold when a symbol leaves the top 4 with score below -0.5%.
- **Guardrails**: epoch rotation plus press adds normally clear the
  8-trade minimum (a late guard from bar 54 forces small orders if fills
  are short); sizing capped at 80% of equity with 5% stops keeps drawdown
  far from the 25% limit. From bar 36, if under 30% is invested and the
  best score is positive, the gate loosens for the top 2 so a slow grind
  up is not watched from cash.

Deterministic: no clock, randomness, network, or environment reads; state
comes only from the replay batches, ties break by universe order, and two
runs produce byte-identical replies.

## Layout

- `main.ts` — the bot (Node 22 runs the TypeScript as-is).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  copied byte-identical from the official kit SDK.

## Local check

Grade on the kit's published dev window with the official CLI:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT. See [LICENSE](LICENSE).
