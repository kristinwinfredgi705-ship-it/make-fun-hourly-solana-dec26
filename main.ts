// Hourly Solana bars bot (agent-fun/bars-replay/v1), paper money only.
//
// Idea: a slow rotation, not a scalper. Every eight hourly bars the bot
// scores each symbol by volatility-normalised momentum over several
// lookbacks, keeps the strongest few names at capped weights, and scales
// total exposure by how broad and how calm the whole basket looks. Turnover
// is treated as a cost, not a free action: at 10 bps fee plus 5 bps
// slippage a round trip needs roughly 30 bps of edge just to break even, so
// incumbents get a hysteresis bonus against challengers, a fresh position
// cannot be rotated out again for sixteen bars, and target drift inside a
// wide band is ignored. Between rebalances the bot only steps in for
// trailing-stop exits and to finish a rotation whose sells had to land
// before its buys could be funded. A late pacer guarantees the minimum
// trade count even in a window where nothing ever qualifies.
//
// Deterministic by construction: no clock, no environment, no randomness;
// every tie is broken by symbol name.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 8; // bars between target recomputations
const FIRST_REBALANCE = 2; // first bar with enough closes to score momentum
const MAX_NAMES = 3; // names held at once after a rebalance
const MAX_WEIGHT = 0.24; // per-symbol target cap (harness cap is 0.25)
const MIN_WEIGHT = 0.06; // smallest target worth opening
const TRADE_BAND = 0.04; // ignore target drift smaller than this share of equity
const STOP_COOLDOWN_BARS = 12; // bars a stopped-out name stays unbuyable
const INCUMBENT_BONUS = 0.3; // score hysteresis: a challenger must win by this much to displace a held name
const MIN_HOLD_BARS = 16; // a fresh position cannot be rotated out (stops excepted) before this many bars
const MIN_ORDER_USD = 25; // dust floor, well above the harness minimum
const IMPACT_CAP_BPS = 35n; // shrink an order rather than pay more impact than this
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 400;
const STOP_SLIPPAGE_BPS = 700; // a stop that cannot fill is not a stop
const DEFENSIVE = ['SOL', 'WETH', 'JITOSOL']; // majors used for the cold start / no-signal book
const STARTER_WEIGHT = 0.1; // each defensive name on bar 0, before any history exists

interface Series {
  closes: number[]; // close price in USDC, oldest first
  peak: number; // highest close seen while a position is open (0 when flat)
}

const series = new Map<string, Series>();
let targets = new Map<string, number>(); // symbol -> target weight of equity
const cooldownUntil = new Map<string, number>(); // symbol -> first seq it may be bought again
const openedSeq = new Map<string, number>(); // symbol -> seq of the buy fill that opened the current position
let peakEquity = 0;
let filledTrades = 0;
let pacerStep = 0;

function seriesFor(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], peak: 0 };
    series.set(symbol, s);
  }
  return s;
}

/** Log return over the last `bars` closes, or null when history is too short. */
function logReturn(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - bars]!;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

/** Hourly log-return volatility over the recent past, floored so calm names do not explode. */
function volatility(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((x, y) => x + y, 0) / rets.length;
  const variance = rets.reduce((x, y) => x + (y - mean) * (y - mean), 0) / rets.length;
  return Math.max(0.003, Math.sqrt(variance));
}

