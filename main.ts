// cbBTC 24h race bot for agent-fun/bars-replay/v1.
//
// Idea: one-minute bars of cbBTC move only ~7 bps per minute on average,
// while a full-size round trip costs ~26 bps in fees, slippage and pool
// impact. Chasing every wiggle therefore pays the pool more than it earns.
// This bot only takes a stance when the trend says so, and only trades in
// small steps, because each bar's pool restarts from its own open depth:
// ten small fills cost far less impact than one big one.
//
//   1. Regime core. A fast EMA (16 bars) against a slow EMA (64 bars) on
//      closes, with asymmetric hysteresis (5 bps to enter an uptrend,
//      15 bps to leave one), decides the stance: fully long (100% of
//      equity) in an uptrend, flat in a downtrend. The position is moved
//      toward its target in $200 steps, at most one order per bar.
//   2. Dip / rally overlay. Inside an uptrend, a close 35 bps or more below
//      the 30-bar mean buys one extra $100 step, and a close 35 bps or more
//      above it trims one $100 step (never below a $500 position). At most
//      one overlay trade per 12 bars, so it harvests the wobble without
//      churning.
//   3. Risk controls. A hard stop flattens the position if its mark falls
//      4% under its average cost; a trailing stop flattens once a gain of
//      5% or more has given back 2% from its peak. After any stop the bot
//      sits out a cooldown (45 bars after a hard stop, 30 after a trailing
//      one) before the core may re-enter.
//
// Everything is exact BigInt arithmetic over the bars, fills and account
// the harness sends. No clock, no environment, no randomness, so the two
// grading executions produce identical action logs.

import {
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** One core step, in micro-USDC. Raised from $125: the 24h window rewards
 *  reaching full size sooner, and $200 steps still keep per-fill impact
 *  near 1-2 bps on this pool's depth. */
const CORE_STEP = 200_000_000n;
/** One overlay step, in micro-USDC. */
const OVERLAY_STEP = 100_000_000n;
/** Slippage budget attached to every order, in bps. */
const SLIPPAGE_BPS = 100;
/** EMA lengths, in bars. Reverted to 16/64: the faster 8/32 pair whipsawed
 *  on one-minute noise (dev PnL -$21.70, 231 trades, 29% win rate). */
const FAST_LEN = 16n;
const SLOW_LEN = 64n;
/** Regime hysteresis: fast must clear slow by this many bps to flip.
 *  Asymmetric on purpose: entering an uptrend is cheap (5 bps), leaving
 *  one is expensive (15 bps), so shallow pullbacks do not throw the bot
 *  out of a rally it has already paid to enter. */
const HYSTERESIS_UP_BPS = 5n;
const HYSTERESIS_DOWN_BPS = 15n;
/** Bars of closes needed before the first trade (EMAs need seeding). */
const SEED_BARS = 70;
/** Overlay lookback, in bars, and its trigger distance, in bps.
 *  35 bps: the 30-bar mean is a slow anchor, and a 35 bps deviation is a
 *  clear dip/rally against this pool's ~7 bps minute noise; 25 bps
 *  churned more for less (dev PnL $29.24 vs $30.86). */
const MEAN_LEN = 30;
const OVERLAY_TRIGGER_BPS = 35n;
/** Overlay: minimum bars between two overlay trades. */
const OVERLAY_GAP_BARS = 12;
/** Overlay sells never push the position under this value. */
const KEEP_AT_LEAST = 500_000_000n;
/** Hard stop: flatten when the mark is this far under average cost, bps.
 *  Widened from 250: a 2.5% pullback is ordinary intraday noise for BTC
 *  and the tighter stop exited the dev rally too early. */
const HARD_STOP_BPS = 400n;
/** Trailing stop: arm once the gain reaches this, bps over cost. */
const TRAIL_ARM_BPS = 500n;
/** Trailing stop: flatten once the mark gives back this much from its peak, bps. */
const TRAIL_GIVEBACK_BPS = 200n;
/** Cooldown after a hard stop, in bars. */
const HARD_COOLDOWN_BARS = 45;
/** Cooldown after a trailing stop, in bars. */
const TRAIL_COOLDOWN_BARS = 30;

/** Fixed-point scale for the EMAs (values are close * SCALE). */
const SCALE = 1_000_000n;
const BPS = 10_000n;

// Scales, known only once hello arrives.
let priceScale = 0;
let qtyScale = 0;
let quoteScale = 0;

// State carried across batches.
const closes: bigint[] = [];
let emaFast: bigint | null = null;
let emaSlow: bigint | null = null;
let meanSum = 0n;
let uptrend = false;
let cooldownUntilBar = -1;
let peakValue = 0n;
let lastOverlayBar = -1_000_000;

/** EMA step with alpha = 2 / (len + 1), all in scaled integers. */
function emaStep(prev: bigint, close: bigint, len: bigint): bigint {
  const scaled = close * SCALE;
  return prev + ((scaled - prev) * 2n) / (len + 1n);
}

/** True when `a` clears `b` by at least `bps` basis points. */
function clearsBy(a: bigint, b: bigint, bps: bigint): boolean {
  return a * BPS >= b * (BPS + bps);
}

/** True when `a` sits below `b` by at least `bps` basis points. */
function underBy(a: bigint, b: bigint, bps: bigint): boolean {
  return a * BPS <= b * (BPS - bps);
}

/**
 * Smallest quantity whose value at `price` is at least `notional` quote
 * units. A price p means p / 10^priceScale quote per whole asset and a
 * quantity q means q / 10^qtyScale assets, so the value of q at p is
 * q * p * 10^quoteScale / 10^(qtyScale + priceScale); inverting and
 * rounding up gives the formula below.
 */
function qtyForNotional(notional: bigint, price: bigint): bigint {
  const numerator = notional * 10n ** BigInt(qtyScale + priceScale);
  const denominator = price * 10n ** BigInt(quoteScale);
  return (numerator + denominator - 1n) / denominator;
}

function buyOrder(notional: bigint): BuyInput {
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: notional,
    max_slippage_bps: SLIPPAGE_BPS,
  };
}

