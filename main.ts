// Second-Wave Sprinter — deterministic paper trading for pumpfun-replay/v2.
//
// The first burst of a pump.fun coin is mostly noise: by the time a 2-slot
// latency order lands, the move that attracted it is over and the ~1.25%
// curve fee each way eats what is left. This bot waits for the second wave:
// a coin that survived launch (100-2000 slots old, at least 6 SOL of real
// reserve) where, over the last 60 slots, at least 14 distinct buyers
// brought in over 1 SOL net and yet the price drifted less than 5%.
// Broad buying that has not yet moved the price is the signal; a price
// that already ran is not. (A buy:sell ratio filter was tested and
// removed: it delayed entries until sell pressure vanished, i.e. to
// local tops, and turned the dev grade sharply negative.)
//
// Exits are mechanical: -6% stop, a trailing stop armed at +6% giving
// back at most 4% from the peak, and a 160-slot time stop. Stake
// is capped at 0.10 SOL and by the harness reserve cap, minimum 0.011 SOL
// so a filled round trip clears the 0.01 SOL guardrail; one entry per
// coin, never pyramiding, no leverage (the harness has none). A pace guard
// relaxes the entry filter in two smaller-stake tiers if filled buys fall
// behind the pace needed for 20 round trips in a 6-hour final window.
//
// Pure function of the batches seen: no clock, randomness, env or network.
// Paper money only — this trades a replay, never real funds.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Second-wave entry filter.
const AGE_MIN = 100;
const AGE_MAX = 2000;
const RESERVE_MIN_SOL = 6;
const WINDOW = 60;
const DISTINCT_BUYERS_MIN = 14;
const NET_INFLOW_MIN_SOL = 1;
const BUY_SELL_RATIO_MIN = 0; // tested 2:1 — it delayed entries to local tops
const PRICE_DRIFT_MAX = 0.05;
const STAKE_CAP_SOL = 0.1;
const STAKE_MIN_SOL = 0.011;

// Exits.
const STOP_LOSS = -0.06;
const TRAIL_ARM = 0.06;
const TRAIL_GIVEBACK = 0.04;
const MAX_HOLD_SLOTS = 160;

interface FlowTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface MintState {
  createdSlot: number;
  initialPrice: number;
  lastPrice: number;
  flow: FlowTrade[];
  samples: { slot: number; price: number }[];
}

interface PositionState {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  exitPending: boolean;
}