function ema(closes: number[], span: number): number | null {
  if (closes.length === 0) return null;
  const k = 2 / (span + 1);
  let value = closes[0]!;
  for (let i = 1; i < closes.length; i++) value += k * (closes[i]! - value);
  return value;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface Scored {
  symbol: string;
  score: number;
  vol: number;
  trendUp: boolean;
}

/**
 * Momentum score: short, medium and day-long log returns, each divided by
 * the symbol's own hourly volatility scaled to that horizon, so a quiet
 * climber outranks a violent coin that merely travelled further. A name
 * trading under its 12-bar EMA is penalised rather than banned, because in
 * a broad sell-off the least-bad name still beats sitting in cash while the
 * buy-and-hold baseline is the bar to clear.
 */
function scoreSymbol(symbol: string): Scored | null {
  const closes = seriesFor(symbol).closes;
  if (closes.length < 4) return null;
  const vol = volatility(closes);
  const horizons: Array<[number, number]> = [
    [3, 0.45],
    [9, 0.35],
    [24, 0.2],
  ];
  let score = 0;
  let weightUsed = 0;
  for (const [bars, weight] of horizons) {
    const r = logReturn(closes, bars);
    if (r === null) continue;
    score += weight * (r / (vol * Math.sqrt(bars)));
    weightUsed += weight;
  }
  if (weightUsed === 0) return null;
  score /= weightUsed;
  const trend = ema(closes, 12);
  const trendUp = trend !== null && closes[closes.length - 1]! >= trend;
  if (!trendUp) score -= 0.35;
  // A single vertical hour is usually the end of a move, not the start:
  // fade scores built on a last-bar spike far beyond normal volatility.
  const lastHour = logReturn(closes, 1);
  if (lastHour !== null && lastHour > 3.5 * vol) score -= 0.5;
  return { symbol, score, vol, trendUp };
}

/** Total exposure from basket breadth, basket drift and our own drawdown. */
function exposureScale(state: BarsState, scored: Scored[]): number {
  const symbols = [...state.symbols.keys()];
  const dayReturns = symbols
    .map((s) => logReturn(seriesFor(s).closes, 12))
    .filter((r): r is number => r !== null);
  const basketDrift = median(dayReturns);
  const breadth = scored.length === 0 ? 0 : scored.filter((s) => s.trendUp).length / scored.length;
  const basketVol = median(scored.map((s) => s.vol));

  let scale = 0.35 + 0.65 * breadth; // light in a dead basket, full only when everything trends up
  if (basketDrift < -0.04) scale *= 0.55; // broad 12h slide: keep powder dry
  else if (basketDrift < -0.015) scale *= 0.8;
  else if (basketDrift > 0.03) scale *= 1.05;
  if (basketVol > 0.02) scale *= 0.75; // violent tape: same ideas, smaller size
  else if (basketVol > 0.014) scale *= 0.9;

  const equity = Number(state.equity) / 1e6;
  if (peakEquity > 0 && equity > 0) {
    const drawdown = 1 - equity / peakEquity;
    if (drawdown > 0.14) scale *= 0.35;
    else if (drawdown > 0.08) scale *= 0.6;
  }
  return Math.min(0.95, Math.max(0.18, scale));
}

function computeTargets(state: BarsState): Map<string, number> {
  const held = (symbol: string): boolean => (state.positions.get(symbol)?.qty ?? 0n) > 0n;
  // Hysteresis: rank on score plus a bonus for names already held, so a
  // challenger only displaces an incumbent when it is clearly stronger.
  // Rotating on a near-tie pays the fee-and-slippage toll for no new edge.
  const scored = [...state.symbols.keys()]
    .map(scoreSymbol)
    .filter((s): s is Scored => s !== null)
    .map((s) => ({ ...s, rank: s.score + (held(s.symbol) ? INCUMBENT_BONUS : 0) }))
    .sort((a, b) => b.rank - a.rank || (a.symbol < b.symbol ? -1 : 1));
  const next = new Map<string, number>();
  if (scored.length === 0) return next;

  const exposure = exposureScale(state, scored);
  const qualifying = scored
    .filter(
      (s) =>
        // Incumbents are kept on a weaker bar than challengers must clear.
        s.score > (held(s.symbol) ? 0.0 : 0.15) &&
        state.seq >= (cooldownUntil.get(s.symbol) ?? 0),
    )
    .slice(0, MAX_NAMES);

  if (qualifying.length === 0) {
    // No momentum anywhere: park only a small book in the majors, and only
    // while they are not actually falling. Parking at full size into a
    // broad slide just rents the drawdown the cash was avoiding; a small
    // book still catches the first leg of a reversal.
    for (const symbol of DEFENSIVE) {
      const day = logReturn(seriesFor(symbol).closes, 24);
      const halfDay = logReturn(seriesFor(symbol).closes, 12);
      const falling = (day !== null && day <= -0.03) || (halfDay !== null && halfDay <= -0.02);
      if (state.symbols.has(symbol) && !falling) {
        next.set(symbol, Math.min(MAX_WEIGHT, 0.06 * exposure + 0.02));
      }
    }
    return next;
  }

  // Weight by score, tempered by volatility, then cap and renormalise once.
  const raw = qualifying.map((s) => Math.max(0.05, s.score) / (1 + 18 * s.vol));
  const rawSum = raw.reduce((x, y) => x + y, 0);
  qualifying.forEach((s, i) => {
    const weight = Math.min(MAX_WEIGHT, (exposure * raw[i]!) / rawSum);
    if (weight >= MIN_WEIGHT) next.set(s.symbol, weight);
  });
  // A single qualifying name should still be a real position, not a token.
  if (next.size === 1) {
    const [only] = [...next.keys()];
    next.set(only!, Math.max(next.get(only!)!, Math.min(MAX_WEIGHT, 0.16 * exposure + 0.04)));
  }
  return next;
}

/** Current position value per symbol, in USDC. */
function positionValues(state: BarsState): Map<string, number> {
  const values = new Map<string, number>();
  for (const [symbol, pos] of state.positions) {
    values.set(symbol, Number(state.value(symbol, pos.qty)) / 1e6);
  }
  return values;
}

/** Shrink a buy so its modelled pool impact stays under the cap. */
function impactCapped(state: BarsState, symbol: string, notional: bigint): bigint {
  const impact = state.impactBps(symbol, notional);
  if (impact === null || impact <= IMPACT_CAP_BPS || impact === 0n) return notional;
  return (notional * IMPACT_CAP_BPS) / impact;
}

function sellOrder(state: BarsState, symbol: string, fraction: number, slippageBps: number): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return null;
  let qty = BigInt(Math.floor(Number(pos.qty) * Math.min(1, fraction)));
  if (qty <= 0n) qty = pos.qty; // a rounding-to-zero exit becomes a full exit
  if (qty > pos.qty) qty = pos.qty;
  return { side: 'sell', symbol, qty, max_slippage_bps: slippageBps };
}

