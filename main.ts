// Six-hour paper sprint bot for the pumpfun-replay harness.
//
// What the dev window's trade flow showed: buying a coin after it has
// already run is paying for someone else's exit (negative median, fat
// fees). Two entries did carry a positive mean across hundreds of coins:
// a fresh coin being bought by many distinct wallets in its first minutes,
// and a burst of buy volume arriving on a curve that already holds real
// SOL. Both still lose most of the time and win through a right tail, so
// the bot sizes small (the harness caps a buy at 1% of the curve's real
// reserve anyway), cuts losers at about -11%, banks half of a strong move
// and trails the rest. Every decision is a function of the batches: no
// clock, no randomness, so two executions agree byte for byte.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry lanes ---------------------------------------------------------
// Lane 1, buy burst: real SOL already in the curve and fresh buy volume.
const BURST_MIN_REAL_SOL = 15;
const BURST_WINDOW_SLOTS = 220;
const BURST_MIN_BUY_SOL = 5.0;
const BURST_MIN_BUY_SHARE = 0.78;
// Lane 2, early crowd: a young curve many wallets are piling into.
const EARLY_MIN_REAL_SOL = 3;
const EARLY_MAX_REAL_SOL = 15;
const EARLY_WINDOW_SLOTS = 120;
const EARLY_MIN_BUYERS = 8;
const EARLY_MIN_BUY_SHARE = 0.80;
// Shared guards.
const MAX_REAL_SOL = 80; // near graduation the curve upside is mostly spent
const MAX_SINGLE_BUYER_SHARE = 0.50; // one wallet dominating smells staged
const MAX_MOMENTUM = 0.60; // already vertical: late money funds the exit
const MAX_OFF_ATH = 0.35; // do not catch a coin that already rolled over
const MAX_SIZE_SOL = 0.15;
const MIN_SIZE_SOL = 0.025;
const ENTRY_SLIPPAGE_BPS = 900;
const MAX_ENTRIES_PER_BATCH = 3;

// ---- exits ---------------------------------------------------------------
const HARD_STOP = -0.08;
const TRAIL_ARM = 0.25;
const TRAIL_GIVEBACK = 0.18;
const TAKE_PROFIT = 0.35; // bank half here, trail the remainder
const TIME_STOP_SLOTS = 900;
const TIME_STOP_MIN_GAIN = 0.05;
const DECAY_SELL_SHARE = 0.75;
const EXIT_SLIPPAGE_BPS = 1500;
const REENTRY_COOLDOWN_SLOTS = 600;
const ENTRY_PACE_SLOTS = 3000; // at most one fresh entry per this many slots, plus a small opening allowance
const ENTRY_OPENING_ALLOWANCE = 4;
let entriesMade = 0;
const everEntered = new Set<string>();

// The guardrail wants a round trip of at least 0.01 SOL on 20 coins. If
// finished round trips lag the elapsed slots, the burst lane's volume bar
// drops in steps so a quiet window still qualifies the entry.
const PACE_SLOTS_PER_TRIP = 2200;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinWatch {
  ticks: Tick[];
  ath: number;
}

interface PositionMemory {
  peakRatio: number;
  bankedHalf: boolean;
  enteredSlot: number;
}

const watch = new Map<string, CoinWatch>();
const memory = new Map<string, PositionMemory>();
const cooldownUntil = new Map<string, number>();
const finishedTrips = new Set<string>();
let firstSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function ingest(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
    let coin = watch.get(event.mint);
    if (coin === undefined) {
      coin = { ticks: [], ath: price };
      watch.set(event.mint, coin);
    }
    coin.ticks.push({
      slot: event.slot,
      buy: event.is_buy,
      sol: Number(BigInt(event.quote_amount)) / SOL,
      user: event.user,
      price,
    });
    if (coin.ticks.length > 300) coin.ticks.splice(0, coin.ticks.length - 300);
    if (price > coin.ath) coin.ath = price;
  }
}

interface Flow {
  trades: number;
  buyVol: number;
  buyShare: number;
  sellShare: number;
  distinctBuyers: number;
  topBuyerShare: number;
  momentum: number;
}

function flowOver(coin: CoinWatch, nowSlot: number, windowSlots: number): Flow | null {
  const from = nowSlot - windowSlots;
  let buyVol = 0;
  let sellVol = 0;
  let trades = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  const perBuyer = new Map<string, number>();
  for (const t of coin.ticks) {
    if (t.slot < from) continue;
    trades += 1;
    if (firstPrice === 0) firstPrice = t.price;
    lastPrice = t.price;
    if (t.buy) {
      buyVol += t.sol;
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellVol += t.sol;
    }
  }
  const total = buyVol + sellVol;
  if (trades < 3 || total <= 0) return null;
  let top = 0;
  for (const v of perBuyer.values()) if (v > top) top = v;
  return {
    trades,
    buyVol,
    buyShare: buyVol / total,
    sellShare: sellVol / total,
    distinctBuyers: perBuyer.size,
    topBuyerShare: buyVol > 0 ? top / buyVol : 1,
    momentum: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
  };
}

function pendingMints(state: BotState): Set<string> {
  const mints = new Set<string>();
  for (const p of state.pending.values()) mints.add(p.order.mint);
  return mints;
}

