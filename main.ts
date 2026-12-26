// Hourly Momentum Pyramid: Press Adds, Harvest High
//
// Deterministic long-only bot for the solana-bars-1h (bars-forward-72h) replay:
// hourly bars of FARTCOIN/JITOSOL/POPCAT/RAY/SOL/WETH/WIF, ranked by Net PnL,
// and a prize needs beating the equal-weight buy-and-hold baseline.
//
// Mechanism (one idea, executed deep): concentrate in the strongest hourly
// momentum, press adds into winners instead of locking profit early, and
// harvest only in high tranches. Cash is a position too: when no symbol
// clears a loose momentum gate, staying partly in cash is how this beats
// buy-and-hold in a falling 72 hours, while concentration plus press adds
// is how it can beat it in a rising one.
//
//   - Score: 0.25*r3 + 0.35*r6 + 0.05*r1 + 0.35*r12 (trailing close
//     returns), plus a small bonus when the bar closes in its top 30% with
//     an expanded range. The kit bars carry v=null, so range expansion and
//     close location are the volume-confirmation proxy available on the
//     wire; pool depth is checked only through the weight cap room.
//   - Entry: first decision on bar 3 (a 72-bar final cannot wait 24 bars
//     like the house momentum baseline), then every 6 bars. Top 4 symbols
//     by score, target weights 25/25/15/15% of equity (the per-symbol cap
//     is 25%, so the two strongest sit at the cap). Loose gate: after the
//     opening bars a new position needs score > 0.8%; the opening entry
//     itself is ungated so the bot is never pure cash by accident.
//   - Pyramiding: first tranche is 60% of target weight. On later epochs,
//     a held symbol trading >0.5% above its average cost with a still
//     positive score is pressed up to its full target weight.
//   - Harvest high: sell 30% of the position at +8% over average cost and
//     another 34% at +16% — never the early profit lock that starved the
//     Pump.fun 6H entry this design learned from. The rest rides a 4%
//     trailing exit from the peak close (armed after +1% gain).
//   - Risk: hard stop at -5% versus average cost; rotation exit only on a
//     6-bar epoch, after a 12-bar minimum hold, when the symbol falls out
//     of the top 4 and its score is below -0.5%. No shorts, no leverage.
//   - Guardrails: at least 8 trades and max drawdown <= 25% are required
//     to rank with the qualifying field. Epoch rotation plus press adds
//     normally produce well over 8 fills; a late guard from bar 54 forces
//     small buys/sells if fills are still short. Position sizing capped
//     at 80% of equity with 5% stops keeps drawdown far from 25%.
//   - Deployment fallback: from bar 36, if under 30% of equity is invested
//     and the best score is positive (>0.2%), the gate loosens for the top
//     2 so a slow grind up is not watched from cash.
//
// Determinism: no clock, no randomness, no environment reads. All state is
// derived from the batches; ties break by universe order. Two runs produce
// byte-identical replies.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const ENTER_AT = 3;
const EPOCH = 6;
const MIN_HOLD = 12;
const ROTATE_AT = 18;
const TOP_N = 4;
const WEIGHTS = [0.25, 0.25, 0.15, 0.15];
const TRANCHE1 = 0.6;
const GATE = 0.008;
const FALLBACK_GATE = 0.002;
const FALLBACK_AT = 36;
const PRESS_GAIN = 0.005;
const HARVEST1_GAIN = 0.08;
const HARVEST1_FRAC = 0.3;
const HARVEST2_GAIN = 0.16;
const HARVEST2_FRAC = 0.34;
const TRAIL = 0.04;
const TRAIL_ARM_GAIN = 0.01;
const STOP = 0.05;
const EXIT_SCORE = -0.005;
const LATE_GUARD_AT = 54;
const MIN_TRADES = 8;
const MAX_SLIPPAGE_BPS = 2000;
const MIN_ORDER_USD = 50n;

const closes = new Map<string, bigint[]>();
const peakClose = new Map<string, bigint>();
const harvestStage = new Map<string, number>();
const enteredAt = new Map<string, number>();
let filledTrades = 0;

function ret(hist: bigint[], back: number): number {
  if (hist.length <= back) return 0;
  const now = Number(hist[hist.length - 1]);
  const then = Number(hist[hist.length - 1 - back]);
  return then > 0 ? now / then - 1 : 0;
}

function score(state: BarsState, symbol: string): number {
  const hist = closes.get(symbol) ?? [];
  if (hist.length < 4) return -9;
  const r1 = ret(hist, 1);
  const r3 = ret(hist, 3);
  const r6 = hist.length >= 7 ? ret(hist, 6) : r3 * 2;
  const r12 = hist.length >= 13 ? ret(hist, 12) : r6 * 2;
  let s = 0.25 * r3 + 0.35 * r6 + 0.05 * r1 + 0.35 * r12;
  const bar = state.latest.get(symbol);
  if (bar !== undefined) {
    const h = Number(bar.h);
    const l = Number(bar.l);
    const c = Number(bar.c);
    if (c > 0 && h > l) {
      const range = (h - l) / c;
      const closePos = (c - l) / (h - l);
      if (closePos > 0.7 && range > 0.004) s += 0.002;
    }
  }
  return s;
}

