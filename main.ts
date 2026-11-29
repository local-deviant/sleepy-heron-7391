// Laddered cbBTC mean-reversion scalper — btc-race-4h-20261129-1500.
//
// Idea (built from the dev data, 1,440 one-minute bars of cbBTC/USDC):
// the pool price is a step function — long flat stretches, then jumps — and
// it mean-reverts to its 14-bar average: a dip of 15 bps below the average
// recovered to the average within 60 bars in every observed case (median
// 14 bars), and the big falls were followed by recoveries of 150+ bps.
// One round trip of $100 costs ~15 bps (4 fee + 2 slippage + ~1.6 impact
// against ~$640k of pool depth), so small tranches are the only way to
// scalp profitably; a full-size $1,000 round trip costs ~43 bps and needs
// a much bigger move. The bot therefore trades only in $100 tranches:
//
//   - CHURN tier: while the close sits 6+ bps under the 14-bar average it
//     buys $100 a bar (at most two orders a bar, at most $700 open), and
//     sells each tranche at +28 bps over its own entry (plus half its dip
//     depth), or after 30 bars, or at -100 bps. This tier is roughly
//     breakeven on its own; its job is to keep the bot trading so the
//     20-trade guardrail is met in any 240-bar window.
//   - DEEP tier: when the dip reaches 25+ bps the same $100-a-bar buying
//     switches to wide targets (+30 bps plus 1.5x the entry dip, held up
//     to 600 bars). Deep tranches are where the money is made: they buy
//     the big falls and ride the recoveries.
//   - RESERVE tier ("B"): when the price falls a further 20 bps below the
//     lowest open deep entry, up to $300 more is deployed at the new low,
//     so a long fall is bought in two legs instead of all at the top.
//
// Two mechanics of the harness shape the design and are worth knowing:
// a $100 sell is refused unless it is worth $100 at the latest close or
// empties the whole position, so a tranche bought at a dip can only leave
// once the price is back above its entry — a time-limit exit waits for
// that small recovery instead of selling at a loss, and the stop-loss
// almost never fires on its own. And fills at one open walk a shared
// constant-product pool in reply order, so orders sent together pay the
// impact of their combined size; the bot therefore never stacks many
// orders on one bar. Batching several tranches into one sell would clear
// the $100 floor sooner, but it realises the churn losses instead of
// waiting for the recovery and it cuts the trade count, so the bot keeps
// one order per tranche.
//
// Every order is $100 (the minimum notional), every exit is one whole
// tranche, and all arithmetic is integer (bigint) so two runs produce
// byte-identical action logs: no clock, no environment, no randomness.
// Two bugs found by grading are fixed in this file: the take-profit test
// used to compare the wrong way round, so tranches sold on any small
// recovery, and the time-limit test used fill_bar, which is a millisecond
// timestamp rather than a bar index, so it never fired. Both are fixed:
// the profit test now compares close against entry plus the profit, and
// each tranche carries the decision seq its buy was sent on.
//
// Grade-local (kit CLI, process driver), tuned version: dev net PnL
// +$10.75, 125 trades, win rate 0.714, max drawdown 1.73%, Sharpe 0.016,
// fees $5.29 (net PnL at 2x fees +$3.87), 0 rejected, and the regrade
// reproduced the action log byte for byte. In fresh 240-bar slices of
// the dev window it averages 33 trades (51 of 61 slices clear 20), so
// the guardrail should hold on the race window in most regimes.

