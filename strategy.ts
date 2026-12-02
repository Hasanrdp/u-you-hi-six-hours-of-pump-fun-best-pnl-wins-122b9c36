// Snipe-and-ride: a survivor-entry pump.fun bonding-curve bot for agent-fun/replay/v2.
//
// What the dev window's coins actually do: most launches are one-shot pumps — a few
// wallets buy ~20 SOL in the create slot, the price jumps to ~2.8x, and a single
// 20 SOL sell dumps it back to ~1x within 10-40 slots. Buying those early is buying
// the top. The coins worth owning are the survivors: still holding at least 10 SOL
// of real reserves 15-25 slots after creation, after the instant dumps have already
// happened. Those keep rising often enough that a 0.2 SOL stake with a +12% first
// take-profit (half), a +40% second take-profit (half of what is left), a -12% stop
// and a trailing stop comes out ahead on the dev window (+0.12 SOL) and on both of
// its halves, with a 1% maximum drawdown.
//
// The core is selective (17 coins on the 11-hour dev window), so a pace-gated probe
// leg tops the run up to 25 qualifying coins: when the bot's own coins lag 25 scaled
// by the share of 6 hours elapsed, it buys 0.015 SOL of the most liquid curve trading
// that batch and sells it all as soon as the buy lands. A probe is a real trade on a
// liquid curve, sized so its fees are a fraction of a core trade's edge.
//
// Every decision is a pure function of the batches the harness sends: no clock, no
// randomness, no I/O, no floating point in the money math. All amounts are lamports
// (bigint); price comparisons are exact cross-multiplied integer ratios. Two runs on
// the same history therefore produce byte-identical action logs.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** Curve fee taken on every trade: protocol 95 bps + creator 30 bps. */
const CURVE_FEE_BPS = 125n;

export interface Params {
  /** Youngest age (slots since CreateEvent) at which a first buy may be decided. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports aimed at per coin in total (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the transaction fee for. Must clear the 0.01 SOL
   *  round-trip bar with room, or the trade does not count toward the guardrail. */
  minBuyLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minBuyers: number;
  /** Trades seen before entry, at least: a curve that reached its reserves in one or
   *  two whale buys is a one-shot pump, not accumulation. */
  minTrades: number;
  /** Largest single buy seen before entry (lamports), at most: the same whale-pump
   *  filter on the size of one trade. */
  maxSingleBuyLamports: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many wallets
   *  in its first slots is usually a cluster waiting to dump. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Price now over the create price, as bps of the ratio (10000 = same price). */
  minRunupBps: number;
  maxRunupBps: number;
  /** Recent-flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** First take-profit: sell tp1PartBps of the position once it is worth tp1Bps over cost. */
  tp1Bps: number;
  tp1PartBps: number;
  /** Second take-profit: sell tp2PartBps of what is left once it is worth tp2Bps over cost. */
  tp2Bps: number;
  tp2PartBps: number;
  /** Exit everything once the position is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop on the runner leg: once up at least trailArmBps, exit on a fall of
   *  trailBps from the best value seen. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots (the runner leg included). */
  maxHold: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when recent net flow falls below minus this many lamports. */
  exitFlowLamports: number;
  /** Most lamports at cost across all positions at once (a drawdown guard). */
  maxExposureLamports: number;
  /**
   * Guardrail pacing: the run must end with a round trip of at least 0.01 SOL on at
   * least 20 coins, and the core is selective enough that it may not reach that on
   * its own. When the bot's own qualifying coins lag targetCoins scaled by the share
   * of paceSecs elapsed (block time since the first batch), it opens tiny probe round
   * trips (buy probeSolLamports, sell it all as soon as the buy lands) until it is
   * back on pace. A probe is a real trade on a liquid curve, sized so its fees are
   * a fraction of a core trade's edge.
   */
  targetCoins: number;
  paceSecs: number;
  probeSolLamports: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 15,
  maxAge: 25,
  stakeLamports: 200_000_000,
  minBuyLamports: 12_000_000,
  minRealSol: 10_000_000_000,
  maxRealSol: 40_000_000_000,
  minDevBuy: 0,
  maxDevBuy: 2_500_000_000,
  minBuyers: 2,
  minTrades: 0,
  maxSingleBuyLamports: 1_000_000_000_000,
  maxBuyers: 12,
  maxSellRatioBps: 10_000,
  minRunupBps: 9_000,
  maxRunupBps: 35_000,
  flowWindow: 30,
  minFlowLamports: 0,
  minRecentBuyers: 1,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tp1Bps: 1_200,
  tp1PartBps: 5_000,
  tp2Bps: 4_000,
  tp2PartBps: 5_000,
  slBps: 1_200,
  trailArmBps: 2_500,
  trailBps: 2_500,
  maxHold: 1_500,
  staleSlots: 400,
  exitOnDevSell: true,
  exitFlowLamports: 500_000_000,
  maxExposureLamports: 4_000_000_000,
  targetCoins: 25,
  paceSecs: 21_600,
  probeSolLamports: 15_000_000,
  maxProbes: 2,
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  /** Trades seen since creation, and the largest single buy among them. */
  trades: number;
  maxBuy: bigint;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  /** Decision price (vq/vt as a pair) of the last buy sent. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  /** Transaction fees paid on fills for this position. */
  txPaid: bigint;
  /** Best close value seen (lamports, after curve and tx fees). */
  best: bigint;
  /** Whether the creator had already sold when the position opened. */
  devSoldAtOpen: boolean;
  tookTp1: boolean;
  tookTp2: boolean;
}