function gainOf(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.cost === 0n) return 0;
  const value = state.value(symbol, pos.qty);
  return Number(value) / Number(pos.cost) - 1;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
    }
    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol) ?? [];
      const c = state.close(symbol);
      if (c !== null) hist.push(c);
      closes.set(symbol, hist);
      if (!state.positions.has(symbol)) {
        peakClose.delete(symbol);
        harvestStage.delete(symbol);
        enteredAt.delete(symbol);
      }
    }
    if (state.warmingUp) return [];

    const rel = batch.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const minOrder = MIN_ORDER_USD * 1_000_000n > minNotional
      ? MIN_ORDER_USD * 1_000_000n
      : minNotional;

    const ranked = state.hello.symbols
      .map((s) => s.symbol)
      .filter((symbol) => state.close(symbol) !== null)
      .map((symbol) => ({ symbol, sc: score(state, symbol) }))
      .sort((a, b) => b.sc - a.sc);
    const scoreOf = new Map(ranked.map((r) => [r.symbol, r.sc]));
    const targets = ranked.slice(0, TOP_N).map((r) => r.symbol);
    const isEpoch = rel === ENTER_AT || rel % EPOCH === 0;

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Exits run every bar: harvest high, trailing, hard stop.
    for (const [symbol, pos] of state.positions) {
      const c = state.close(symbol);
      if (c === null) continue;
      const peak = peakClose.get(symbol);
      if (peak === undefined || c > peak) peakClose.set(symbol, c);
      const gain = gainOf(state, symbol);
      const stage = harvestStage.get(symbol) ?? 0;
      const sellFrac = (frac: number) => {
        const qty = (pos.qty * BigInt(Math.round(frac * 1000))) / 1000n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          selling.add(symbol);
        }
      };
      if (gain >= HARVEST2_GAIN && stage < 2) {
        sellFrac(HARVEST2_FRAC);
        harvestStage.set(symbol, 2);
      } else if (gain >= HARVEST1_GAIN && stage < 1) {
        sellFrac(HARVEST1_FRAC);
        harvestStage.set(symbol, 1);
      } else if (
        gain > TRAIL_ARM_GAIN &&
        peak !== undefined &&
        Number(c) < Number(peak) * (1 - TRAIL)
      ) {
        sellFrac(1);
      } else if (gain < -STOP) {
        sellFrac(1);
      } else if (
        isEpoch &&
        rel >= ROTATE_AT &&
        rel - (enteredAt.get(symbol) ?? 0) >= MIN_HOLD &&
        !targets.includes(symbol) &&
        (scoreOf.get(symbol) ?? -9) < EXIT_SCORE
      ) {
        sellFrac(1);
      }
    }

    // Entries and press adds run on epochs only, funded from current cash
    // (sell proceeds from this same reply never fund buys).
    if (rel >= ENTER_AT && isEpoch) {
      let cashLeft = state.cash;
      const invested = equity - Number(state.cash);
      const fallback =
        rel >= FALLBACK_AT && invested < 0.3 * equity &&
        ranked.length > 0 && ranked[0].sc > FALLBACK_GATE;
      for (let idx = 0; idx < targets.length; idx += 1) {
        const symbol = targets[idx];
        if (selling.has(symbol)) continue;
        const targetValue = equity * WEIGHTS[idx];
        const pos = state.positions.get(symbol);
        const curValue = pos === undefined ? 0 : Number(state.value(symbol, pos.qty));
        const sc = scoreOf.get(symbol) ?? -9;
        let want = 0;
        if (pos === undefined) {
          const gate = fallback && idx < 2 ? FALLBACK_GATE : GATE;
          if (rel < ENTER_AT + EPOCH || sc > gate) want = targetValue * TRANCHE1;
        } else if (
          curValue < targetValue * 0.92 &&
          gainOf(state, symbol) > PRESS_GAIN &&
          sc > 0
        ) {
          want = targetValue - curValue;
        }
        if (want <= 0) continue;
        let amount = BigInt(Math.floor(want));
        const room = state.weightRoom(symbol);
        if (amount > room) amount = room;
        const cashCap = (cashLeft * 95n) / 100n;
        if (amount > cashCap) amount = cashCap;
        if (amount < minOrder) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashLeft -= amount;
        if (pos === undefined && !enteredAt.has(symbol)) enteredAt.set(symbol, rel);
      }
    }

    // Late guardrail: reach the 8-trade minimum before the window can end.
    if (rel >= LATE_GUARD_AT && filledTrades + orders.length < MIN_TRADES + 1) {
      for (const symbol of targets) {
        if (filledTrades + orders.length >= MIN_TRADES + 1) break;
        if (selling.has(symbol)) continue;
        const pos = state.positions.get(symbol);
        if (pos !== undefined) {
          const qty = pos.qty / 4n;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            selling.add(symbol);
          }
        } else if ((scoreOf.get(symbol) ?? -9) > -0.02) {
          const amount = BigInt(Math.floor(equity * 0.05));
          const room = state.weightRoom(symbol);
          const capped = amount > room ? room : amount;
          if (capped >= minOrder && capped < state.cash) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: capped,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            if (!enteredAt.has(symbol)) enteredAt.set(symbol, rel);
          }
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
