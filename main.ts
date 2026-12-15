// Second-Wave Sprinter (pumpfun-replay/v2, paper money only).
//
// Launch bursts are a trap for a bot with 2-slot order latency: the move
// ends before the fill, and curve fees (~1.25% a side) take the rest.
// So this bot trades the second wave instead — a coin old enough to have
// survived launch (100-2000 slots, >=6 SOL real reserve) where the last
// 60 slots brought >=14 distinct buyers and >1 SOL net inflow while the
// price drifted <5%. Accumulation without a run-up is the entry.
//
// Risk rules are fixed in advance: stake at most 0.10 SOL (and at most
// the harness reserve cap), at least 0.011 SOL so round trips clear the
// 0.01 SOL guardrail, one entry per coin, no pyramiding, no leverage.
// Exits: -6% stop, trailing stop armed at +6% with 4% giveback, and a
// 160-slot time stop. A pace guard relaxes entries in two smaller-stake
// tiers if fills fall behind the 20-round-trip pace for a 6h final.
// A buy:sell ratio filter was tested and dropped: it waited for sell
// pressure to vanish, which meant buying local tops.
//
// Deterministic: decisions depend only on batches already seen.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;

// Entry window and second-wave thresholds.
const MIN_AGE_SLOTS = 100;
const MAX_AGE_SLOTS = 2000;
const MIN_RESERVE_SOL = 6;
const TAPE_WINDOW_SLOTS = 60;
const MIN_DISTINCT_BUYERS = 14;
const MIN_NET_INFLOW_SOL = 1;
const MAX_PRICE_DRIFT = 0.05;
const MAX_STAKE_SOL = 0.1;
const MIN_STAKE_SOL = 0.011;

// Exit thresholds.
const STOP_LOSS_RETURN = -0.06;
const TRAIL_ARM_RETURN = 0.06;
const TRAIL_GIVEBACK = 0.04;
const TIME_STOP_SLOTS = 160;

type TapePrint = { slot: number; bought: boolean; sol: number; wallet: string };
type PriceMark = { slot: number; price: number };

interface CoinTape {
  bornSlot: number;
  firstPrice: number;
  latestPrice: number;
  prints: TapePrint[];
  marks: PriceMark[];
}

interface OpenTrade {
  fillPrice: number;
  fillSlot: number;
  highestPrice: number;
  sellSent: boolean;
}

const coins = new Map<string, CoinTape>();
const openTrades = new Map<string, OpenTrade>();
const tradedCoins = new Set<string>();
const buysInFlight = new Set<string>();
let windowStartSlot: number | null = null;
let buyFillCount = 0;

const curvePrice = (quoteReserve: bigint, tokenReserve: bigint): number =>
  tokenReserve === 0n ? 0 : Number(quoteReserve) / Number(tokenReserve);

function newCoinTape(slot: number, price: number): CoinTape {
  return { bornSlot: slot, firstPrice: price, latestPrice: price, prints: [], marks: [] };
}

function pruneTape(coin: CoinTape, nowSlot: number): void {
  const cutoff = nowSlot - TAPE_WINDOW_SLOTS;
  while (coin.prints.length > 0 && coin.prints[0].slot <= cutoff) coin.prints.shift();
  while (coin.marks.length > 0 && coin.marks[0].slot <= cutoff) coin.marks.shift();
}

