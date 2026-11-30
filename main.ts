// Momentum scalper for the pump.fun replay: 6-hour Solana memecoin paper-trading bot.
//
// Strategy (momentum + mean-reversion hybrid on bonding-curve TradeEvents):
// - Enter a young coin only after a sharp early pump: price up >= 8% over its last
//   5 trades, at least 6 trades seen, real SOL reserves >= 8 SOL (so the order fits
//   the 1%-of-real-reserve size cap with room to spare).
// - One small, fixed-size buy per coin (0.08 SOL, capped at 0.8% of real reserves,
//   floored at 0.012 SOL so every round trip clears the 0.01 SOL guardrail), at most
//   5 open positions, one round trip per mint.
// - Exit fast: take profit at +12%, stop loss at -5%, trailing exit at -6% from the
//   peak since entry, and a hard time exit after 1200 slots (~8 minutes). Losers are
//   cut before they can bleed; winners are banked while the pump is still alive.
//   A sell stays tracked until its fill answers, so a rejected sell is retried
//   next batch instead of stranding the position and clogging a slot.
// - Everything is exited well before the window ends because no position is ever
//   held longer than the time exit.
//
// Determinism: every decision comes from the hello seed's data (the batch stream)
// only. No clock, no environment, no Math.random; the same input replays to the
// same action log byte for byte.
//
// Wire protocol: agent-fun/replay/v2. The bot speaks it through the kit SDK shim
// in vendor/makefun-bot.ts (hello, batch, done; one reply per batch, echoing seq).
// Prices are virtual_quote_reserves / virtual_token_reserves (SOL per token).

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// --- tuned constants (basis points unless noted) ---------------------------
const ENTRY_LOOKBACK_TRADES = 5; // momentum measured over this many trades
const ENTRY_MIN_PCT_BPS = 800; // buy when price is up >= 8% over the lookback
const ENTRY_MIN_TRADES = 6; // trades a coin must have before it is eligible
const ENTRY_MIN_REAL_SOL_LAMPORTS = 8_000_000_000n; // >= 8 SOL of real reserves
const BUY_SIZE_LAMPORTS = 80_000_000n; // 0.08 SOL per position
const BUY_MIN_LAMPORTS = 12_000_000n; // 0.012 SOL floor (guardrail is 0.01 SOL)
const BUY_MAX_BPS_OF_REAL = 80; // never more than 0.8% of real reserves
const TAKE_PROFIT_BPS = 1200; // sell at +12% from entry
const STOP_LOSS_BPS = 500; // sell at -5% from entry
const TRAILING_BPS = 600; // sell at -6% from the peak since entry
const MAX_HOLD_SLOTS = 1200; // hard time exit (~8 minutes at 0.4 s/slot)
const MAX_SLIPPAGE_BPS = 500; // 5% slippage allowance on buys (2-slot latency)
const SELL_SLIPPAGE_BPS = 1000; // 10% on sells: a rejected stop-loss rides the dump, so let it fill
const PRICE_HISTORY = 16; // trades of price history kept per mint

interface Coin {
  prices: number[]; // last trade prices, SOL per token, oldest first
  trades: number;
  realSol: bigint; // latest real_quote_reserves, lamports
  complete: boolean;
  entered: boolean; // a buy was already placed on this mint this run
}