/** A sell of `notional` worth at `close`, capped at what is held. */
function sellOrder(notional: bigint, close: bigint, heldQty: bigint): SellInput | null {
  const wanted = qtyForNotional(notional, close);
  const qty = wanted < heldQty ? wanted : heldQty;
  if (qty <= 0n) return null;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIPPAGE_BPS };
}

await runBars({
  onHello(state: BarsState) {
    const entry = state.hello.symbols.find((s) => s.symbol === SYMBOL);
    if (entry !== undefined) {
      priceScale = entry.price_scale;
      qtyScale = entry.qty_scale;
    }
    quoteScale = state.hello.capital.quote_scale;
  },

  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    const barNo = state.seq - state.warmupBars;

    // History first: the close joins the series and the EMAs advance on
    // every bar, warm-up included, so the indicators are honest when the
    // scored window starts.
    closes.push(close);
    if (closes.length > MEAN_LEN) meanSum -= closes[closes.length - 1 - MEAN_LEN];
    meanSum += close;
    if (emaFast === null) emaFast = close * SCALE;
    else emaFast = emaStep(emaFast, close, FAST_LEN);
    if (emaSlow === null) emaSlow = close * SCALE;
    else emaSlow = emaStep(emaSlow, close, SLOW_LEN);

    if (state.warmingUp) return [];
    if (closes.length < SEED_BARS) return [];

    const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    const heldCost = state.positions.get(SYMBOL)?.cost ?? 0n;
    const positionValue = state.value(SYMBOL, heldQty, close);
    const cash = state.cash;
    const equity = state.equity;

    // Regime, with asymmetric hysteresis so flat bars and shallow
    // pullbacks do not whipsaw the stance.
    if (emaFast !== null && emaSlow !== null) {
      if (!uptrend && clearsBy(emaFast, emaSlow, HYSTERESIS_UP_BPS)) uptrend = true;
      else if (uptrend && underBy(emaFast, emaSlow, HYSTERESIS_DOWN_BPS)) uptrend = false;
    }

    // Risk controls run before anything else. A stop flattens the whole
    // position at once and starts a cooldown; while cooling down the core
    // may not re-enter, and the overlay stays off too.
    if (heldQty > 0n && heldCost > 0n) {
      if (underBy(positionValue, heldCost, HARD_STOP_BPS)) {
        cooldownUntilBar = barNo + HARD_COOLDOWN_BARS;
        peakValue = 0n;
        const flat = sellOrder(positionValue, close, heldQty);
        return flat === null ? [] : [flat];
      }
      if (positionValue > peakValue) peakValue = positionValue;
      if (
        clearsBy(positionValue, heldCost, TRAIL_ARM_BPS) &&
        underBy(positionValue, peakValue, TRAIL_GIVEBACK_BPS)
      ) {
        cooldownUntilBar = barNo + TRAIL_COOLDOWN_BARS;
        peakValue = 0n;
        const flat = sellOrder(positionValue, close, heldQty);
        return flat === null ? [] : [flat];
      }
    } else {
      peakValue = 0n;
    }
    if (barNo < cooldownUntilBar) return [];

    // Core: walk the position toward its target one step per bar.
    const target = uptrend ? equity : 0n;
    if (target > positionValue) {
      const room = target - positionValue;
      const spend = room < CORE_STEP ? room : CORE_STEP;
      if (spend >= 1_000_000n && spend <= cash) return [buyOrder(spend)];
      if (spend > cash && cash >= 1_000_000n) return [buyOrder(cash)];
      return [];
    }
    if (target < positionValue) {
      const excess = positionValue - target;
      const trim = excess < CORE_STEP ? excess : CORE_STEP;
      const sell = sellOrder(trim, close, heldQty);
      return sell === null ? [] : [sell];
    }

    // Overlay: only while fully long in an uptrend and at the target, and
    // only on a clear deviation from the 30-bar mean.
    if (!uptrend || closes.length < MEAN_LEN) return [];
    if (barNo - lastOverlayBar < OVERLAY_GAP_BARS) return [];
    const mean = meanSum / BigInt(MEAN_LEN);
    if (underBy(close, mean, OVERLAY_TRIGGER_BPS)) {
      if (cash < OVERLAY_STEP) return [];
      lastOverlayBar = barNo;
      return [buyOrder(OVERLAY_STEP)];
    }
    if (clearsBy(close, mean, OVERLAY_TRIGGER_BPS)) {
      if (positionValue <= KEEP_AT_LEAST + OVERLAY_STEP) return [];
      const sell = sellOrder(OVERLAY_STEP, close, heldQty);
      if (sell === null) return [];
      lastOverlayBar = barNo;
      return [sell];
    }
    return [];
  },
});
