// Hourly Solana Trading Bot Sprint (Dec 26): buy the hourly dip only when
// it has already started to heal. Paper money only; deterministic.
//
// Idea: track each symbol against its trailing 18h mean. A name trading
// at least 1.5% under that mean, whose last three hours have turned up,
// is a candidate; buy the three deepest such dips at 22% of equity each.
// Exit when price reclaims the mean, gains 4% over cost, or falls 5%.
// Names that never dip are never bought, so a falling market mostly means
// holding cash instead of riding it down.

import { runBars } from './vendor/makefun-bars.ts';

const HISTORY = 36;
const DIP = -0.015; // must sit this far under the 18h mean
const BOUNCE = 0.001; // and have risen this much over 3h
const HOLD = 3;
const WEIGHT = 0.22; // equity fraction per name, inside the 25% cap
const TAKE = 0.04;
const STOP = -0.05;
const SLIPPAGE_BPS = 150;

const closes = new Map<string, number[]>();

function mean(series: number[], hours: number): number | null {
  if (series.length < hours) return null;
  const tail = series.slice(-hours);
  return tail.reduce((a, b) => a + b, 0) / tail.length;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(BigInt(bar.c)));
      if (series.length > HISTORY) series.shift();
      closes.set(bar.symbol, series);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const orders: Array<Record<string, unknown>> = [];
    const held = new Set<string>();

    // Exits: mean reclaimed, target hit, or stop touched.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      held.add(symbol);
      const series = closes.get(symbol) ?? [];
      const avg = mean(series, 18);
      const last = series[series.length - 1];
      const value = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      const pnl = cost > 0 ? value / cost - 1 : 0;
      const reclaimed = avg !== null && last !== undefined && last >= avg;
      if (reclaimed || pnl >= TAKE || pnl <= STOP) {
        orders.push({
          side: 'sell',
          symbol,
          qty: pos.qty,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        held.delete(symbol);
      }
    }

    // Entries: deepest healed dips first, up to the holding cap.
    const candidates: Array<{ symbol: string; depth: number }> = [];
    for (const [symbol, series] of closes) {
      if (held.has(symbol) || series.length < 19) continue;
      const avg = mean(series, 18);
      if (avg === null || avg <= 0) continue;
      const last = series[series.length - 1];
      const depth = last / avg - 1;
      const bounce = last / series[series.length - 4] - 1;
      if (depth <= DIP && bounce >= BOUNCE) candidates.push({ symbol, depth });
    }
    candidates.sort((a, b) => a.depth - b.depth || (a.symbol < b.symbol ? -1 : 1));

    let cash = Number(state.cash);
    let slots = HOLD - held.size;
    for (const candidate of candidates) {
      if (slots <= 0) break;
      const spend = Math.min(WEIGHT * equity, cash * 0.98);
      if (spend <= equity * 0.02) break;
      orders.push({
        side: 'buy',
        symbol: candidate.symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cash -= spend;
      slots -= 1;
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar) as never;
  },
});
