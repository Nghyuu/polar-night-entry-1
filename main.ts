// Polar Night SOL Hourly Sprint — entry 1 (bars-replay/v1).
//
// Idea, in plain terms: over a three-day hourly window the expensive
// mistake is sitting fully invested through a broad slide, and the
// second most expensive is churning fees chasing every hourly wiggle.
// So this bot only holds assets whose own recent path is pointing up
// on several horizons at once, sizes the whole book by how jumpy the
// tape currently is, brakes when its own equity curve sags, and
// refuses to trade small adjustments.
//
// Per symbol, each bar:
//   * momentum over 4h / 8h / 16h / 32h closes, each return squashed
//     with tanh so one violent bar cannot dominate the score;
//   * an EMA(6) vs EMA(18) trend gap, likewise squashed;
//   * realised volatility of hourly log returns (last 24 bars).
// Symbols scoring at or below a small positive threshold get a zero
// target. The best five positive scores share a gross exposure that
// grows with their average score and shrinks when volatility is high
// or the bot is in drawdown. No symbol may exceed 23% of equity
// (the contest cap is 25%; the margin absorbs the next open moving).
// Long only, no leverage — the harness forbids both anyway.
//
// Orders are only sent when the gap between target and current
// weight clears a rebalance band, and a symbol that just traded
// rests a few bars unless the signal says "get out entirely".
// Everything is deterministic: no clock, no environment, no random.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const MAX_WEIGHT = 0.23; // per-symbol ceiling, safely under the 25% cap
const MAX_GROSS = 0.96; // keep a cash buffer so buys are not starved
const SCORE_FLOOR = 0.10; // below this a symbol is not worth holding
const BAND = 0.06; // rebalance band, as a fraction of equity
const MIN_TRADE_USD = 40;
const COOLDOWN_BARS = 6;
const SLIPPAGE_BPS = 300; // hourly memecoin opens can gap; bound the damage
const TOP_N = 5;

interface Series {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  lastTradeSeq: number;
}

const series = new Map<string, Series>();
let peakEquity = 0;

const clamp = (x: number, lo: number, hi: number): number =>
  Math.min(hi, Math.max(lo, x));

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaFast: 0, emaSlow: 0, lastTradeSeq: -100 };
    series.set(symbol, s);
  }
  return s;
}

function observe(symbol: string, close: number): void {
  const s = getSeries(symbol);
  s.closes.push(close);
  if (s.closes.length > 200) s.closes.shift();
  if (s.closes.length === 1) {
    s.emaFast = close;
    s.emaSlow = close;
  } else {
    s.emaFast += (2 / 7) * (close - s.emaFast); // EMA 6
    s.emaSlow += (2 / 19) * (close - s.emaSlow); // EMA 18
  }
}

function returnOver(s: Series, hours: number): number | null {
  const n = s.closes.length;
  if (n <= hours) return null;
  const then = s.closes[n - 1 - hours];
  const now = s.closes[n - 1];
  return then > 0 ? now / then - 1 : null;
}

function realisedVol(s: Series): number {
  const closes = s.closes;
  const m = Math.min(24, closes.length - 1);
  if (m < 5) return 0.01;
  const rs: number[] = [];
  for (let i = closes.length - m; i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rs.push(Math.log(b / a));
  }
  if (rs.length < 5) return 0.01;
  const mean = rs.reduce((acc, x) => acc + x, 0) / rs.length;
  const variance =
    rs.reduce((acc, x) => acc + (x - mean) * (x - mean), 0) / rs.length;
  return Math.max(0.0015, Math.sqrt(variance));
}

// One number per symbol in roughly [-1, 1]: positive means the recent
// path, on balance, is rising faster than its own noise.
function scoreOf(s: Series): number {
  const vol = realisedVol(s);
  const horizons: Array<[number, number]> = [
    [4, 0.2],
    [8, 0.3],
    [16, 0.3],
    [32, 0.2],
  ];
  let mom = 0;
  let weightSum = 0;
  for (const [hours, w] of horizons) {
    const r = returnOver(s, hours);
    if (r === null) continue;
    // Scale by the move a random walk of this volatility would make,
    // so a calm asset drifting up counts as much as a wild one lurching.
    const z = r / (vol * Math.sqrt(hours) + 0.002);
    mom += w * Math.tanh(z / 1.6);
    weightSum += w;
  }
  if (weightSum === 0) return 0;
  mom /= weightSum;
  const gap = s.emaSlow > 0 ? (s.emaFast - s.emaSlow) / s.emaSlow : 0;
  const trend = Math.tanh(gap / (vol * 2.5 + 0.002));
  return 0.68 * mom + 0.32 * trend;
}

// Split `gross` across the chosen symbols in proportion to score,
// capping each at MAX_WEIGHT and redistributing what the cap frees.
function allocate(
  chosen: Array<{ symbol: string; score: number }>,
  gross: number,
): Map<string, number> {
  const out = new Map<string, number>();
  let remaining = gross;
  let pool = chosen.slice();
  while (pool.length > 0 && remaining > 0.0001) {
    const totalScore = pool.reduce((acc, c) => acc + c.score, 0);
    if (totalScore <= 0) break;
    const capped = pool.filter(
      (c) => (remaining * c.score) / totalScore >= MAX_WEIGHT,
    );
    if (capped.length === 0) {
      for (const c of pool) out.set(c.symbol, (remaining * c.score) / totalScore);
      break;
    }
    for (const c of capped) {
      out.set(c.symbol, MAX_WEIGHT);
      remaining -= MAX_WEIGHT;
    }
    pool = pool.filter((c) => !capped.includes(c));
  }
  return out;
}

