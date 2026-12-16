// Polar Night SOL hourly momentum rotation (paper trading only).
// Every 12 hourly bars, rank the universe by volatility-penalised
// 6/12/24h momentum (penalty 2.5, score must be positive), keep only
// symbols closing above their 24h EMA,
// hold the top 3 at 25% of equity each. Between rebalances a position
// worth less than 97% of its cost is sold (3% stop). Sells settle at
// the next open, so buys chosen on a rebalance bar that sold anything
// are sent on the following bar.
import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE = 12;
const TOP_N = 3;
const WEIGHT_BPS = 2500;
const VOL_PENALTY = 2.5;
const STOP = 0.97;
const SLIP = 10_000;

const closes = new Map<string, (number | null)[]>();
let nextRebalance = 24;
let entering: string[] | null = null;

function ema24(series: (number | null)[], seq: number): number | null {
  const k = 2 / 25;
  let ema: number | null = null;
  for (let i = Math.max(0, seq - 71); i <= seq; i++) {
    const c = series[i];
    if (c === null || c === undefined) continue;
    ema = ema === null ? c : c * k + ema * (1 - k);
  }
  return ema;
}

function score(series: (number | null)[], seq: number): number | null {
  const now = series[seq];
  if (!now) return null;
  let mom = 0;
  for (const [lag, w] of [[6, 0.5], [12, 0.3], [24, 0.2]] as const) {
    const then = series[seq - lag];
    if (!then) return null;
    mom += w * Math.log(now / then);
  }
  const rets: number[] = [];
  for (let i = seq - 23; i <= seq; i++) {
    const a = series[i - 1];
    const b = series[i];
    if (a && b) rets.push(Math.log(b / a));
  }
  if (rets.length < 12) return null;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((s, x) => s + (x - mean) ** 2, 0) / rets.length);
  return mom - VOL_PENALTY * vol;
}

function target(state: BarsState, seq: number): string[] {
  const ranked: { symbol: string; s: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const series = closes.get(symbol)!;
    const now = series[seq];
    const ema = ema24(series, seq);
    const s = score(series, seq);
    if (now && ema && s !== null && now > ema && s > 0) ranked.push({ symbol, s });
  }
  ranked.sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1));
  const slots = Math.min(TOP_N, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
  return ranked.slice(0, slots).map((x) => x.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = TOP_N - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(0, room));
  if (coming.length === 0) return [];
  const byWeight = (BigInt(Math.min(WEIGHT_BPS, caps.max_weight_bps)) * state.equity) / BPS;
  const slice = state.cash / BigInt(coming.length) < byWeight ? state.cash / BigInt(coming.length) : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIP }));
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(24, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      const c = state.close(symbol);
      series.push(c === null ? null : Number(c));
      closes.set(symbol, series);
    }
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    // Stop-loss between rebalances.
    const stops: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      const value = state.value(symbol, p.qty);
      if (p.cost > 0n && Number(value) < STOP * Number(p.cost)) {
        stops.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIP });
      }
    }
    if (batch.seq < nextRebalance) return stops;
    nextRebalance = batch.seq + REBALANCE;
    const want = target(state, batch.seq);
    const sellSymbols = new Set(stops.map((o) => o.symbol));
    for (const [symbol, p] of state.positions) {
      if (!want.includes(symbol) && !sellSymbols.has(symbol)) {
        stops.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIP });
      }
    }
    if (stops.length === 0) return buys(state, want);
    entering = want;
    return stops;
  },
});
