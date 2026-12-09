// Pump.fun 6H Paper Sprint bot — deterministic early-lift sniper.
//
// Idea: pump.fun bonding curves are short-lived and violent, and most of a
// coin's move happens in its first minutes. The bot buys coins that are
// still young (a handful of trades) whose price is already lifting off its
// launch level — someone is buying it — but not so far gone that the early
// move is over, then gets out fast: a take-profit, a stop-loss, a trailing
// stop and a hard time exit. Stakes are small and identical (0.05 SOL) so
// one bad coin cannot hurt the book, and capital recycles quickly across
// many coins, which is what clears the 20-coin guardrail. Every decision
// comes from the replay state alone (slot numbers and reserve ratios);
// there is no clock, no randomness and no network, so two runs produce
// byte-identical action logs.
//
// Price of a mint is virtual_quote_reserves / virtual_token_reserves, the
// bonding-curve quote price. All thresholds are on that ratio.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- tuning

/** SOL staked per buy (0.1 SOL). */
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 10n;
/** Smallest buy worth sending: the size cap must allow at least this. */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 50n; // 0.02 SOL
/** Max slippage tolerated on a fill. Wide, because a 2-slot latency on a
 *  fast curve moves the price; the edge is in selection, not in the fill. */
const MAX_SLIPPAGE_BPS = 10_000;

/** Sniper entry: the coin must still be young (few trades) and its price
 *  already lifting off its launch level — someone is buying it — but not
 *  so far gone that the early move is over. */
const ENTRY_MIN_TRADES = 2;
const ENTRY_MAX_TRADES = 8;
const ENTRY_MIN_LIFT = 1.05; // +5% above the first price seen
const ENTRY_MAX_LIFT = 1.3; // no more than +30% above launch
/** ... and the price must still be rising on the last couple of trades. */
const ENTRY_RISING_SPAN = 2;
const ENTRY_RISING_MIN = 1.005; // +0.5% over the span
/** ... and most of the last few trades must be buys, not sells. */
const ENTRY_FLOW_SPAN = 6;
const ENTRY_FLOW_MIN_BUYS = 5;

/** Exits, as ratios of current price to the position's entry price. */
const TAKE_PROFIT = 1.35; // +35%
const STOP_LOSS = 0.92; // -8%
/** Trailing stop: sell once the price falls this far below the best ratio
 *  seen since the entry. */
const TRAILING_DROP = 0.08; // -8% from peak
/** Hard time exit, in slots (~0.4 s each, so ~10 minutes). */
const MAX_HOLD_SLOTS = 1500;
/** Do not re-enter a coin this soon after exiting it. */
const REENTRY_COOLDOWN_SLOTS = 600;

/** Trades a mint needs before its history is trusted. */
const MIN_TRADES = 3;
/** Prices kept per mint (a rolling window). */
const HISTORY_LEN = 48;

// ---------------------------------------------------------------- per-mint state

interface MintTrack {
  /** Recent prices, oldest first, capped at HISTORY_LEN. */
  prices: number[];
  /** 1 when the matching price came from a buy, 0 for a sell. */
  buys: number[];
  /** First price ever seen on this mint. */
  firstPrice: number;
  /** Slot of the last exit from this mint (for the re-entry cooldown). */
  lastExitSlot: number;
}

interface OpenTrack {
  /** Entry price (cost per token, fees included) as a float ratio. */
  entryPrice: number;
  /** Best price/entry ratio seen since the entry. */
  peakRatio: number;
  /** Slot the position was opened (first fill seen). */
  entrySlot: number;
}

const tracks = new Map<string, MintTrack>();
const opens = new Map<string, OpenTrack>();

function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  const q = Number(curve.virtual_quote_reserves);
  const t = Number(curve.virtual_token_reserves);
  if (t <= 0 || q <= 0) return 0;
  return q / t;
}

function trackFor(mint: string): MintTrack {
  let track = tracks.get(mint);
  if (track === undefined) {
    track = { prices: [], buys: [], firstPrice: 0, lastExitSlot: -1_000_000 };
    tracks.set(mint, track);
  }
  return track;
}