function decide(state: BarsState): OrderInput[] {
  const quoteScale = state.hello.capital.quote_scale;
  const equityUsd = Number(state.equity) / 10 ** quoteScale;
  const cashUsd = Number(state.cash) / 10 ** quoteScale;
  if (equityUsd <= 0) return [];
  if (equityUsd > peakEquity) peakEquity = equityUsd;
  const drawdown = peakEquity > 0 ? 1 - equityUsd / peakEquity : 0;

  // Score every symbol we have enough history for. Eight hourly bars
  // is the least that makes the 8h horizon meaningful; with a warm-up
  // window the history is already there when trading opens.
  const scored: Array<{ symbol: string; score: number; vol: number }> = [];
  for (const symbol of state.symbols.keys()) {
    const s = getSeries(symbol);
    if (s.closes.length < 8) continue;
    scored.push({ symbol, score: scoreOf(s), vol: realisedVol(s) });
  }
  if (scored.length === 0) return [];

  const positive = scored
    .filter((x) => x.score > SCORE_FLOOR)
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_N);

  // Gross exposure: conviction from the average winning score, scaled
  // down when the tape is wild and braked hard in drawdown. When
  // nothing is rising the target book is simply cash — over three
  // days, not losing is most of beating buy-and-hold.
  let gross = 0;
  if (positive.length > 0) {
    const avgScore =
      positive.reduce((acc, x) => acc + x.score, 0) / positive.length;
    const medianVol = scored
      .map((x) => x.vol)
      .sort((a, b) => a - b)[Math.floor(scored.length / 2)]!;
    const volScale = clamp(0.009 / medianVol, 0.45, 1.1);
    let brake = 1;
    if (drawdown > 0.03) {
      brake = clamp(1 - ((drawdown - 0.03) / 0.07) * 0.75, 0.25, 1);
    }
    gross = clamp((0.2 + 0.9 * avgScore) * volScale * brake, 0, MAX_GROSS);
    // Never promise more than the chosen names can hold under the cap.
    gross = Math.min(gross, positive.length * MAX_WEIGHT);
  }

  const targets = allocate(positive, gross);
  const scoreBySymbol = new Map(scored.map((x) => [x.symbol, x.score]));

  const sells: OrderInput[] = [];
  const buys: OrderInput[] = [];
  let cashLeft = cashUsd;

  for (const symbol of state.symbols.keys()) {
    const s = getSeries(symbol);
    const held = state.positions.get(symbol);
    const heldQty = held?.qty ?? 0n;
    const heldUsd =
      heldQty > 0n ? Number(state.value(symbol, heldQty)) / 10 ** quoteScale : 0;
    const currentWeight = heldUsd / equityUsd;
    let targetWeight = targets.get(symbol) ?? 0;

    // A position bleeding well under its cost with no signal support
    // is cut even if the allocator still wants a little of it.
    if (heldQty > 0n && held !== undefined && held.cost > 0n) {
      const costUsd = Number(held.cost) / 10 ** quoteScale;
      if (heldUsd < costUsd * 0.93 && (scoreBySymbol.get(symbol) ?? 0) < 0.25) {
        targetWeight = 0;
      }
    }

    const delta = targetWeight - currentWeight;
    const exiting = targetWeight === 0 && currentWeight > 0.015;
    if (!exiting && Math.abs(delta) < BAND) continue;
    if (Math.abs(delta) * equityUsd < MIN_TRADE_USD && !exiting) continue;

    // Cooldown: a symbol that traded recently rests, unless this is
    // an exit or the signal has flipped decisively against it.
    const score = scoreBySymbol.get(symbol) ?? 0;
    const urgent = exiting || score < -0.35;
    if (!urgent && state.seq - s.lastTradeSeq < COOLDOWN_BARS) continue;

    if (delta < 0 && heldQty > 0n) {
      const sellUsd = Math.min(heldUsd, -delta * equityUsd);
      const fractionBps = BigInt(
        clamp(Math.round((sellUsd / heldUsd) * 10_000), 1, 10_000),
      );
      const qty = (heldQty * fractionBps) / 10_000n;
      if (qty > 0n) {
        sells.push({
          side: 'sell',
          symbol,
          qty,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        s.lastTradeSeq = state.seq;
      }
    } else if (delta > 0) {
      // A sell's proceeds cannot fund a buy in the same reply, so
      // spend only cash actually in hand; any remainder is retried
      // next bar once the sells have filled.
      const roomUsd = Number(state.weightRoom(symbol)) / 10 ** quoteScale;
      const spend = Math.min(delta * equityUsd, cashLeft * 0.985, roomUsd * 0.98);
      if (spend >= MIN_TRADE_USD) {
        buys.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(spend * 10 ** quoteScale)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        cashLeft -= spend;
        s.lastTradeSeq = state.seq;
      }
    }
  }

  return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (info === undefined) continue;
      const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      if (close > 0) observe(bar.symbol, close);
    }
    if (state.warmingUp) return [];
    return decide(state);
  },
});
