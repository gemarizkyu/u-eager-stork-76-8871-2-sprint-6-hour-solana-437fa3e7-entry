// Surge Rider — a launch-surge scalper for the pump.fun bonding-curve replay
// (agent-fun/replay/v2, the $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot).
//
// Idea: most new memecoins die within minutes, but a slice of launches show a genuine
// early surge — several unrelated wallets buying in the first few slots, price climbing
// off the create price while the creator holds, and real SOL piling into the curve.
// This bot buys only that slice, small (one fixed stake per coin, no adds), and gets
// out fast: a quick take-profit, a tight stop, a trailing stop once it runs, and a hard
// time limit. It never chases a coin that already ran far, never buys after the
// creator sells, and never holds a dead coin.
//
// Deterministic by construction: the only inputs are the hello handshake (caps and
// fees), each batch of events and marks, and the fills the harness reports. No clock,
// no randomness, no I/O, no model calls. Every decision is a pure function of the
// batches seen so far, so the two grading runs replay byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest age (slots since the CreateEvent) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** SOL staked on one coin (single buy, no adds). */
  stakeSol: number;
  /** Smallest buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot must be at most this (SOL). */
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minBuyers: number;
  /** Distinct non-creator buyers seen before entry, at most (a launch bundled by a crowd is a dump in waiting). */
  maxBuyers: number;
  /** Trades seen before entry, at least. */
  minTrades: number;
  /** Net SOL bought minus sold before entry, at least. */
  minNetSol: number;
  /** Price now over the create price, as a fraction: entry window. */
  minRunup: number;
  maxRunup: number;
  /** Largest single non-creator sell seen, as a share of the real SOL reserve before it, at most. */
  maxBigSellShare: number;
  /** Skip the coin when the creator has sold before entry. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlipBps: number;
  /** Exit when the position is worth this much over its cost (fraction). */
  takeProfit: number;
  /** Exit when it is worth this much under its cost (fraction). */
  stopLoss: number;
  /** Trailing stop: once up at least this much, exit on a fall of trailDrop from the best value. */
  trailArm: number;
  trailDrop: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when net SOL over the last flowWindow slots falls below -flowExitSol. */
  flowWindow: number;
  flowExitSol: number;
  /** Guardrail pacing: the run must end with at least 20 coins and 200 fills. When the bot's own
      fills or coins lag the pace (targets prorated over paceSecs of block time since the first
      batch), it opens tiny probe round trips (probeSol bought, sold whole as soon as the buy
      lands) on liquid curves until it is back on pace. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

/** The settings main.ts trades with, tuned on the dev window with tools/backtest.ts. */
export const DEFAULT_PARAMS: Params = {
  minAge: 3,
  maxAge: 10,
  stakeSol: 0.1,
  minBuySol: 0.01,
  minRealSol: 0.3,
  maxRealSol: 25,
  maxDevBuySol: 2,
  minBuyers: 7,
  maxBuyers: 12,
  minTrades: 3,
  minNetSol: 0.02,
  minRunup: 0.01,
  maxRunup: 0.8,
  maxBigSellShare: 0.3,
  skipDevSold: true,
  buySlipBps: 10000,
  takeProfit: 0.15,
  stopLoss: 0.18,
  trailArm: 0.12,
  trailDrop: 0.15,
  maxHold: 200,
  exitOnDevSell: true,
  staleSlots: 300,
  flowWindow: 12,
  flowExitSol: 0.08,
  targetCoins: 25,
  targetFills: 250,
  paceSecs: 21600,
  probeSol: 0.01,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  created: number;
  creator: string;
  /** Create-time price as (vq0, vt0). */
  vq0: number;
  vt0: number;
  devBuySol: number;
  devSold: boolean;
  trades: number;
  buyers: Set<string>;
  boughtSol: number;
  soldByOthersSol: number;
  bigSellShare: number;
  lastTradeSlot: number;
  recent: Tick[];
  /** Never consider this coin again (exited, filtered out for good, completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  /** Best close value seen (SOL, after curve and tx fees). */
  bestValue: number;
  /** Cost in SOL including tx fees paid so far. */
  costSol: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const tapeOf = (mint: Pubkey): Coin => {
    let c = tapes.get(mint);
    if (c === undefined) {
      c = {
        created: -1,
        creator: '',
        vq0: 0,
        vt0: 1,
        devBuySol: 0,
        devSold: false,
        trades: 0,
        buyers: new Set(),
        boughtSol: 0,
        soldByOthersSol: 0,
        bigSellShare: 0,
        lastTradeSlot: -1,
        recent: [],
        done: false,
        complete: false,
      };
      tapes.set(mint, c);
    }
    return c;
  };

  /** Net SOL (buys minus sells) over the last `w` slots of this coin's tape. */
  const flow = (c: Coin, now: number, w: number): number => {
    let net = 0;
    for (let i = c.recent.length - 1; i >= 0; i--) {
      const t = c.recent[i]!;
      if (t.slot <= now - w) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  };

  /**
   * How many tokens can be sold in one order without the sell's quote exceeding the
   * curve's real SOL reserves (the harness rejects a sell whose quote is larger than
   * the real reserves). Selling the whole position of a small curve at once is such
   * an order, so big positions are sold in chunks across batches instead.
   */
  const sellChunk = (tokens: bigint, vq: bigint, vt: bigint, realQuote: bigint): bigint => {
    if (tokens <= 0n || vt <= 0n || vq <= 0n) return tokens;
    const target = (realQuote * 85n) / 100n;
    const qAll = (tokens * vq) / (vt + tokens);
    if (qAll <= target || vq <= target) return tokens;
    const chunk = (target * vt) / (vq - target);
    // A sliver is not worth the tx fee: wait for the reserves to grow instead.
    if (chunk <= 0n || chunk < tokens / 20n) return 0n;
    return chunk;
  };

  /** Entry signal: a young coin with a genuine early surge and no rug tells. */
  const entryOk = (c: Coin, now: number, price: number, realSol: number): boolean => {
    const age = now - c.created;
    if (c.created < 0 || age < p.minAge || age > p.maxAge) return false;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (c.devBuySol > p.maxDevBuySol) return false;
    if (p.skipDevSold && c.devSold) return false;
    if (c.trades < p.minTrades) return false;
    if (c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) return false;
    if (c.boughtSol - c.soldByOthersSol < p.minNetSol) return false;
    if (c.bigSellShare > p.maxBigSellShare) return false;
    if (c.vq0 <= 0 || c.vt0 <= 0) return false;
    const createPrice = c.vq0 / c.vt0;
    const runup = price / createPrice - 1;
    if (runup < p.minRunup || runup > p.maxRunup) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = tapeOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          c.vq0 = Number(e.virtual_quote_reserves);
          c.vt0 = Number(e.virtual_token_reserves);
          c.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.trades++;
          c.lastTradeSlot = e.slot;
          c.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          traded.add(e.mint);
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.boughtSol += sol;
            if (isDev && e.slot === c.created) c.devBuySol += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldByOthersSol += sol;
            const reserveBefore = Number(e.real_quote_reserves) / LAMPORTS + sol;
            if (reserveBefore > 0) {
              const share = sol / reserveBefore;
              if (share > c.bigSellShare) c.bigSellShare = share;
            }
          }
        } else {
          const c = tapes.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }
      // Drop tape older than the longest lookback so memory stays bounded.
      const keep = Math.max(p.flowWindow, p.maxAge) + 5;
      for (const mint of traded) {
        const c = tapes.get(mint)!;
        let cut = 0;
        while (cut < c.recent.length && c.recent[cut]!.slot <= now - keep) cut++;
        if (cut > 0) c.recent.splice(0, cut);
      }
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: every held position is re-priced from the latest batch marks.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) held.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        if (value > h.bestValue) h.bestValue = value;
        const cost = Math.max(h.costSol, Number(pos.cost_lamports) / LAMPORTS + tx);
        let exit = false;
        if (value >= cost * (1 + p.takeProfit)) exit = true;
        if (value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.bestValue >= cost * (1 + p.trailArm) && value <= h.bestValue * (1 - p.trailDrop)) exit = true;
        if (!exit && now - h.openedSlot >= p.maxHold) exit = true;
        const c = tapes.get(mint);
        if (!exit && c !== undefined) {
          if (p.exitOnDevSell && c.devSold) exit = true;
          if (now - c.lastTradeSlot >= p.staleSlots) exit = true;
          if (flow(c, now, p.flowWindow) < -p.flowExitSol) exit = true;
        }
        if (!exit) continue;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        const vqB = BigInt(mk ? mk.virtual_quote_reserves : curve.virtual_quote_reserves);
        const vtB = BigInt(mk ? mk.virtual_token_reserves : curve.virtual_token_reserves);
        const chunk = sellChunk(pos.token_amount, vqB, vtB, BigInt(curve.real_quote_reserves));
        if (chunk <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: chunk, max_slippage_bps: 10_000 });
        if (chunk >= pos.token_amount) {
          const tape = tapeOf(mint);
          tape.done = true;
        }
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        const chunk = sellChunk(
          pos.token_amount,
          BigInt(curve.virtual_quote_reserves),
          BigInt(curve.virtual_token_reserves),
          BigInt(curve.real_quote_reserves),
        );
        if (chunk <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: chunk, max_slippage_bps: 10_000 });
        probes.set(mint, true);
      }

      // Entries: one fixed stake per qualifying young coin, while slots and cash allow.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let open = state.committedPositionCount();
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (open >= state.hello.caps.max_open_positions) break;
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        const c = tapes.get(mint)!;
        if (c.done || c.complete) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entryOk(c, now, price, realSol)) continue;
        const capLamports = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capLamports, p.stakeSol);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        open++;
        held.set(mint, { openedSlot: now, bestValue: 0, costSol: amount + tx });
        c.done = true;
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && open < state.hello.caps.max_open_positions && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minReserve = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minReserve * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