function exitOrders(state: BotState, batch: Batch, busy: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    let mem = memory.get(mint);
    if (mem === undefined) {
      mem = { peakRatio: 1, bankedHalf: false, enteredSlot: batch.slot };
      memory.set(mint, mem);
    }
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || busy.has(mint)) continue;
    const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const cost = Number(holding.cost_lamports);
    if (cost <= 0 || mark <= 0) continue;
    const ratio = (Number(holding.token_amount) * mark) / cost;
    if (ratio > mem.peakRatio) mem.peakRatio = ratio;
    const gain = ratio - 1;
    const heldSlots = batch.slot - mem.enteredSlot;
    const coin = watch.get(mint);
    const flow = coin === undefined ? null : flowOver(coin, batch.slot, BURST_WINDOW_SLOTS);

    let sellAll = false;
    if (gain <= HARD_STOP) sellAll = true;
    else if (mem.peakRatio - 1 >= TRAIL_ARM && ratio <= mem.peakRatio * (1 - TRAIL_GIVEBACK)) sellAll = true;
    else if (heldSlots >= TIME_STOP_SLOTS && gain < TIME_STOP_MIN_GAIN) sellAll = true;
    else if (flow !== null && flow.sellShare >= DECAY_SELL_SHARE && gain < 0 && heldSlots > 120) sellAll = true;

    if (sellAll) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: EXIT_SLIPPAGE_BPS,
      });
      busy.add(mint);
      cooldownUntil.set(mint, batch.slot + REENTRY_COOLDOWN_SLOTS);
      continue;
    }
    if (!mem.bankedHalf && gain >= TAKE_PROFIT) {
      const half = holding.token_amount / 2n;
      if (half > 0n) {
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: EXIT_SLIPPAGE_BPS });
        mem.bankedHalf = true;
        busy.add(mint);
      }
    }
  }
  for (const mint of [...memory.keys()]) {
    if (!state.positions.has(mint) && !busy.has(mint)) {
      finishedTrips.add(mint);
      memory.delete(mint);
    }
  }
  return orders;
}

function paceRelaxation(state: BotState, batch: Batch): number {
  if (firstSlot < 0) return 0;
  const wanted = Math.floor((batch.slot - firstSlot) / PACE_SLOTS_PER_TRIP);
  const done = finishedTrips.size + state.positions.size;
  if (done >= wanted) return 0;
  return Math.min(3, wanted - done);
}

function entryOrders(state: BotState, batch: Batch, busy: Set<string>, room: number): OrderInput[] {
  if (room <= 0) return [];
  const relax = paceRelaxation(state, batch);
  const burstMinBuySol = Math.max(0.8, BURST_MIN_BUY_SOL - relax * 0.4);
  const earlyMinBuyers = Math.max(4, EARLY_MIN_BUYERS - relax);

  interface Candidate { mint: string; score: number; sizeSol: number }
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent' || seen.has(event.mint)) continue;
    seen.add(event.mint);
    const mint = event.mint;
    if (busy.has(mint) || state.positions.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > batch.slot) continue;
    if (everEntered.has(mint)) continue; // one shot per coin: re-entries paid the fees twice in testing
    const curve = state.curves.get(mint);
    const coin = watch.get(mint);
    if (curve === undefined || coin === undefined || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol > MAX_REAL_SOL) continue;
    const burst = flowOver(coin, batch.slot, BURST_WINDOW_SLOTS);
    if (burst === null) continue;
    if (burst.topBuyerShare > MAX_SINGLE_BUYER_SHARE) continue;
    if (burst.momentum > MAX_MOMENTUM) continue;
    const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (coin.ath > 0 && mark < coin.ath * (1 - MAX_OFF_ATH)) continue;

    const burstLane =
      realSol >= BURST_MIN_REAL_SOL &&
      burst.buyVol >= burstMinBuySol &&
      burst.buyShare >= BURST_MIN_BUY_SHARE &&
      burst.distinctBuyers >= 8;
    let earlyLane = false;
    if (!burstLane && realSol >= EARLY_MIN_REAL_SOL && realSol <= EARLY_MAX_REAL_SOL) {
      const early = flowOver(coin, batch.slot, EARLY_WINDOW_SLOTS);
      earlyLane =
        early !== null &&
        early.distinctBuyers >= earlyMinBuyers &&
        early.buyShare >= EARLY_MIN_BUY_SHARE &&
        early.topBuyerShare <= MAX_SINGLE_BUYER_SHARE;
    }
    if (!burstLane && !earlyLane) continue;

    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const sizeSol = Math.min(MAX_SIZE_SOL, capSol * 0.98);
    if (sizeSol < MIN_SIZE_SOL) continue;
    const score =
      burst.buyShare * 2 +
      Math.min(1, burst.buyVol / 4) +
      Math.min(0.5, burst.distinctBuyers / 20) +
      (burstLane ? 0.3 : 0);
    candidates.push({ mint, score, sizeSol });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  const paceBudget = ENTRY_OPENING_ALLOWANCE + Math.floor((batch.slot - firstSlot) / ENTRY_PACE_SLOTS) - entriesMade;
  if (paceBudget <= 0) return [];
  const orders: OrderInput[] = [];
  let freeSol = Number(state.freeCashLamports()) / SOL;
  for (const c of candidates) {
    if (orders.length >= Math.min(room, MAX_ENTRIES_PER_BATCH, paceBudget)) break;
    if (c.sizeSol > freeSol - 0.05) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(c.sizeSol * SOL)),
      max_slippage_bps: ENTRY_SLIPPAGE_BPS,
    });
    freeSol -= c.sizeSol;
    busy.add(c.mint);
    entriesMade += 1;
    everEntered.add(c.mint);
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(batch);
    const busy = pendingMints(state);
    const exits = exitOrders(state, batch, busy);
    const room = Math.max(0, state.hello.caps.max_open_positions - state.committedPositionCount());
    const entries = entryOrders(state, batch, busy, room);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
