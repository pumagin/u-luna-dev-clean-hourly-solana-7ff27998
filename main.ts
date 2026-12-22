// Clean hourly Solana paper bot: cross-sectional trend/momentum, long only.
//
// Universe/caps/fees come from hello (7 symbols, max 25% weight, 1-bar latency
// in the harness). Decisions use only bars already received (no lookahead):
//   - Features per symbol: EMA(3) vs EMA(10), 6h and 12h momentum, and the
//     stdev of the last 12 hourly log returns (volatility).
//   - Score = (0.6*mom6 + 0.4*mom12 + 0.5*(emaFast/emaSlow - 1)) / vol, i.e.
//     trend strength per unit of hourly volatility, ranked across symbols.
//   - Entry gate: mom6 > 0, EMA fast > EMA slow, vol <= 2%/h. Hold at most
//     the top 3 passing symbols (at most 2 when the median 12h momentum of
//     the universe is below -1.5%, a broad-downtrend brake).
//   - Sizing: inverse-volatility weights over the new buys, each capped by
//     the 25% max-weight room and by available cash; total exposure target
//     98% of equity. Buys whose modelled pool impact exceeds 30 bps are
//     skipped. max_slippage_bps = 200 bounds a bad next-open fill.
//   - Cadence: entries/rotation only every 4 bars (buys never reuse same-bar
//     sell proceeds; they wait for the next decision bar), which damps
//     whipsaw churn against the 10 bps fee + 5 bps slippage each side.
//   - Exits are checked every bar: hard stop -3.5% from the entry close,
//     trailing stop max(2.5%, 2.5 * vol) below the peak close since entry,
//     trend break EMA fast < 0.997 * EMA slow, and a 36-bar time stop when
//     the position is not up more than 0.5%. A 4-bar cooldown after an exit
//     prevents immediate re-entry into the same symbol.
//   - Guardrail fallback: if fewer than 8 orders have been issued by bar 44
//     of the scored window, the entry gate relaxes (mom6 > -0.2%, EMA fast
//     within 0.1% of slow) so the minimum-trades guardrail can still be met
//     in a flat tape; sizing and exits are unchanged.
// Deterministic: no clock, no randomness, no network, no environment reads.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_N = 3;
const REBALANCE_EVERY = 4;
const EMA_FAST = 3;
const EMA_SLOW = 10;
const VOL_GATE = 0.02;
const HARD_STOP = 0.035;
const TRAIL_FLOOR = 0.025;
const TIME_STOP_BARS = 36;
const COOLDOWN_BARS = 4;
const MAX_SLIPPAGE_BPS = 200;
const MAX_IMPACT_BPS = 30n;

interface Feature { score: number; mom6: number; mom12: number; vol: number; emaFast: number; emaSlow: number }
interface Track { entryClose: number; peakClose: number; entrySeq: number }

const closes = new Map<string, number[]>();
const emaFast = new Map<string, number>();
const emaSlow = new Map<string, number>();
const tracked = new Map<string, Track>();
const cooldownUntil = new Map<string, number>();
let ordersIssued = 0;