function recordPrice(mint: string, price: number, isBuy: boolean): void {
  if (price <= 0) return;
  const track = trackFor(mint);
  if (track.firstPrice === 0) track.firstPrice = price;
  track.prices.push(price);
  track.buys.push(isBuy ? 1 : 0);
  if (track.prices.length > HISTORY_LEN) track.prices.shift();
  if (track.buys.length > HISTORY_LEN) track.buys.shift();
}

// ---------------------------------------------------------------- signals

/** Early-lift entry: young coin, price lifting off launch, not yet extended,
 *  and still rising on the latest trades. */
function earlyLiftSignal(track: MintTrack, trades: number): boolean {
  if (trades < ENTRY_MIN_TRADES || trades > ENTRY_MAX_TRADES) return false;
  if (track.firstPrice <= 0) return false;
  const p = track.prices;
  if (p.length < ENTRY_RISING_SPAN + 1) return false;
  const now = p[p.length - 1];
  const lift = now / track.firstPrice;
  if (lift < ENTRY_MIN_LIFT || lift > ENTRY_MAX_LIFT) return false;
  const back = p[p.length - 1 - ENTRY_RISING_SPAN];
  if (back <= 0 || now / back < ENTRY_RISING_MIN) return false;
  const b = track.buys;
  if (b.length < ENTRY_FLOW_SPAN) return false;
  let buys = 0;
  for (let i = b.length - ENTRY_FLOW_SPAN; i < b.length; i++) buys += b[i];
  if (buys < ENTRY_FLOW_MIN_BUYS) return false;
  return true;
}

// ---------------------------------------------------------------- bot

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];

    // Fold this batch's trades into the price histories first.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined) continue;
      recordPrice(e.mint, priceOf(curve), e.is_buy);
    }

    // --- exits: check every open position against its exit rules.
    let free = state.freeCashLamports();
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve);
      if (price <= 0) continue;
      const tokens = Number(pos.token_amount);
      if (tokens <= 0) continue;
      let open = opens.get(mint);
      const entryPrice = Number(pos.cost_lamports) / tokens;
      if (open === undefined) {
        open = { entryPrice, peakRatio: 1, entrySlot: state.slot };
        opens.set(mint, open);
      }
      const ratio = price / open.entryPrice;
      if (ratio > open.peakRatio) open.peakRatio = ratio;
      const held = state.slot - open.entrySlot;
      const takeProfit = ratio >= TAKE_PROFIT;
      const stopLoss = ratio <= STOP_LOSS;
      const trailing = ratio <= open.peakRatio * (1 - TRAILING_DROP) && open.peakRatio > 1.05;
      const timedOut = held >= MAX_HOLD_SLOTS;
      if (takeProfit || stopLoss || trailing || timedOut) {
        if (orders.length >= caps.max_orders_per_batch) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        const track = trackFor(mint);
        track.lastExitSlot = state.slot;
        opens.delete(mint);
      }
    }

    // --- entries: scan this batch's traded mints for a signal.
    let slots = caps.max_open_positions - state.committedPositionCount();
    const pendingBuyMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint);
    }
    const seenThisBatch = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      if (seenThisBatch.has(e.mint)) continue;
      seenThisBatch.add(e.mint);
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (state.positions.has(e.mint)) continue;
      if (pendingBuyMints.has(e.mint)) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.trades < MIN_TRADES) continue;
      const track = tracks.get(e.mint);
      if (track === undefined) continue;
      if (state.slot - track.lastExitSlot < REENTRY_COOLDOWN_SLOTS) continue;
      if (!earlyLiftSignal(track, curve.trades)) continue;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (free < amount + tx) continue;
      orders.push({
        side: 'buy',
        mint: e.mint,
        quote_lamports: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },

  onDone(state: BotState): void {
    // Nothing to persist: the harness flattens positions itself. Keep the
    // run fully deterministic by writing nothing here.
    void state;
  },
});