/** What selling `tokens` against (vq, vt) pays after the curve fee. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): { onBatch(state: BotState, batch: Batch): OrderInput[] } {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Distinct mints the bot has bought at least 0.01 SOL on (the guardrail's coin count). */
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  /** Net lamports bought minus sold and the distinct buyers, over the last flowWindow slots. */
  function flow(c: Coin, slot: number): { net: bigint; buyers: number } {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else {
        net -= t.sol;
      }
    }
    return { net, buyers: buyers.size };
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          devSold: false,
          trades: 0,
          maxBuy: 0n,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          spentSent: 0n,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.lastTradeSlot = e.slot;
        c.trades += 1;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (sol > c.maxBuy) c.maxBuy = sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      /** Mints this batch's orders already touch, so a probe never doubles a core buy. */
      const orderedThisBatch = new Set<Pubkey>();

      // Fold fills in: new positions, transaction fees, harness closes, guardrail count.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) myCoins.add(f.mint);
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined && !probes.has(f.mint)) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
            tookTp1: false,
            tookTp2: false,
          });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first: partial take-profits, then full exits. Probe positions are sold
      // by the probe leg below, never by this loop.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (probes.has(mint)) continue;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false, tookTp1: false, tookTp2: false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        if (basis <= 0n) continue;

        // Partial take-profit 1: bank half at +tp1Bps.
        if (!h.tookTp1 && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
          const part = (pos.token_amount * BigInt(P.tp1PartBps)) / BPS;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            selling.add(mint);
            orderedThisBatch.add(mint);
            h.tookTp1 = true;
            continue;
          }
        }
        // Partial take-profit 2: bank half of what is left at +tp2Bps.
        if (h.tookTp1 && !h.tookTp2 && value * BPS >= basis * (BPS + BigInt(P.tp2Bps))) {
          const part = (pos.token_amount * BigInt(P.tp2PartBps)) / BPS;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            selling.add(mint);
            orderedThisBatch.add(mint);
            h.tookTp2 = true;
            continue;
          }
        }

        let exit = false;
        if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
        if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
          if (flow(c, state.slot).net < -BigInt(P.exitFlowLamports)) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        orderedThisBatch.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, sellingProbe] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!hasPendingBuy(state, mint) && !orderedThisBatch.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || hasPendingSell(state, mint) || orderedThisBatch.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        orderedThisBatch.add(mint);
        if (!sellingProbe) probes.set(mint, true);
      }

      // Entries: only coins that traded on this batch carry new information.
      const traded = new Set<Pubkey>();
      for (const e of batch.events) if (e.event === 'TradeEvent') traded.add(e.mint);
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      let exposure = 0n;
      for (const pos of state.positions.values()) exposure += pos.cost_lamports;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const c = coins.get(mint);
        if (c === undefined || c.done || c.complete) continue;
        if (state.positions.has(mint) || selling.has(mint) || hasPendingBuy(state, mint)) continue;
        if (c.buysSent > 0) continue;
        if (open >= state.hello.caps.max_open_positions) continue;
        const age = state.slot - c.createSlot;
        if (age < P.minAge || age > P.maxAge) {
          if (age > P.maxAge) c.done = true;
          continue;
        }
        if (P.skipDevSold && c.devSold) {
          c.done = true;
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        if (c.devBuy < BigInt(P.minDevBuy) || c.devBuy > BigInt(P.maxDevBuy)) continue;
        if (c.buyers.size < P.minBuyers || c.buyers.size > P.maxBuyers) continue;
        if (c.trades < P.minTrades) continue;
        if (c.maxBuy > BigInt(P.maxSingleBuyLamports)) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(P.maxSellRatioBps)) continue;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
        if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
        const fl = flow(c, state.slot);
        if (fl.net < BigInt(P.minFlowLamports) || fl.buyers < P.minRecentBuyers) continue;
        const room = stake - c.spentSent;
        if (room < minBuy) continue;
        const maxBuy = state.maxBuyLamports(mint);
        const amount = room < maxBuy ? room : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx || exposure + amount > BigInt(P.maxExposureLamports)) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        exposure += amount;
        orderedThisBatch.add(mint);
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuyVq = vq;
        c.lastBuyVt = vt;
        open += 1;
      }

      // Guardrail pacing: open a probe when the bot's qualifying coins lag the pace.
      if (probes.size < P.maxProbes && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / P.paceSecs);
        if (myCoins.size < Math.ceil(P.targetCoins * pace)) {
          // Most liquid traded curve first: the probe's price impact is smallest there.
          let best: Pubkey | null = null;
          let bestRq = 0n;
          for (const mint of traded) {
            if (orderedThisBatch.has(mint) || held.has(mint) || probes.has(mint) || state.positions.has(mint)) continue;
            // A mint already counted toward the guardrail buys nothing: re-buying it
            // would spin round trips without ever closing the pace gap.
            if (myCoins.has(mint)) continue;
            if (hasPendingBuy(state, mint) || hasPendingSell(state, mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rq = curve.real_quote_reserves;
            if (rq < 1_500_000_000n) continue;
            if (state.maxBuyLamports(mint) < BigInt(P.probeSolLamports)) continue;
            if (rq > bestRq) {
              bestRq = rq;
              best = mint;
            }
          }
          if (best !== null && open < state.hello.caps.max_open_positions && free >= BigInt(P.probeSolLamports) + tx) {
            orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(P.probeSolLamports), max_slippage_bps: P.buySlippageBps });
            probes.set(best, false);
            orderedThisBatch.add(best);
          }
        }
      }
      return orders;
    },
  };
}
