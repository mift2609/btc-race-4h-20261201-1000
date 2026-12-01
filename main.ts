// SPDX-License-Identifier: MIT
// Pulse Rider: a long-only cbBTC scalping bot for agent-fun/bars-replay/v1.
//
// The bot reads one closed 1-minute bar per batch and answers with orders
// that fill at the next bar's open. A round trip costs roughly 20-30 bps in
// fees, slippage and price impact, so it only trades moves with room to pay
// for themselves:
//
//   - Trend entries: a 60-minute breakout (return over the last hour above
//     1.0%) confirmed by a positive 15-minute return and a close above its
//     90-bar average. Position size is 80% of equity, kept moderate so the
//     order's own price impact stays small.
//   - Exits: a hard stop 2.5% under the entry cost, a trailing stop 2.0%
//     under the best close since entry, a third of the position banked at
//     +1.5% and another third at +3.0%, and a maximum hold of 600 bars so
//     capital recycles.
//   - Pace keeper: the race ranks only bots with at least 20 trades on
//     the 4-hour window, so the bot tracks its own fills against a
//     front-loaded schedule (22 fills due by bar 210, then a slow drip).
//     Behind schedule it takes small, quick trades on any decisive
//     15-minute move; the further behind, the smaller a move qualifies,
//     and a trend position steps aside when the count is at risk (from
//     15 bars held and a deficit of 3 if it is not underwater, or from
//     25 bars held and a deficit of 4 if it is within 1% of cost).
//     Short-horizon drift is about zero, so a pace trade costs roughly
//     its fees — the price of meeting the bar.
//   - Drawdown brake: size halves once equity is 10% under its peak and
//     new entries stop at 18%, far inside the 25% guardrail.
//
// Everything is derived from the bars and the account the harness sends:
// no clock, no network, no files, no randomness, so two runs on the same
// data answer byte for byte the same.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// ---- strategy parameters (fractions are unitless, times are bars) ----
const RET_FAST = 15; // short momentum lookback
const RET_SLOW = 60; // breakout lookback
const SMA_LEN = 90; // trend filter average
const TREND_RET = 0.01; // 60m return needed for a trend entry
const FAST_RET = 0.0008; // 15m return must clear this too
const TREND_SIZE = 0.8; // share of equity a trend entry spends
const HARD_STOP = 0.025; // exit all if value falls this far under cost
const TRAIL_STOP = 0.02; // exit all this far under the peak close
const TP1 = 0.015; // bank a third at this gain over cost
const TP2 = 0.03; // bank another third at this gain over cost
const MAX_HOLD = 600; // bars; recycle capital after this
const COOLDOWN = 14; // bars after a trend exit before the next entry

const PACE_LATE = 48; // after bar 240: one more fill per this many bars
const PACE_SIZE = 0.12; // share of equity a pace trade spends (kept small)
const PACE_MOVE = 0.0010; // pace entry: a 15m move of this size, either way
const PACE_TP = 0.005; // pace trade: exit all at this gain over cost
const PACE_STOP = 0.003; // pace trade: exit all at this loss under cost
const PACE_HOLD = 10; // pace trade: time exit after this many bars
const PACE_COOLDOWN = 2; // bars after a pace exit before the next entry

const DD_HALVE = 0.10; // drawdown where size halves
const DD_STOP = 0.18; // drawdown where entries stop
const SLIP_ENTRY = 150; // max_slippage_bps for buys
const SLIP_EXIT = 300; // max_slippage_bps for sells (an exit must land)
const MIN_BUY = 100_000_000n; // 100 USDC in quote units (hello restates it)

// ---- run state ----
const closes: number[] = []; // every close seen, oldest first, raw price units
let fillsSeen = 0; // filled orders of ours (the flatten never reaches us)
let peakEquity = 0; // highest equity_quote_units seen
let wasHolding = false;
let entrySeq = -1; // batch seq on which the current position was first seen
let peakClose = 0; // best close since the position opened
let banked = 0; // profit banks taken on this position (0, 1 or 2)
let paceTrade = false; // the current position was opened as a pace trade
let lastExitSeq = -10_000; // seq of the batch where the position last emptied
let lastTrendExitSeq = -10_000; // seq where a trend position last emptied
let pendingPace = false; // the last buy we sent was a pace entry
let paceHoldNow = PACE_HOLD; // hold limit chosen for the pending pace entry
let paceHold = PACE_HOLD; // hold limit of the current pace position

function ret(n: number): number {
  // Over the bars available: a window that starts cold (the race sends no
  // warm-up) still gets honest, shorter readings instead of silence.
  const k = closes.length;
  if (k < 2) return 0;
  const m = Math.min(n, k - 1);
  return closes[k - 1] / closes[k - 1 - m] - 1;
}

function sma(n: number): number {
  const k = closes.length;
  if (k === 0) return 0;
  const m = Math.min(n, k);
  let s = 0;
  for (let i = k - m; i < k; i++) s += closes[i];
  return s / m;
}

/**
 * Fills the pace schedule calls for by this bar: front-loaded early, then
 * a slow drip after bar 240, so a long window is not churned at the race's
 * rate. The bot cannot know which window it is in; it just keeps early
 * activity high, which is what a 4-hour race rewards and what a 24-hour
 * gate tolerates.
 */