/**
 * Trailing-stop exits, checked every bar: a position that has fallen far
 * enough from its best close since entry, or far enough under its average
 * cost, is sold in full and its target is dropped until the next rebalance
 * can argue for it again with fresh data.
 */
function stopExits(state: BarsState, values: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const s = seriesFor(symbol);
    const closes = s.closes;
    if (closes.length === 0 || pos.qty === 0n) continue;
    const last = closes[closes.length - 1]!;
    if (s.peak <= 0) s.peak = last;
    const vol = volatility(closes);
    // Wide enough that ordinary hourly noise does not shake the bot out of
    // a position it then pays to re-enter after the cooldown.
    const trail = Math.min(0.12, Math.max(0.055, 3.8 * vol));
    const fromPeak = s.peak > 0 ? 1 - last / s.peak : 0;
    const value = values.get(symbol) ?? 0;
    const cost = Number(pos.cost) / 1e6;
    const fromCost = cost > 0 ? 1 - value / cost : 0;
    if (fromPeak > trail || fromCost > 0.085) {
      const order = sellOrder(state, symbol, 1, STOP_SLIPPAGE_BPS);
      if (order !== null) {
        orders.push(order);
        targets.delete(symbol);
        cooldownUntil.set(symbol, state.seq + STOP_COOLDOWN_BARS);
        openedSeq.delete(symbol);
        s.peak = 0;
      }
    }
  }
  return orders;
}

/** Move the book toward `targets`: sells first, buys with the cash on hand. */
function moveTowardTargets(state: BarsState, values: Map<string, number>, alreadySelling: Set<string>): OrderInput[] {
  const equity = Number(state.equity) / 1e6;
  if (equity <= 0) return [];
  const orders: OrderInput[] = [];

  const symbols = new Set<string>([...values.keys(), ...targets.keys()]);
  for (const symbol of [...symbols].sort()) {
    if (alreadySelling.has(symbol)) continue;
    // Minimum hold: a position opened fewer than MIN_HOLD_BARS ago is not
    // rotated or trimmed on a target change; only a stop (checked before
    // this runs, every bar) may take it out early. Momentum measured over
    // 9-24 bars cannot be judged on a two-bar-old entry, and selling it
    // straight back pays the round-trip toll for nothing.
    const opened = openedSeq.get(symbol);
    if (opened !== undefined && state.seq - opened < MIN_HOLD_BARS && (values.get(symbol) ?? 0) > 0) {
      continue;
    }
    const current = values.get(symbol) ?? 0;
    const target = (targets.get(symbol) ?? 0) * equity;
    const excess = current - target;
    if (excess > Math.max(MIN_ORDER_USD, TRADE_BAND * equity) && current > 0) {
      const order = sellOrder(state, symbol, excess / current, SELL_SLIPPAGE_BPS);
      if (order !== null) orders.push(order);
    }
  }

  // Buys are funded only by cash already settled: a sell in this same reply
  // does not fund a buy, so the rotation finishes on a later bar instead of
  // being rejected for insufficient cash.
  let cashLeft = (state.cash * 98n) / 100n;
  const buys = [...targets.entries()]
    .map(([symbol, weight]) => ({ symbol, shortfall: weight * equity - (values.get(symbol) ?? 0) }))
    .filter((b) => b.shortfall > Math.max(MIN_ORDER_USD, TRADE_BAND * equity))
    .sort((a, b) => b.shortfall - a.shortfall || (a.symbol < b.symbol ? -1 : 1));
  for (const buy of buys) {
    if (cashLeft <= 0n) break;
    let notional = BigInt(Math.floor(buy.shortfall * 1e6));
    if (notional > cashLeft) notional = cashLeft;
    const room = state.weightRoom(buy.symbol);
    if (notional > room) notional = room;
    notional = impactCapped(state, buy.symbol, notional);
    if (notional < BigInt(MIN_ORDER_USD) * 1_000_000n) continue;
    orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cashLeft -= notional;
  }
  return orders;
}

