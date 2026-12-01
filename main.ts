// SPDX-License-Identifier: MIT
// Pulse Rider — long-only cbBTC scalper for make.fun btc-race-4h-20261201-1000.
//
// The harness sends one closed 1-minute bar per batch, and every order decided
// on a bar fills at the next bar's open. The bot keeps no clock, no network,
// no files and no dice: the same bars always produce the same replies.
//
// How it trades:
//   * Trend seat — a 60-minute breakout (return of 1% or more) confirmed by a
//     positive 15-minute return and a close above the 90-bar mean, sized at
//     80% of equity. It banks a third of the seat at +1.5% and another third
//     at +3%, and gets out on a 2.5% hard stop, a 2% trailing stop, or after
//     600 bars held.
//   * Pace keeper — the race only ranks bots with 20 or more trades inside
//     the 4-hour window, so the bot chases a front-loaded fill schedule (22
//     fills owed by bar 210, then one more every 48 bars). While it trails
//     that schedule it takes small 12%-of-equity nibbles on any sharp
//     15-minute move, up or down, and exits them fast (+0.5% / -0.3% /
//     10 bars). A trend seat steps aside early when the fill count is in
//     danger, so the schedule never starves.
//   * Drawdown brake — size halves once equity sits 10% under its peak, and
//     no fresh seat opens at 18% down, far inside the 25% guardrail.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** One basis point is 0.01%; every percentage in this file is counted in them. */
const BPS = 10_000n;

// --- trend seat -------------------------------------------------------------
const RET_FAST_BARS = 15;
const RET_SLOW_BARS = 60;
const SMA_BARS = 90;
const TREND_RET_BPS = 100n; // 60-minute return that counts as a breakout
const FAST_RET_BPS = 8n; // 15-minute return that must agree with it
const TREND_SIZE_BPS = 8_000n; // 80% of equity per trend seat
const HARD_STOP_BPS = 250n; // 2.5% under cost
const TRAIL_STOP_BPS = 200n; // 2.0% under the best close since entry
const TP1_BPS = 150n; // bank a third of the seat at +1.5%
const TP2_BPS = 300n; // bank another third at +3.0%
const MAX_HOLD_BARS = 600;
const COOLDOWN_BARS = 14;

// --- pace keeper ------------------------------------------------------------
const PACE_EARLY_FILLS = 22; // fills owed by the end of the front-load
const PACE_EARLY_BAR = 210; // the front-load ends at this bar
const PACE_LATE_EVERY = 48; // one more fill owed every 48 bars after that
const PACE_SIZE_BPS = 1_200n; // 12% of equity per pace nibble
const PACE_MOVE_BPS = 10n; // 15-minute move that triggers a nibble, either way
const PACE_TP_BPS = 50n; // take profit at +0.5%
const PACE_STOP_BPS = 30n; // cut the nibble at -0.3%
const PACE_HOLD_BARS = 10;
const PACE_COOLDOWN_BARS = 2;

// --- step-aside: a trend seat makes room when fills fall behind -------------
const STEP_EARLY_BARS = 15;
const STEP_EARLY_DEFICIT = 3;
const STEP_LATE_BARS = 25;
const STEP_LATE_DEFICIT = 4;
const STEP_LATE_WITHIN_BPS = 100n; // still within 1% of cost

// --- drawdown brake -----------------------------------------------------------
const DD_HALVE_BPS = 1_000n; // halve size at 10% under the equity peak
const DD_STOP_BPS = 1_800n; // stop opening seats at 18% under the peak

// --- order limits ---------------------------------------------------------------
const SLIP_BUY_BPS = 150;
const SLIP_SELL_BPS = 300;
const MIN_BUY_UNITS = 100_000_000n; // 100 USDC, the harness minimum

/** Signed move from `from` to `to`, in basis points, truncated toward zero. */
function moveBps(from: bigint, to: bigint): bigint {
  if (from <= 0n) return 0n;
  return ((to - from) * BPS) / from;
}

/** How many fills the pace schedule owes by the end of bar `seq`. */
function fillsDue(seq: number): number {
  if (seq <= PACE_EARLY_BAR) return Math.floor((PACE_EARLY_FILLS * seq) / PACE_EARLY_BAR);
  return PACE_EARLY_FILLS + Math.floor((seq - PACE_EARLY_BAR) / PACE_LATE_EVERY);
}