const mints = new Map<string, MintState>();
const positions = new Map<string, PositionState>();
const entered = new Set<string>();
const pendingBuys = new Set<string>();
let firstSlot: number | null = null;
let filledBuys = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function freshMint(slot: number, price: number): MintState {
  return { createdSlot: slot, initialPrice: price, lastPrice: price, flow: [], samples: [] };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];

    // Fills: open position state on a filled buy, clear it on a filled
    // sell, and re-arm the exit if a sell was rejected.
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        pendingBuys.delete(fill.mint);
        if (fill.status === 'filled') {
          filledBuys += 1;
          const tokens = Number(fill.token_amount);
          const spent = Number(fill.quote_lamports);
          const mint = mints.get(fill.mint);
          positions.set(fill.mint, {
            // spent includes the curve fee; strip it so returns are
            // measured price-to-price like the exit thresholds.
            entryPrice: tokens > 0 ? (spent / tokens) * 0.9875 : (mint?.lastPrice ?? 0),
            entrySlot: fill.slot,
            peakPrice: mint?.lastPrice ?? 0,
            exitPending: false,
          });
        }
      } else if (fill.status === 'filled') {
        positions.delete(fill.mint);
      } else {
        const pos = positions.get(fill.mint);
        if (pos) pos.exitPending = false;
      }
    }

    // Fold events into per-mint flow/price history (last WINDOW slots).
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'CreateEvent' && e.event !== 'TradeEvent') continue;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (e.event === 'CreateEvent') {
        mints.set(e.mint, freshMint(e.slot, p));
      } else if (e.event === 'TradeEvent') {
        let mint = mints.get(e.mint);
        if (!mint) {
          mint = freshMint(e.slot, p);
          mints.set(e.mint, mint);
        }
        mint.lastPrice = p;
        mint.flow.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: Number(e.quote_amount) / LAMPORTS,
          user: e.user,
        });
        while (mint.flow.length > 0 && mint.flow[0].slot <= slot - WINDOW) mint.flow.shift();
        mint.samples.push({ slot: e.slot, price: p });
        while (mint.samples.length > 0 && mint.samples[0].slot <= slot - WINDOW) {
          mint.samples.shift();
        }
        touched.add(e.mint);
      }
    }

    // Exits first, freeing position slots for entries in the same reply.
    for (const [mintId, pos] of positions) {
      const holding = state.positions.get(mintId);
      const mint = mints.get(mintId);
      if (!holding || holding.token_amount === 0n || !mint || pos.exitPending) continue;
      if (state.curves.get(mintId)?.complete) continue;
      const price = mint.lastPrice;
      if (price > pos.peakPrice) pos.peakPrice = price;
      if (pos.entryPrice <= 0) continue;
      const ret = price / pos.entryPrice - 1;
      const peakRet = pos.peakPrice / pos.entryPrice - 1;
      const giveback = pos.peakPrice > 0 ? price / pos.peakPrice - 1 : 0;
      const held = slot - pos.entrySlot;
      if (
        ret <= STOP_LOSS ||
        (peakRet >= TRAIL_ARM && giveback <= -TRAIL_GIVEBACK) ||
        held >= MAX_HOLD_SLOTS
      ) {
        orders.push({
          side: 'sell',
          mint: mintId,
          token_amount: holding.token_amount,
          max_slippage_bps: 10000,
        });
        pos.exitPending = true;
      }
    }

    // Pace guard: behind the 20-round-trip pace, relax in two tiers.
    const elapsed = slot - firstSlot;
    const buysDone = filledBuys + pendingBuys.size;
    const behindTier1 = elapsed > 25_000 && buysDone < elapsed / 4500;
    const behindTier2 = elapsed > 60_000 && buysDone < elapsed / 5500;
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    for (const mintId of touched) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (openSlots <= 0) break;
      if (entered.has(mintId) || pendingBuys.has(mintId) || positions.has(mintId)) continue;
      const mint = mints.get(mintId);
      const curve = state.curves.get(mintId);
      if (!mint || !curve || curve.complete) continue;
      const age = slot - mint.createdSlot;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;

      let buySol = 0;
      let sellSol = 0;
      const buyers = new Set<string>();
      for (const t of mint.flow) {
        if (t.isBuy) {
          buySol += t.sol;
          buyers.add(t.user);
        } else {
          sellSol += t.sol;
        }
      }
      const netSol = buySol - sellSol;
      const oldestPrice = mint.samples.length > 0 ? mint.samples[0].price : mint.lastPrice;
      const drift = oldestPrice > 0 ? mint.lastPrice / oldestPrice - 1 : 0;

      let stakeCap = 0;
      if (
        age >= AGE_MIN && age <= AGE_MAX &&
        reserveSol >= RESERVE_MIN_SOL &&
        buyers.size >= DISTINCT_BUYERS_MIN &&
        netSol > NET_INFLOW_MIN_SOL &&
        buySol >= BUY_SELL_RATIO_MIN * sellSol &&
        Math.abs(drift) < PRICE_DRIFT_MAX
      ) {
        stakeCap = STAKE_CAP_SOL;
      } else if (
        behindTier1 &&
        age >= 60 && age <= 3000 &&
        reserveSol >= 3 &&
        buyers.size >= 10 &&
        netSol > 0.5 &&
        Math.abs(drift) < 0.08
      ) {
        stakeCap = 0.05;
      } else if (
        behindTier2 &&
        age >= 30 && age <= 3000 &&
        reserveSol >= 2 &&
        buyers.size >= 6 &&
        netSol > 0.5 &&
        mint.initialPrice > 0 &&
        mint.lastPrice / mint.initialPrice < 4
      ) {
        stakeCap = 0.03;
      } else {
        continue;
      }

      const cap = state.maxBuyLamports(mintId);
      let stake = BigInt(Math.round(stakeCap * LAMPORTS));
      if (stake > cap) stake = cap;
      if (stake < BigInt(Math.round(STAKE_MIN_SOL * LAMPORTS))) continue;
      if (free < stake + tx) continue;
      orders.push({ side: 'buy', mint: mintId, quote_lamports: stake, max_slippage_bps: 10000 });
      entered.add(mintId);
      pendingBuys.add(mintId);
      free -= stake + tx;
      openSlots -= 1;
    }

    return orders;
  },
});