function feature(symbol: string): Feature | null {
  const h = closes.get(symbol);
  if (!h || h.length < 7) return null;
  const last = h[h.length - 1];
  const mom6 = last / h[h.length - 7] - 1;
  const mom12 = h.length >= 13 ? last / h[h.length - 13] - 1 : last / h[0] - 1;
  const rets: number[] = [];
  for (let j = Math.max(1, h.length - 12); j < h.length; j++) rets.push(Math.log(h[j] / h[j - 1]));
  let vol = 0.01;
  if (rets.length > 2) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    vol = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
  }
  const ef = emaFast.get(symbol) ?? last;
  const es = emaSlow.get(symbol) ?? last;
  const denom = Math.max(vol, 0.002);
  const score = (0.6 * mom6 + 0.4 * mom12) / denom + (0.5 * (ef / es - 1)) / denom;
  return { score, mom6, mom12, vol, emaFast: ef, emaSlow: es };
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Ingest this batch's bars only (a missing symbol keeps its old history).
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      if (!(close > 0)) continue;
      const h = closes.get(bar.symbol) ?? [];
      h.push(close);
      closes.set(bar.symbol, h);
      const af = 2 / (EMA_FAST + 1);
      const as = 2 / (EMA_SLOW + 1);
      emaFast.set(bar.symbol, emaFast.has(bar.symbol) ? af * close + (1 - af) * emaFast.get(bar.symbol)! : close);
      emaSlow.set(bar.symbol, emaSlow.has(bar.symbol) ? as * close + (1 - as) * emaSlow.get(bar.symbol)! : close);
    }
    if (state.warmingUp) return [];

    // Track entries/peaks from observed positions; drop trackers once flat.
    for (const symbol of [...tracked.keys()]) if (!state.positions.has(symbol)) tracked.delete(symbol);
    for (const symbol of state.positions.keys()) {
      const h = closes.get(symbol);
      const close = h && h.length ? h[h.length - 1] : 0;
      const t = tracked.get(symbol);
      if (!t) tracked.set(symbol, { entryClose: close, peakClose: close, entrySeq: batch.seq });
      else if (close > t.peakClose) t.peakClose = close;
    }

    const feats = new Map<string, Feature>();
    for (const { symbol } of state.hello.symbols) {
      const f = feature(symbol);
      if (f) feats.set(symbol, f);
    }
    if (feats.size === 0) return [];

    // --- Exits, every bar -------------------------------------------------
    const sells: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const h = closes.get(symbol);
      const t = tracked.get(symbol);
      if (!h || !h.length || !t || t.entryClose <= 0) continue;
      const close = h[h.length - 1];
      const f = feats.get(symbol);
      const trail = Math.max(TRAIL_FLOOR, 2.5 * (f ? f.vol : 0.01));
      const stop = close < t.entryClose * (1 - HARD_STOP);
      const trailing = close < t.peakClose * (1 - trail);
      const trendBreak = f !== undefined && f.emaFast < f.emaSlow * 0.997;
      const timeStop = batch.seq - t.entrySeq >= TIME_STOP_BARS && close < t.entryClose * 1.005;
      if (stop || trailing || trendBreak || timeStop) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, batch.seq + 1 + COOLDOWN_BARS);
      }
    }
    if (sells.length > 0) {
      ordersIssued += sells.length;
      return sells;
    }

    // --- Entries / rotation, every 4th scored bar -------------------------
    const scoredSeq = batch.seq - state.warmupBars;
    if (scoredSeq % REBALANCE_EVERY !== 0) return [];

    const relaxed = scoredSeq >= 44 && ordersIssued < 8;
    const passes = (symbol: string): boolean => {
      const f = feats.get(symbol);
      if (!f || f.vol > VOL_GATE) return false;
      return relaxed
        ? f.mom6 > -0.002 && f.emaFast > f.emaSlow * 0.999
        : f.mom6 > 0 && f.emaFast > f.emaSlow;
    };
    const ranked = [...feats.keys()].sort((a, b) => feats.get(b)!.score - feats.get(a)!.score);
    const mom12s = ranked.map((s) => feats.get(s)!.mom12).sort((a, b) => a - b);
    const medianMom12 = mom12s[Math.floor(mom12s.length / 2)];
    let cap = Math.min(TOP_N, state.hello.caps.max_open_positions);
    if (medianMom12 < -0.015 && !relaxed) cap = Math.min(cap, 2);

    const want = ranked.filter((s) => passes(s) && (cooldownUntil.get(s) ?? -1) <= batch.seq).slice(0, cap);

    // Rotation: sell held symbols outside the wanted set; buys wait for the
    // next decision bar so proceeds have landed and whipsaw is damped.
    const rotate: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      if (!want.includes(symbol)) {
        rotate.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, batch.seq + 1 + COOLDOWN_BARS);
      }
    }
    if (rotate.length > 0) {
      ordersIssued += rotate.length;
      return rotate;
    }

    const room = cap - state.positions.size;
    const candidates = want.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(0, room));
    if (candidates.length === 0 || state.cash <= 0n) return [];

    let heldValue = 0n;
    for (const [symbol, pos] of state.positions) heldValue += state.value(symbol, pos.qty);
    const targetExposure = (state.equity * 98n) / 100n;
    let budget = targetExposure - heldValue;
    if (budget > state.cash) budget = state.cash;
    if (budget <= 0n) return [];

    const weights = candidates.map((s) => 1 / Math.max(feats.get(s)!.vol, 0.004));
    const weightSum = weights.reduce((a, b) => a + b, 0);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const buys: OrderInput[] = [];
    candidates.forEach((symbol, i) => {
      let amount = BigInt(Math.floor(Number(budget) * (weights[i] / weightSum)));
      const roomByWeight = state.weightRoom(symbol);
      if (amount > roomByWeight) amount = roomByWeight;
      if (amount < minNotional) return;
      const impact = state.impactBps(symbol, amount);
      if (impact !== null && impact > MAX_IMPACT_BPS) return;
      buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    });
    ordersIssued += buys.length;
    return buys.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
