// Paper-only pump.fun replay bot for the Dec 15 six-hour sprint.
//
// The replay fills an order a couple of slots after the decision, so
// one-slot spikes are untradeable. This bot instead waits for buying
// pressure that has already persisted for hundreds of slots and is
// spread across many wallets, then rides it with mechanical exits.
// Everything is a pure function of the event stream: no wall-clock,
// no randomness, no environment input, so two executions on the same
// replay emit byte-identical orders.
//
// Two lanes share one exit engine:
//   core - larger stakes on broad, persistent, near-peak demand in
//          coins with enough real reserve to be liquid yet far from
//          the graduation zone where late buyers get dumped on.
//   pace - minimum-size trades with looser demand thresholds, only
//          while the distinct-coin round-trip count lags the pace
//          needed to clear the 20-coin guardrail inside six hours.

import { createInterface } from 'node:readline';

const LAMPORTS_PER_SOL = 1_000_000_000;
const CURVE_FEE_RATE = 0.0125;
const SMALLEST_STAKE_SOL = 0.012;
const POSITION_LIMIT = 5;
const DEMAND_WINDOW = 360;
const RECENT_WINDOW = 90;
const REENTRY_COOLDOWN = 2_500;
const BUYS_PER_COIN_LIMIT = 2;
const PACE_COIN_GOAL = 26;
const PACE_SLOTS_PER_COIN = 2_400;
const BUYING_STOPS_AFTER = 51_500;
const FLATTEN_AFTER = 52_800;

interface Lane {
  youngest: number;
  oldest: number;
  minReserve: number;
  maxReserve: number;
  minBuyToSell: number;
  minBuySol: number;
  minBuyers: number;
  minBuys: number;
  maxBuyerShare: number;
  peakFraction: number;
  minRecentNet: number;
  baseStake: number;
  takeProfit: number;
  stopLoss: number;
  maxHold: number;
  stallAfter: number;
  trailArmReturn: number;
  trailPeakFraction: number;
}

const CORE: Lane = {
  youngest: 250, oldest: 7_500,
  minReserve: 10, maxReserve: 45,
  minBuyToSell: 3.2, minBuySol: 2.2, minBuyers: 9, minBuys: 10,
  maxBuyerShare: 0.6, peakFraction: 0.93, minRecentNet: -0.2,
  baseStake: 0.28, takeProfit: 0.9, stopLoss: 0.1,
  maxHold: 1_100, stallAfter: 450,
  trailArmReturn: 0.3, trailPeakFraction: 0.91,
};

const PACE: Lane = {
  youngest: 250, oldest: 8_000,
  minReserve: 8, maxReserve: 48,
  minBuyToSell: 1.8, minBuySol: 1, minBuyers: 7, minBuys: 7,
  maxBuyerShare: 0.65, peakFraction: 0.89, minRecentNet: -0.6,
  baseStake: SMALLEST_STAKE_SOL, takeProfit: 0.18, stopLoss: 0.08,
  maxHold: 650, stallAfter: 350,
  trailArmReturn: 0.2, trailPeakFraction: 0.93,
};

interface Caps {
  max_open_positions: number;
  max_order_bps_of_real_reserve: number;
  max_orders_per_batch: number;
}
interface HelloMsg {
  type: 'hello';
  caps: Caps;
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}
interface ChainEvent {
  event: string;
  mint: string;
  slot: number;
  is_buy?: boolean;
  user?: string;
  quote_amount?: string;
  virtual_quote_reserves?: string;
  real_quote_reserves?: string;
  virtual_token_reserves?: string;
}
interface Mark {
  mint: string;
  virtual_quote_reserves: string;
  real_quote_reserves: string;
  virtual_token_reserves: string;
}
interface Fill {
  client_id: string;
  mint: string;
  side: string;
  status: string;
  quote_lamports: string;
}
interface HeldPosition {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}
interface BatchMsg {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: string; positions: HeldPosition[] };
}
interface OutOrder {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

interface TapeEntry { slot: number; isBuy: boolean; sol: number; user: string }
interface CoinState {
  bornSlot: number;
  virtualSol: number;
  virtualTokens: number;
  realSol: number;
  peakVirtualSol: number;
  completed: boolean;
  lastTradeSlot: number;
  tape: TapeEntry[];
}
interface Holding { sinceSlot: number; core: boolean; entryVirtualSol: number; peakVirtualSol: number }
interface Demand {
  buySol: number;
  sellSol: number;
  buyCount: number;
  buyerCount: number;
  largestBuyerShare: number;
  recentNetSol: number;
  recentSellSol: number;
}

let hello: HelloMsg | null = null;
let openingSlot = -1;
let orderCounter = 0;
const coins = new Map<string, CoinState>();
const holdings = new Map<string, Holding>();
const awaitingBuy = new Map<string, boolean>();
const awaitingSell = new Set<string>();
const awaitingByClient = new Map<string, { mint: string; side: string }>();
const buyCountByCoin = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const roundTrippedCoins = new Set<string>();

function lamportsToSol(value: string): number {
  return Number(BigInt(value)) / LAMPORTS_PER_SOL;
}

function coinState(mint: string, slot: number): CoinState {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = {
      bornSlot: slot, virtualSol: 30, virtualTokens: 1.073e15,
      realSol: 0, peakVirtualSol: 30, completed: false,
      lastTradeSlot: slot, tape: [],
    };
    coins.set(mint, coin);
  }
  return coin;
}