/** A trend seat that is currently open, with its own bookkeeping. */
interface TrendSeat {
  enteredAt: number; // fill_bar of the buy that opened it
  bestClose: bigint; // highest close seen since the seat opened
  banked: number; // how many profit rungs have been banked already
}

/** A pace nibble that is currently open. */
interface PaceSeat {
  enteredAt: number; // fill_bar of the buy that opened it
}

class PulseRider {
  private closes: bigint[] = [];
  private fillsSeen = 0;
  private peakEquity = 0n;
  private trend: TrendSeat | null = null;
  private pace: PaceSeat | null = null;
  private lastTrendExit = -1_000_000;
  private lastPaceExit = -1_000_000;

  /** One reply per batch: settle what filled, then manage or open a seat. */
  decide(state: BarsState, batch: Batch): OrderInput[] {
    const close = state.close(SYMBOL);
    if (close === null) return [];
    this.closes.push(close);
    if (state.equity > this.peakEquity) this.peakEquity = state.equity;
    this.settleFills(state, batch);

    const held = state.positions.get(SYMBOL);
    if (held !== undefined) {
      if (this.pace !== null) return this.managePace(state, held.qty, held.cost, close);
      if (this.trend === null) {
        // A seat with no record behind it (never expected): adopt it as a
        // trend seat rather than leaving it unmanaged.
        this.trend = { enteredAt: state.seq, bestClose: close, banked: 0 };
      }
      return this.manageTrend(state, held.qty, held.cost, close);
    }
    return this.lookForEntry(state, close);
  }