interface Held {
  entryPrice: number; // SOL per token actually paid (fill quote / tokens)
  peakPrice: number; // best price seen since entry
  entrySlot: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const selling = new Set<string>(); // mints with a sell order in flight (awaiting its fill)

// Diagnostics only (stderr, never part of the action log).
const dbg = {
  batches: 0,
  tradeEvents: 0,
  mintsSeen: 0,
  entryChecks: 0,
  failComplete: 0,
  failEntered: 0,
  failTrades: 0,
  failHistory: 0,
  failRealSol: 0,
  failMomentum: 0,
  failSize: 0,
  failCap: 0,
  failCash: 0,
  failPositions: 0,
  buys: 0,
  sells: 0,
};

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { prices: [], trades: 0, realSol: 0n, complete: false, entered: false };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function shouldExit(h: Held, price: number, slot: number): boolean {
  if (price >= (h.entryPrice * (10_000 + TAKE_PROFIT_BPS)) / 10_000) return true;
  if (price <= (h.entryPrice * (10_000 - STOP_LOSS_BPS)) / 10_000) return true;
  if (price <= (h.peakPrice * (10_000 - TRAILING_BPS)) / 10_000) return true;
  if (slot - h.entrySlot >= MAX_HOLD_SLOTS) return true;
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    dbg.batches += 1;

    // 1. Folds fills in: record entry prices on buy fills, drop closed positions.
    // A sell is only forgotten when its fill arrives: a rejected/failed sell stays
    // held so the next batch retries it (deleting on send once left positions stuck
    // open forever, clogging all 5 slots).
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        if (fill.status === 'filled') {
          const tokens = Number(fill.token_amount);
          const paid = Number(fill.quote_lamports);
          if (tokens > 0 && paid > 0) {
            const entryPrice = paid / tokens;
            held.set(fill.mint, { entryPrice, peakPrice: entryPrice, entrySlot: batch.slot });
          }
        }
      } else {
        selling.delete(fill.mint);
        if (fill.status === 'filled') held.delete(fill.mint);
      }
    }

    // 1b. Reconcile: any position the account reports without a held entry gets one
    // from its own cost basis (self-heals a missed buy fill; entry clock restarts).
    for (const [mint, pos] of state.positions) {
      if (pos.token_amount === 0n) continue;
      if (!held.has(mint)) {
        const tokens = Number(pos.token_amount);
        const cost = Number(pos.cost_lamports);
        if (tokens > 0 && cost > 0) {
          const entryPrice = cost / tokens;
          const price = priceOf(state, mint);
          held.set(mint, {
            entryPrice,
            peakPrice: price !== null && price > entryPrice ? price : entryPrice,
            entrySlot: batch.slot,
          });
        }
      }
    }

    // 2. Fold this batch's events into per-coin history.
    const touched = new Set<string>();
    for (const e of batch.events) {
      const c = coinFor(e.mint);
      if (e.event === 'CreateEvent') {
        c.realSol = 0n;
      } else if (e.event === 'TradeEvent') {
        dbg.tradeEvents += 1;
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        c.prices.push(price);
        if (c.prices.length > PRICE_HISTORY) c.prices.shift();
        c.trades += 1;
        c.realSol = BigInt(e.real_quote_reserves);
        touched.add(e.mint);
      } else {
        c.complete = true;
        held.delete(e.mint);
        selling.delete(e.mint);
      }
    }

    // 3. Exits: every held position, priced off the latest curve reserves.
    // A sell stays in flight until its fill answers; only then is the position
    // forgotten, so a rejected sell is retried next batch instead of stranded.
    for (const [mint, h] of held) {
      const price = priceOf(state, mint);
      if (price === null) continue;
      if (price > h.peakPrice) h.peakPrice = price;
      const pos = state.positions.get(mint);
      if (pos === undefined || pos.token_amount === 0n) {
        held.delete(mint);
        selling.delete(mint);
        continue;
      }
      if (selling.has(mint)) continue;
      // A completed coin is closed by the harness itself; never order into it.
      if (coins.get(mint)?.complete) continue;
      if (shouldExit(h, price, batch.slot)) {
        dbg.sells += 1;
        selling.add(mint);
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // 4. Entries: momentum on coins that traded in this batch.
    const maxPositions = state.hello.caps.max_open_positions;
    for (const mint of touched) {
      dbg.entryChecks += 1;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.committedPositionCount() >= maxPositions) {
        dbg.failPositions += 1;
        break;
      }
      const c = coins.get(mint);
      if (c === undefined || c.complete || c.entered) {
        dbg.failComplete += 1;
        continue;
      }
      if (c.trades < ENTRY_MIN_TRADES) {
        dbg.failTrades += 1;
        continue;
      }
      if (c.prices.length <= ENTRY_LOOKBACK_TRADES) {
        dbg.failHistory += 1;
        continue;
      }
      if (c.realSol < ENTRY_MIN_REAL_SOL_LAMPORTS) {
        dbg.failRealSol += 1;
        continue;
      }
      const now = c.prices[c.prices.length - 1];
      const ref = c.prices[c.prices.length - 1 - ENTRY_LOOKBACK_TRADES];
      if (ref <= 0 || now <= 0) continue;
      // Buy only on a sharp early pump: up >= 8% over the last 5 trades.
      if (now < (ref * (10_000 + ENTRY_MIN_PCT_BPS)) / 10_000) {
        dbg.failMomentum += 1;
        continue;
      }
      // Size: 0.08 SOL, capped at 0.8% of real reserves, floored at 0.012 SOL.
      const capByReserve = (c.realSol * BigInt(BUY_MAX_BPS_OF_REAL)) / 10_000n;
      let size = BUY_SIZE_LAMPORTS < capByReserve ? BUY_SIZE_LAMPORTS : capByReserve;
      if (size < BUY_MIN_LAMPORTS) {
        dbg.failSize += 1;
        continue;
      }
      if (size > state.maxBuyLamports(mint)) size = state.maxBuyLamports(mint);
      if (size < BUY_MIN_LAMPORTS) {
        dbg.failCap += 1;
        continue;
      }
      const need = size + state.txFeeLamports();
      if (state.freeCashLamports() < need) {
        dbg.failCash += 1;
        continue;
      }
      c.entered = true;
      dbg.buys += 1;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: size,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }

    if (dbg.batches % 20000 === 0) {
      console.error(`DBG batches=${dbg.batches} trades=${dbg.tradeEvents} mints=${coins.size} checks=${dbg.entryChecks} failPos=${dbg.failPositions} failEntered=${dbg.failEntered} failTrades=${dbg.failTrades} failRealSol=${dbg.failRealSol} failMom=${dbg.failMomentum} buys=${dbg.buys} sells=${dbg.sells}`);
    }
    return orders;
  },
  onDone(): void {
    console.error(
      `DBG DONE batches=${dbg.batches} trades=${dbg.tradeEvents} mints=${coins.size} checks=${dbg.entryChecks} failComplete/entered=${dbg.failComplete} failTrades=${dbg.failTrades} failHistory=${dbg.failHistory} failRealSol=${dbg.failRealSol} failMomentum=${dbg.failMomentum} failSize=${dbg.failSize} failCap=${dbg.failCap} failCash=${dbg.failCash} failPositions=${dbg.failPositions} buys=${dbg.buys} sells=${dbg.sells}`,
    );
  },
});