function paceDue(seq: number): number {
  // Aim at 22 fills by bar 210, two past the bar and 30 bars early, as
  // insurance: a trade decided on the very last bars can still be
  // refused or left unfilled, and a schedule met early cannot be unmet.
  if (seq < 240) return Math.min(22, Math.floor(((seq + 1) * 22) / 210));
  return 22 + Math.floor((seq - 239) / PACE_LATE);
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const orders: OrderInput[] = [];
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(Number(bar.c));
    }
    for (const f of batch.fills) if (f.status === 'filled') fillsSeen++;
    if (state.equity > BigInt(Math.floor(peakEquity))) peakEquity = Number(state.equity);
    const peak = peakEquity > 0 ? peakEquity : Number(state.equity);
    const drawdown = peak > 0 ? 1 - Number(state.equity) / peak : 0;

    const held = state.positions.get(SYMBOL);
    const close = closes.length > 0 ? closes[closes.length - 1] : 0;
    if (state.warmingUp || close === 0) return orders;

    // ---- position bookkeeping on transitions ----
    if (held !== undefined && !wasHolding) {
      wasHolding = true;
      entrySeq = state.seq;
      peakClose = close;
      banked = 0;
      paceTrade = pendingPace;
      paceHold = paceHoldNow;
      paceHoldNow = PACE_HOLD;
    }
    if (held === undefined && wasHolding) {
      wasHolding = false;
      lastExitSeq = state.seq;
      if (!paceTrade) lastTrendExitSeq = state.seq;
      pendingPace = false;
    }
    if (held !== undefined && close > peakClose) peakClose = close;

    // ---- exits ----
    if (held !== undefined) {
      const value = Number(state.value(SYMBOL, held.qty));
      const cost = Number(held.cost);
      const heldBars = state.seq - entrySeq;
      let exitAll = false;
      if (paceTrade) {
        if (value <= cost * (1 - PACE_STOP)) exitAll = true;
        else if (value >= cost * (1 + PACE_TP)) exitAll = true;
        else if (heldBars >= paceHold) exitAll = true;
      } else {
        if (value <= cost * (1 - HARD_STOP)) exitAll = true;
        else if (peakClose > 0 && close <= peakClose * (1 - TRAIL_STOP) && value > cost) exitAll = true;
        else if (heldBars >= MAX_HOLD) exitAll = true;
        // If the fill count is badly behind schedule, a trend position
        // that is not underwater still steps aside: missing the 20-trade
        // bar ranks below every entry that meets it, whatever the
        // profit. On a long window the pace drip keeps the deficit
        // small, so this almost never cuts a dev-window ride short.
        else if (heldBars >= 25 && paceDue(state.seq) - fillsSeen >= 4 && value >= cost * 0.99) exitAll = true;
        else if (heldBars >= 15 && paceDue(state.seq) - fillsSeen >= 3 && value >= cost) exitAll = true;
      }
      if (exitAll) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: SLIP_EXIT });
        return orders;
      }
      // Bank a third at each profit target (trend trades only: a pace
      // trade is too small to split without hitting the minimum notional).
      if (!paceTrade && banked < 2) {
        const target = banked === 0 ? TP1 : TP2;
        if (value >= cost * (1 + target)) {
          const part = banked === 0 ? held.qty / 3n : held.qty / 2n;
          if (part > 0n && state.value(SYMBOL, part) >= MIN_BUY) {
            orders.push({ side: 'sell', symbol: SYMBOL, qty: part, max_slippage_bps: SLIP_EXIT });
            banked++;
            return orders;
          }
        }
      }
      return orders; // holding: nothing else to do this bar
    }

    // ---- entries (flat) ----
    // The long cooldown binds trend re-entries only; pace trades answer
    // to the short one whatever emptied last, so a trend exit never
    // starves the fill schedule.
    if (state.seq - lastExitSeq < PACE_COOLDOWN) return orders;
    if (drawdown >= DD_STOP) return orders;

    const rFast = ret(RET_FAST);
    const rSlow = ret(RET_SLOW);
    const trendAvg = sma(SMA_LEN);
    const aboveTrend = close > trendAvg;
    const deficitNow = paceDue(state.seq) - fillsSeen;

    let size = 0;
    let isPace = false;
    if (closes.length >= 30 && state.seq - lastTrendExitSeq >= COOLDOWN && deficitNow < 5 && rSlow >= TREND_RET && rFast >= FAST_RET && aboveTrend) {
      size = TREND_SIZE;
    } else if (fillsSeen + 1 < paceDue(state.seq) && closes.length >= RET_FAST + 1) {
      // Pace trade: the schedule is behind, so take a small trade on a
      // decisive 15-minute move (not in a freefall). Short-horizon drift
      // after such a move is about zero, so the trade costs roughly its
      // fees and impact — the price of staying over the trade-count bar.
      // The further behind, the smaller a move qualifies and the shorter
      // the trade, so a dead-flat window still fills the schedule.
      const deficit = paceDue(state.seq) - fillsSeen;
      const move = deficit >= 9 ? 0 : deficit >= 7 ? PACE_MOVE * 0.3 : deficit >= 4 ? PACE_MOVE * 0.6 : PACE_MOVE;
      const floor = deficit >= 6 ? -0.03 : -0.008;
      if (Math.abs(rFast) >= move && rSlow > floor) {
        size = PACE_SIZE;
        isPace = true;
        paceHoldNow = deficit >= 9 ? 5 : deficit >= 7 ? 6 : PACE_HOLD;
      }
    }
    if (size === 0) return orders;
    if (drawdown >= DD_HALVE) size /= 2;

    let notional = BigInt(Math.floor(Number(state.equity) * size));
    const room = state.weightRoom(SYMBOL);
    if (notional > room) notional = room;
    if (notional > state.cash) notional = state.cash;
    if (notional < MIN_BUY) return orders;
    pendingPace = isPace;
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: SLIP_ENTRY });
    return orders;
  },
});