  /** Fold this batch's fills into the counts and the open seats. */
  private settleFills(state: BarsState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      this.fillsSeen += 1;
      const id = fill.client_id;
      if (fill.side === 'buy' && id.startsWith('tb')) {
        this.trend = { enteredAt: fill.fill_bar, bestClose: BigInt(fill.price), banked: 0 };
        this.pace = null;
      } else if (fill.side === 'buy' && id.startsWith('pb')) {
        this.pace = { enteredAt: fill.fill_bar };
        this.trend = null;
      } else if (fill.side === 'sell' && id.startsWith('ts')) {
        if (state.positions.get(SYMBOL) === undefined) {
          // The seat is fully out: the re-entry cooldown starts now.
          this.trend = null;
          this.lastTrendExit = state.seq;
        } else if (this.trend !== null) {
          // Only a third left the seat: count the banked rung.
          this.trend.banked += 1;
        }
      } else if (fill.side === 'sell' && id.startsWith('ps')) {
        this.pace = null;
        this.lastPaceExit = state.seq;
      }
    }
  }

  /** Stops, profit rungs, max hold and step-aside for an open trend seat. */
  private manageTrend(state: BarsState, qty: bigint, cost: bigint, close: bigint): OrderInput[] {
    const seat = this.trend!;
    if (close > seat.bestClose) seat.bestClose = close;
    const heldFor = state.seq - seat.enteredAt;
    const gain = moveBps(cost, state.value(SYMBOL, qty, close));
    const giveBack = moveBps(seat.bestClose, close); // zero or negative
    const behind = fillsDue(state.seq) - this.fillsSeen;

    const stopHit = gain <= -HARD_STOP_BPS;
    const trailHit = giveBack <= -TRAIL_STOP_BPS;
    const stale = heldFor >= MAX_HOLD_BARS;
    const stepAsideEarly = heldFor >= STEP_EARLY_BARS && behind >= STEP_EARLY_DEFICIT && gain >= 0n;
    const stepAsideLate = heldFor >= STEP_LATE_BARS && behind >= STEP_LATE_DEFICIT && gain >= -STEP_LATE_WITHIN_BPS;
    if (stopHit || trailHit || stale || stepAsideEarly || stepAsideLate) {
      return [this.sellOrder(qty, state.seq, 'ts')];
    }

    // Bank a third of the seat at each profit rung, one rung per fill.
    const BANK_PARTS = 3n; // the seat banks one part in three per rung
    const rung = seat.banked === 0 ? TP1_BPS : seat.banked === 1 ? TP2_BPS : null;
    if (rung !== null && gain >= rung) {
      const third = qty / BANK_PARTS;
      if (third > 0n && state.value(SYMBOL, third, close) >= MIN_BUY_UNITS) {
        return [this.sellOrder(third, state.seq, 'ts')];
      }
    }
    return [];
  }

  /** Fast exit for an open pace nibble: take the pop, cut the fade, or age out. */
  private managePace(state: BarsState, qty: bigint, cost: bigint, close: bigint): OrderInput[] {
    const seat = this.pace!;
    const heldFor = state.seq - seat.enteredAt;
    const gain = moveBps(cost, state.value(SYMBOL, qty, close));
    if (gain >= PACE_TP_BPS || gain <= -PACE_STOP_BPS || heldFor >= PACE_HOLD_BARS) {
      return [this.sellOrder(qty, state.seq, 'ps')];
    }
    return [];
  }

  /** Flat: try a trend seat first, then a pace nibble when behind schedule. */
  private lookForEntry(state: BarsState, close: bigint): OrderInput[] {
    if (state.warmingUp) return [];
    const dd = this.drawdownBps(state);
    if (dd >= DD_STOP_BPS) return []; // brake: no fresh seats this deep
    const halve = dd >= DD_HALVE_BPS;

    if (this.trendSignal(close) && state.seq - this.lastTrendExit >= COOLDOWN_BARS) {
      const size = halve ? TREND_SIZE_BPS / 2n : TREND_SIZE_BPS;
      const spend = this.spendFor(state, size);
      if (spend !== null) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIP_BUY_BPS, client_id: `tb${state.seq}` }];
      }
    }

    if (this.paceSignal(state.seq, close) && state.seq - this.lastPaceExit >= PACE_COOLDOWN_BARS) {
      const size = halve ? PACE_SIZE_BPS / 2n : PACE_SIZE_BPS;
      const spend = this.spendFor(state, size);
      if (spend !== null) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIP_BUY_BPS, client_id: `pb${state.seq}` }];
      }
    }
    return [];
  }

  /** Breakout over the last hour, agreed by the last 15 minutes, above the mean. */
  private trendSignal(close: bigint): boolean {
    const n = this.closes.length;
    if (n < SMA_BARS) return false; // the 90-bar mean also covers the 60-bar lookback
    const hourAgo = this.closes[n - 1 - RET_SLOW_BARS]!;
    const quarterAgo = this.closes[n - 1 - RET_FAST_BARS]!;
    if (moveBps(hourAgo, close) < TREND_RET_BPS) return false;
    if (moveBps(quarterAgo, close) <= FAST_RET_BPS) return false;
    let sum = 0n;
    for (let i = n - SMA_BARS; i < n; i++) sum += this.closes[i]!;
    return close * BigInt(SMA_BARS) > sum;
  }

  /** Behind the fill schedule and the last 15 minutes moved sharply either way. */
  private paceSignal(seq: number, close: bigint): boolean {
    const n = this.closes.length;
    if (n <= RET_FAST_BARS) return false;
    if (this.fillsSeen >= fillsDue(seq)) return false; // already on schedule
    const quarterAgo = this.closes[n - 1 - RET_FAST_BARS]!;
    const swing = moveBps(quarterAgo, close);
    return swing >= PACE_MOVE_BPS || swing <= -PACE_MOVE_BPS;
  }

  /** How far equity sits under its peak, in basis points (zero when at the peak). */
  private drawdownBps(state: BarsState): bigint {
    if (this.peakEquity <= 0n) return 0n;
    const drop = this.peakEquity - state.equity;
    if (drop <= 0n) return 0n;
    return (drop * BPS) / this.peakEquity;
  }

  /** Cash to spend for a seat of `sizeBps` of equity, or null under the minimum. */
  private spendFor(state: BarsState, sizeBps: bigint): bigint | null {
    let spend = (state.equity * sizeBps) / BPS;
    if (spend > state.cash) spend = state.cash;
    return spend >= MIN_BUY_UNITS ? spend : null;
  }

  /** A sell of `qty`, tagged so its fill can be recognised when it lands. */
  private sellOrder(qty: bigint, seq: number, tag: string): OrderInput {
    return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIP_SELL_BPS, client_id: `${tag}${seq}` };
  }
}

const rider = new PulseRider();
await runBars({
  onBatch: (state, batch) => rider.decide(state, batch),
});