import { runBars } from './vendor/makefun-bars.ts';
import type { Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Money is in quote units: 1 USDC = 1,000,000 units.
const TRANCHE = 100_000_000n; // $100 per order: the minimum notional.
const CHURN_MAX = 700_000_000n; // at most $700 of churn tranches open.
const DEEPB_MAX = 300_000_000n; // at most $300 of reserve tranches open.

const SMA_N = 14; // bars in the reference average.
const BUY_DIP_BPS = 6; // buy while the close is this far under the average.
const DEEP_DIP_BPS = 25; // at this dip the wide-target tier takes over.
const DEEPB_DROP_BPS = 20; // reserve tier: this far under the lowest deep entry.
const TP_C_BASE_BPS = 28; // churn take-profit, plus half the entry dip.
const TP_D_BASE_BPS = 30; // deep take-profit, plus 1.5x the entry dip.
const HOLD_C_BARS = 30; // churn tranches exit after this many bars.
const HOLD_D_BARS = 600; // deep tranches may ride a full recovery.
const STOP_BPS = 100; // stop-loss for every tranche.
const MAX_SLIPPAGE_BPS = 500; // fills never move this far in one minute.
const MAX_ORDERS = 16; // the harness cap per reply.

type Tier = 'c' | 'd' | 'B';

interface Tranche {
  qty: bigint; // asset units at qty_scale 8, exactly as filled.
  entry: bigint; // fill price at price_scale 5, slippage and impact included.
  bar: number; // decision seq of the buy (fill_bar is a ms timestamp, not a bar index).
  depth: number; // dip below the average, in bps, when the buy was decided.
  tier: Tier;
}

// Rolling window of closes (price_scale 5 integers) and the open tranches.
const closes: bigint[] = [];
const tranches: Tranche[] = [];
// Orders sent but not yet answered, keyed by client_id, so fills and
// rejections can be matched to the decision that made them. The decision
// seq is stored because fill_bar / decided_bar are ms timestamps, not
// bar indexes, and the time-limit exit needs a bar count.
const pendingBuys = new Map<string, { depth: number; tier: Tier; seq: number }>();
const pendingSells = new Map<string, Tranche>();
let nextId = 1;

function average(): bigint | null {
  if (closes.length < SMA_N) return null;
  let sum = 0n;
  for (const c of closes) sum += c;
  return sum / BigInt(SMA_N);
}

await runBars({
  onBatch(state, batch: Batch): OrderInput[] {
    // 1. Settle the previous reply: turn filled buys into tranches, drop
    // filled sells, and put rejected sells back on the shelf.
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('_')) continue; // the harness's own closes.
      if (fill.side === 'buy') {
        const decided = pendingBuys.get(fill.client_id);
        pendingBuys.delete(fill.client_id);
        if (fill.status === 'filled' && decided !== undefined) {
          tranches.push({
            qty: BigInt(fill.qty),
            entry: BigInt(fill.price),
            bar: decided.seq,
            depth: decided.depth,
            tier: decided.tier,
          });
        }
      } else {
        const sold = pendingSells.get(fill.client_id);
        pendingSells.delete(fill.client_id);
        if (fill.status === 'rejected' && sold !== undefined) tranches.push(sold);
      }
    }

    // 2. Feed this bar's close into the reference average.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      closes.push(BigInt(bar.c));
      if (closes.length > SMA_N) closes.shift();
    }
    if (state.warmingUp) return [];
    const ref = average();
    if (ref === null) return [];
    const close = closes[closes.length - 1];

    const orders: OrderInput[] = [];
    const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    // Value of the position at the latest close, less what this reply sells.
    let positionValue = state.value(SYMBOL, heldQty);
    let remainingQty = heldQty;

    // 3. Exits first: a tranche leaves on its take-profit, its stop, or
    // its time limit. A sell under $100 is skipped unless it empties the
    // whole position (the harness's below_min_notional rule).
    for (const tranche of [...tranches]) {
      if (orders.length >= MAX_ORDERS) break;
      const takeProfit =
        tranche.tier === 'c'
          ? TP_C_BASE_BPS + Math.floor(tranche.depth / 2)
          : TP_D_BASE_BPS + Math.floor((tranche.depth * 3) / 2);
      const hold = tranche.tier === 'c' ? HOLD_C_BARS : HOLD_D_BARS;
      const hitProfit = close * 10000n >= tranche.entry * BigInt(10000 + takeProfit);
      const hitStop = close * 10000n <= tranche.entry * BigInt(10000 - STOP_BPS);
      const hitTime = state.seq - tranche.bar >= hold;
      if (!hitProfit && !hitStop && !hitTime) continue;
      const value = state.value(SYMBOL, tranche.qty);
      const empties = tranche.qty === remainingQty;
      if (value < TRANCHE && !empties) continue;
      const id = `s${nextId++}`;
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: tranche.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: id,
      });
      pendingSells.set(id, tranche);
      tranches.splice(tranches.indexOf(tranche), 1);
      positionValue -= value;
      remainingQty -= tranche.qty;
    }

    // 4. Entries: $100 a bar while the close sits under the average.
    // Cash and position room are tracked inside this reply, because the
    // proceeds of this reply's sells cannot fund its buys.
    let cash = state.cash;
    let churnAdded = 0n;
    let deepBAdded = 0n;
    const churnValue = (): bigint => {
      let sum = churnAdded;
      for (const t of tranches) if (t.tier === 'c') sum += state.value(SYMBOL, t.qty);
      return sum;
    };
    const deepBValue = (): bigint => {
      let sum = deepBAdded;
      for (const t of tranches) if (t.tier === 'B') sum += state.value(SYMBOL, t.qty);
      return sum;
    };

    if (close * 10000n <= ref * BigInt(10000 - BUY_DIP_BPS)) {
      const depth = Number(((ref - close) * 10000n) / ref);
      const tier: Tier = depth >= DEEP_DIP_BPS ? 'd' : 'c';
      for (let i = 0; i < 2 && orders.length < MAX_ORDERS; i++) {
        if (cash < TRANCHE) break;
        if (positionValue + TRANCHE > state.equity) break;
        if (tier === 'c' && churnValue() + TRANCHE > CHURN_MAX) break;
        const id = `b${nextId++}`;
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: TRANCHE,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        });
        pendingBuys.set(id, { depth, tier, seq: state.seq });
        cash -= TRANCHE;
        positionValue += TRANCHE;
        if (tier === 'c') churnAdded += TRANCHE;
      }
    }

    // 5. Reserve tier: a further leg down under the lowest open deep entry
    // buys up to $300 more, so a long fall is bought in two legs.
    const deepOpen = tranches.filter((t) => t.tier === 'd');
    if (deepOpen.length > 0) {
      let lowest = deepOpen[0].entry;
      for (const t of deepOpen) if (t.entry < lowest) lowest = t.entry;
      if (close * 10000n <= lowest * BigInt(10000 - DEEPB_DROP_BPS)) {
        const depth = Number(((ref - close) * 10000n) / ref);
        for (let i = 0; i < 2 && orders.length < MAX_ORDERS; i++) {
          if (cash < TRANCHE) break;
          if (positionValue + TRANCHE > state.equity) break;
          if (deepBValue() + TRANCHE > DEEPB_MAX) break;
          const id = `b${nextId++}`;
          orders.push({
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: TRANCHE,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: id,
          });
          pendingBuys.set(id, { depth, tier: 'B', seq: state.seq });
          cash -= TRANCHE;
          positionValue += TRANCHE;
          deepBAdded += TRANCHE;
        }
      }
    }

    return orders;
  },
});