await runBot({
  onBatch(state, batch) {
    const nowSlot = batch.slot;
    if (windowStartSlot === null) windowStartSlot = nowSlot;
    const reply: OrderInput[] = [];

    // Apply fills first: a filled buy opens a trade, a filled sell
    // closes one, a rejected sell re-arms its exit for the next batch.
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        buysInFlight.delete(fill.mint);
        if (fill.status !== 'filled') continue;
        buyFillCount += 1;
        const tokenCount = Number(fill.token_amount);
        const solSpent = Number(fill.quote_lamports);
        const coin = coins.get(fill.mint);
        openTrades.set(fill.mint, {
          // Strip the curve fee so returns are price-to-price.
          fillPrice: tokenCount > 0 ? (solSpent / tokenCount) * 0.9875 : (coin?.latestPrice ?? 0),
          fillSlot: fill.slot,
          highestPrice: coin?.latestPrice ?? 0,
          sellSent: false,
        });
      } else if (fill.status === 'filled') {
        openTrades.delete(fill.mint);
      } else {
        const trade = openTrades.get(fill.mint);
        if (trade) trade.sellSent = false;
      }
    }

    // Record this batch's creates and trades on each coin's tape.
    const activeCoins = new Set<string>();
    for (const event of batch.events) {
      if (event.event !== 'CreateEvent' && event.event !== 'TradeEvent') continue;
      const price = curvePrice(
        BigInt(event.virtual_quote_reserves),
        BigInt(event.virtual_token_reserves),
      );
      if (event.event === 'CreateEvent') {
        coins.set(event.mint, newCoinTape(event.slot, price));
        continue;
      }
      let coin = coins.get(event.mint);
      if (!coin) {
        coin = newCoinTape(event.slot, price);
        coins.set(event.mint, coin);
      }
      coin.latestPrice = price;
      coin.prints.push({
        slot: event.slot,
        bought: event.is_buy,
        sol: Number(event.quote_amount) / LAMPORTS_PER_SOL,
        wallet: event.user,
      });
      coin.marks.push({ slot: event.slot, price });
      pruneTape(coin, nowSlot);
      activeCoins.add(event.mint);
    }

    // Exits before entries, so a freed slot can be reused immediately.
    for (const [mint, trade] of openTrades) {
      const holding = state.positions.get(mint);
      const coin = coins.get(mint);
      if (!holding || holding.token_amount === 0n || !coin || trade.sellSent) continue;
      if (state.curves.get(mint)?.complete) continue;
      if (coin.latestPrice > trade.highestPrice) trade.highestPrice = coin.latestPrice;
      if (trade.fillPrice <= 0) continue;
      const currentReturn = coin.latestPrice / trade.fillPrice - 1;
      const peakReturn = trade.highestPrice / trade.fillPrice - 1;
      const drawdownFromPeak =
        trade.highestPrice > 0 ? coin.latestPrice / trade.highestPrice - 1 : 0;
      const slotsHeld = nowSlot - trade.fillSlot;
      const shouldExit =
        currentReturn <= STOP_LOSS_RETURN ||
        (peakReturn >= TRAIL_ARM_RETURN && drawdownFromPeak <= -TRAIL_GIVEBACK) ||
        slotsHeld >= TIME_STOP_SLOTS;
      if (!shouldExit) continue;
      reply.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 10000,
      });
      trade.sellSent = true;
    }

    // Pace guard tiers: only relax when behind the guardrail pace.
    const slotsElapsed = nowSlot - windowStartSlot;
    const buysAccounted = buyFillCount + buysInFlight.size;
    const paceTierOne = slotsElapsed > 25_000 && buysAccounted < slotsElapsed / 4500;
    const paceTierTwo = slotsElapsed > 60_000 && buysAccounted < slotsElapsed / 5500;
    let freePositionSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    let spendableLamports = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    for (const mint of activeCoins) {
      if (reply.length >= state.hello.caps.max_orders_per_batch) break;
      if (freePositionSlots <= 0) break;
      if (tradedCoins.has(mint) || buysInFlight.has(mint) || openTrades.has(mint)) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      const ageSlots = nowSlot - coin.bornSlot;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;

      let boughtSol = 0;
      let soldSol = 0;
      const buyerWallets = new Set<string>();
      for (const print of coin.prints) {
        if (print.bought) {
          boughtSol += print.sol;
          buyerWallets.add(print.wallet);
        } else {
          soldSol += print.sol;
        }
      }
      const netInflowSol = boughtSol - soldSol;
      const windowStartPrice = coin.marks.length > 0 ? coin.marks[0].price : coin.latestPrice;
      const priceDrift = windowStartPrice > 0 ? coin.latestPrice / windowStartPrice - 1 : 0;

      const secondWave =
        ageSlots >= MIN_AGE_SLOTS &&
        ageSlots <= MAX_AGE_SLOTS &&
        reserveSol >= MIN_RESERVE_SOL &&
        buyerWallets.size >= MIN_DISTINCT_BUYERS &&
        netInflowSol > MIN_NET_INFLOW_SOL &&
        Math.abs(priceDrift) < MAX_PRICE_DRIFT;
      const relaxedWave =
        paceTierOne &&
        ageSlots >= 60 &&
        ageSlots <= 3000 &&
        reserveSol >= 3 &&
        buyerWallets.size >= 10 &&
        netInflowSol > 0.5 &&
        Math.abs(priceDrift) < 0.08;
      const lastResort =
        paceTierTwo &&
        ageSlots >= 30 &&
        ageSlots <= 3000 &&
        reserveSol >= 2 &&
        buyerWallets.size >= 6 &&
        netInflowSol > 0.5 &&
        coin.firstPrice > 0 &&
        coin.latestPrice / coin.firstPrice < 4;

      const stakeCapSol = secondWave ? MAX_STAKE_SOL : relaxedWave ? 0.05 : lastResort ? 0.03 : 0;
      if (stakeCapSol === 0) continue;

      const harnessCap = state.maxBuyLamports(mint);
      let stakeLamports = BigInt(Math.round(stakeCapSol * LAMPORTS_PER_SOL));
      if (stakeLamports > harnessCap) stakeLamports = harnessCap;
      if (stakeLamports < BigInt(Math.round(MIN_STAKE_SOL * LAMPORTS_PER_SOL))) continue;
      if (spendableLamports < stakeLamports + txFee) continue;
      reply.push({
        side: 'buy',
        mint,
        quote_lamports: stakeLamports,
        max_slippage_bps: 10000,
      });
      tradedCoins.add(mint);
      buysInFlight.add(mint);
      spendableLamports -= stakeLamports + txFee;
      freePositionSlots -= 1;
    }

    return reply;
  },
});