function applyReserves(coin: CoinState, source: ChainEvent | Mark): void {
  if (source.virtual_quote_reserves !== undefined) {
    coin.virtualSol = lamportsToSol(source.virtual_quote_reserves);
  }
  if (source.virtual_token_reserves !== undefined) {
    coin.virtualTokens = Number(BigInt(source.virtual_token_reserves));
  }
  if (source.real_quote_reserves !== undefined) {
    coin.realSol = lamportsToSol(source.real_quote_reserves);
  }
  if (coin.virtualSol > coin.peakVirtualSol) {
    coin.peakVirtualSol = coin.virtualSol;
  }
}

function measureDemand(coin: CoinState, slot: number): Demand {
  let buySol = 0;
  let sellSol = 0;
  let buyCount = 0;
  let recentNetSol = 0;
  let recentSellSol = 0;
  const perBuyer = new Map<string, number>();
  for (let i = coin.tape.length - 1; i >= 0; i--) {
    const entry = coin.tape[i];
    if (entry.slot < slot - DEMAND_WINDOW) break;
    if (entry.isBuy) {
      buySol += entry.sol;
      buyCount++;
      perBuyer.set(entry.user, (perBuyer.get(entry.user) ?? 0) + entry.sol);
    } else {
      sellSol += entry.sol;
    }
    if (entry.slot >= slot - RECENT_WINDOW) {
      recentNetSol += entry.isBuy ? entry.sol : -entry.sol;
      if (!entry.isBuy) recentSellSol += entry.sol;
    }
  }
  let largest = 0;
  for (const total of perBuyer.values()) {
    if (total > largest) largest = total;
  }
  return {
    buySol, sellSol, buyCount,
    buyerCount: perBuyer.size,
    largestBuyerShare: buySol > 0 ? largest / buySol : 1,
    recentNetSol, recentSellSol,
  };
}

// SOL recovered by selling the whole holding at the current curve,
// after the curve fee and before the transaction fee.
function liquidationSol(coin: CoinState, tokens: number): number {
  if (coin.virtualSol <= 0 || coin.virtualTokens <= 0 || tokens <= 0) return 0;
  const gross = coin.virtualSol -
    (coin.virtualSol * coin.virtualTokens) / (coin.virtualTokens + tokens);
  return gross * (1 - CURVE_FEE_RATE);
}

function laneAccepts(coin: CoinState, slot: number, demand: Demand, lane: Lane): boolean {
  const age = slot - coin.bornSlot;
  return age >= lane.youngest && age <= lane.oldest &&
    coin.realSol >= lane.minReserve && coin.realSol <= lane.maxReserve &&
    coin.virtualSol >= coin.peakVirtualSol * lane.peakFraction &&
    demand.buySol > lane.minBuyToSell * demand.sellSol &&
    demand.buySol >= lane.minBuySol &&
    demand.buyCount >= lane.minBuys &&
    demand.buyerCount >= lane.minBuyers &&
    demand.largestBuyerShare <= lane.maxBuyerShare &&
    demand.recentNetSol >= lane.minRecentNet;
}