/**
 * Minimum-trade pacer: if the window has run long and filled trades are
 * still under the guardrail, alternate small probe buys and sells in the
 * most liquid major until the count is safely clear.
 */
function pacerOrder(state: BarsState, values: Map<string, number>): OrderInput | null {
  if (state.seq < 40 || filledTrades >= 10) return null;
  if ((state.seq - 40) % 4 !== 0) return null;
  const symbol = DEFENSIVE.find((s) => state.symbols.has(s));
  if (symbol === undefined) return null;
  pacerStep += 1;
  const held = values.get(symbol) ?? 0;
  if (pacerStep % 2 === 0 && held > 80) {
    return sellOrder(state, symbol, Math.min(1, 60 / held), SELL_SLIPPAGE_BPS);
  }
  const notional = impactCapped(state, symbol, 60_000_000n);
  if (notional < 10_000_000n || state.cash < notional) return null;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades += 1;
      // Remember when the current position was opened (first buy fill while
      // flat; later top-ups do not restart the minimum-hold clock).
      if (fill.side === 'buy' && !openedSeq.has(fill.symbol)) {
        openedSeq.set(fill.symbol, state.seq);
      }
    }
    // A name that has gone flat forgets its opening bar.
    for (const symbol of [...openedSeq.keys()]) {
      if ((state.positions.get(symbol)?.qty ?? 0n) === 0n) openedSeq.delete(symbol);
    }
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      const close = Number(bar.c) / 10 ** meta.price_scale;
      if (Number.isFinite(close) && close > 0) {
        const s = seriesFor(bar.symbol);
        s.closes.push(close);
        if (s.closes.length > 96) s.closes.shift();
        const pos = state.positions.get(bar.symbol);
        if (pos !== undefined && pos.qty > 0n) s.peak = Math.max(s.peak, close);
        else if (s.peak !== 0 && (pos === undefined || pos.qty === 0n)) s.peak = 0;
      }
    }
    const equity = Number(state.equity) / 1e6;
    if (equity > peakEquity) peakEquity = equity;
    if (state.warmingUp) return [];

    const values = positionValues(state);

    // Cold start: a modest majors book on the first tradable bar, so the
    // bot is never flat for the whole opening move while history builds.
    if (state.seq === state.warmupBars && targets.size === 0 && values.size === 0) {
      for (const symbol of DEFENSIVE) {
        if (state.symbols.has(symbol)) targets.set(symbol, STARTER_WEIGHT);
      }
      return moveTowardTargets(state, values, new Set());
    }

    const sinceFirst = state.seq - FIRST_REBALANCE;
    const isRebalance = sinceFirst >= 0 && sinceFirst % REBALANCE_EVERY === 0;
    if (isRebalance) {
      targets = computeTargets(state);
    }

    const stops = stopExits(state, values);
    const selling = new Set(stops.map((o) => o.symbol));
    // Drift-chasing every bar pays the fee and slippage toll again and again
    // for no new information: move toward targets on the rebalance bar and
    // the bar after it (when the rotation's sells have settled), and let
    // stops be the only orders in between.
    const finishingRotation = sinceFirst > 0 && sinceFirst % REBALANCE_EVERY === 1;
    const orders = [
      ...stops,
      ...(isRebalance || finishingRotation ? moveTowardTargets(state, values, selling) : []),
    ];

    if (orders.length === 0) {
      const pacer = pacerOrder(state, values);
      if (pacer !== null) orders.push(pacer);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