function decideOrders(batch: BatchMsg): OutOrder[] {
  const slot = batch.slot;
  if (openingSlot < 0) openingSlot = slot;
  const elapsed = slot - openingSlot;
  const caps = (hello as HelloMsg).caps;
  const txFeeSol = lamportsToSol((hello as HelloMsg).fees.base_fee_lamports) +
    lamportsToSol((hello as HelloMsg).fees.priority_fee_lamports);

  for (const fill of batch.fills) {
    const awaiting = awaitingByClient.get(fill.client_id);
    if (awaiting !== undefined) {
      awaitingByClient.delete(fill.client_id);
      if (awaiting.side === 'buy') awaitingBuy.delete(awaiting.mint);
      else awaitingSell.delete(awaiting.mint);
    }
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy' && lamportsToSol(fill.quote_lamports) >= 0.01) {
      roundTrippedCoins.add(fill.mint);
    }
    if (fill.side === 'sell') {
      holdings.delete(fill.mint);
      cooldownUntil.set(fill.mint, slot + REENTRY_COOLDOWN);
    }
  }

  for (const mark of batch.marks) {
    applyReserves(coinState(mark.mint, slot), mark);
  }

  const touched: string[] = [];
  const touchedSeen = new Set<string>();
  for (const event of batch.events) {
    const coin = coinState(event.mint, event.slot);
    if (event.event === 'CreateEvent') {
      coin.bornSlot = event.slot;
      applyReserves(coin, event);
      coin.realSol = 0;
    } else if (event.event === 'TradeEvent') {
      applyReserves(coin, event);
      coin.lastTradeSlot = event.slot;
      coin.tape.push({
        slot: event.slot,
        isBuy: event.is_buy === true,
        sol: event.quote_amount !== undefined ? lamportsToSol(event.quote_amount) : 0,
        user: event.user ?? '',
      });
      if (coin.tape.length > 1_200) {
        coin.tape.splice(0, coin.tape.length - 1_200);
      }
      if (!touchedSeen.has(event.mint)) {
        touchedSeen.add(event.mint);
        touched.push(event.mint);
      }
    } else if (event.event === 'CompleteEvent') {
      coin.completed = true;
    }
  }

  const held = new Map<string, HeldPosition>();
  for (const position of batch.account.positions) {
    if (BigInt(position.token_amount) > 0n) held.set(position.mint, position);
  }
  for (const mint of held.keys()) {
    if (!holdings.has(mint)) {
      const coin = coinState(mint, slot);
      holdings.set(mint, {
        sinceSlot: slot,
        core: awaitingBuy.get(mint) ?? false,
        entryVirtualSol: coin.virtualSol,
        peakVirtualSol: coin.virtualSol,
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!held.has(mint) && !awaitingBuy.has(mint)) holdings.delete(mint);
  }

  const orders: OutOrder[] = [];
  const emit = (order: OutOrder): void => {
    order.client_id = `o${++orderCounter}`;
    awaitingByClient.set(order.client_id, { mint: order.mint, side: order.side });
    orders.push(order);
  };

  // Exits run before entries so freed slots and cash can be reused.
  for (const [mint, position] of held) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (awaitingSell.has(mint)) continue;
    const coin = coinState(mint, slot);
    if (coin.completed) continue;
    const holding = holdings.get(mint) ??
      { sinceSlot: slot, core: false, entryVirtualSol: coin.virtualSol, peakVirtualSol: coin.virtualSol };
    if (coin.virtualSol > holding.peakVirtualSol) {
      holding.peakVirtualSol = coin.virtualSol;
    }
    const lane = holding.core ? CORE : PACE;
    const costSol = lamportsToSol(position.cost_lamports);
    const valueSol = liquidationSol(coin, Number(BigInt(position.token_amount)));
    const gain = costSol > 0 ? valueSol / costSol - 1 : 0;
    const heldFor = slot - holding.sinceSlot;
    // Price scales with the square of the virtual SOL reserve.
    const peakGain = holding.entryVirtualSol > 0
      ? (holding.peakVirtualSol / holding.entryVirtualSol) ** 2 - 1
      : 0;

    let exit = false;
    if (elapsed >= FLATTEN_AFTER) exit = true;
    else if (gain >= lane.takeProfit) exit = true;
    else if (gain <= -lane.stopLoss) exit = true;
    else if (heldFor >= lane.maxHold) exit = true;
    else if (peakGain >= lane.trailArmReturn &&
        coin.virtualSol <= holding.peakVirtualSol * lane.trailPeakFraction) exit = true;
    else if (heldFor >= lane.stallAfter && gain < -0.02) exit = true;
    else if (slot - coin.lastTradeSlot > 450 && gain < 0.02) exit = true;
    else if (heldFor >= 100 && gain < 0.04) {
      const demand = measureDemand(coin, slot);
      if (demand.recentNetSol < -0.8 && demand.recentSellSol > 1.2) exit = true;
    }

    if (exit) {
      awaitingSell.add(mint);
      emit({
        side: 'sell', client_id: '', mint,
        token_amount: position.token_amount, max_slippage_bps: 2_000,
      });
    }
  }

  if (elapsed >= BUYING_STOPS_AFTER) return orders;

  // The pace lane only trades while distinct-coin coverage lags the
  // schedule that clears the guardrail with room to spare.
  const paceGoalNow = Math.min(
    PACE_COIN_GOAL, 3 + Math.floor(elapsed / PACE_SLOTS_PER_COIN));
  const paceLaneOn =
    roundTrippedCoins.size + held.size + awaitingBuy.size < paceGoalNow;

  let freeCashSol = lamportsToSol(batch.account.cash_lamports) -
    awaitingBuy.size * 0.45;
  let committed = held.size + awaitingBuy.size;
  const openLimit = Math.min(POSITION_LIMIT, caps.max_open_positions);

  interface Candidate { mint: string; core: boolean; rank: number; strength: number }
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    if (held.has(mint) || awaitingBuy.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
    if ((buyCountByCoin.get(mint) ?? 0) >= BUYS_PER_COIN_LIMIT) continue;
    const coin = coinState(mint, slot);
    if (coin.completed) continue;
    const demand = measureDemand(coin, slot);
    const ratio = demand.buySol / Math.max(demand.sellSol, 0.05);
    const strength = Math.min(ratio, 12) + demand.buyerCount * 0.3 +
      coin.realSol * 0.04 + Math.max(demand.recentNetSol, 0) * 0.2;
    if (laneAccepts(coin, slot, demand, CORE)) {
      candidates.push({ mint, core: true, rank: 2_000 + strength, strength });
    } else if (paceLaneOn && laneAccepts(coin, slot, demand, PACE)) {
      candidates.push({ mint, core: false, rank: 1_000 + strength, strength });
    }
  }
  candidates.sort((a, b) => b.rank - a.rank || (a.mint < b.mint ? -1 : 1));

  for (const candidate of candidates) {
    if (committed >= openLimit) break;
    if (orders.length >= caps.max_orders_per_batch) break;
    const coin = coinState(candidate.mint, slot);
    const orderCapSol =
      coin.realSol * caps.max_order_bps_of_real_reserve / 10_000;
    const wanted = candidate.core
      ? CORE.baseStake * (candidate.strength >= 16 ? 1.5 : candidate.strength >= 11 ? 1.2 : 1)
      : PACE.baseStake;
    const stake = Math.min(orderCapSol * 0.95, wanted);
    if (stake < SMALLEST_STAKE_SOL) continue;
    if (freeCashSol < stake + txFeeSol) continue;

    awaitingBuy.set(candidate.mint, candidate.core);
    buyCountByCoin.set(
      candidate.mint, (buyCountByCoin.get(candidate.mint) ?? 0) + 1);
    holdings.set(candidate.mint, {
      sinceSlot: slot, core: candidate.core,
      entryVirtualSol: coin.virtualSol, peakVirtualSol: coin.virtualSol,
    });
    emit({
      side: 'buy', client_id: '', mint: candidate.mint,
      quote_lamports: BigInt(Math.floor(stake * LAMPORTS_PER_SOL)).toString(),
      max_slippage_bps: 600,
    });
    freeCashSol -= stake + txFeeSol;
    committed++;
  }
  return orders;
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const message = JSON.parse(line) as { type: string };
  if (message.type === 'hello') {
    hello = message as HelloMsg;
  } else if (message.type === 'batch') {
    const batch = message as BatchMsg;
    const orders = decideOrders(batch);
    process.stdout.write(
      JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  } else if (message.type === 'done') {
    break;
  }
}
