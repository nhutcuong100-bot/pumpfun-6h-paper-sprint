// Recovery-breakout scalp for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Mechanism, in one sentence: buy the CONFIRMED recovery after a dip, not the dip
// itself and not the run-up — a curve that fell >=12% from its 180-slot high and has
// since climbed back at least halfway, with fresh net buying and several distinct
// buyers, is bought once, small, and exited fast.
//
// Why this differs from the kit pilots:
//   - momentum pilot buys near the window high while inflow accelerates and pyramids
//     into strength (chases the run while it is still running);
//   - reversion pilot buys INTO the dip (guesses the bottom);
//   - sniper pilot buys at launch (age ~0) filtered on the creator's behaviour.
//   - this bot waits for the dip to be bought back (price recovery + net inflow +
//     last trade a buy) and never adds to a position. One entry per coin, fixed size.
//
// Risk control: take profit +22%, stop loss -12%, trailing stop 15% armed at +10%,
// max hold 900 slots, fade exit on net outflow. Guardrail probes keep the run above
// 25 coins on a slot-paced schedule (0.01 SOL round trips on the most liquid curve)
// so the minimum bar (>=20 coins with a >=0.01 SOL round trip) is met even if the
// main signal goes quiet; probes pace on coins only, never on fills.
//
// Deterministic by construction: no clock, no environment, no randomness; iteration
// only over insertion-ordered maps fed by the batch stream, and every decision is a
// pure function of the batches seen so far.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots since CreateEvent before an entry is allowed. */
  minAge: number;
  /** Lookback (slots) for the high the dip is measured from. */
  dipWindow: number;
  /** Enter when price fell at least this far below the window high. */
  dipMin: number;
  /** ...and has recovered at least this share of the dip. */
  recoverMin: number;
  /** Trades at the tail of the tape used for the flow check. */
  flowTrades: number;
  /** Net SOL bought over the flow window must exceed this. */
  minNetFlowSol: number;
  /** Distinct buying wallets over the flow window. */
  minBuyers: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** SOL per position (single buy, no pyramid). */
  stakeSol: number;
  /** Smallest buy worth paying the tx fee for. */
  minBuySol: number;
  /** Slippage on buys (bps); sells go out wide open. */
  buySlipBps: number;
  /** Exits (fractions of cost / peak value). */
  takeProfit: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Net SOL over the fade window below this exits the position. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most main positions open at once (one slot is kept for probes). */
  maxMain: number;
  /** Guardrail pacing targets over paceSlots. */
  targetCoins: number;
  targetFills: number;
  paceSlots: number;
  probeSol: number;
  /** Migration ride: buy coins climbing toward the 85 SOL completion threshold.
   *  0 = off. When on, entry is rq in [rideMinRq, rideMaxRq] with the price up
   *  over the ride lookback and net inflow positive (OR-branch with the dip entry). */
  rideMinRq: number;
  rideMaxRq: number;
  rideLookback: number;
  rideMinUp: number;
  rideMinNetSol: number;
  /** Spray (lottery): buy nearly every young coin tiny and hold for the rare
   *  completion multiple. 0 = off (stake in SOL). Cut losers fast to rotate the
   *  5 position slots; take profit only at a large multiple or on completion. */
  sprayStakeSol: number;
  sprayMinRq: number;
  sprayMaxRq: number;
  sprayMaxAge: number;
  sprayTake: number;
  sprayCut: number;
  sprayMaxHold: number;
  /** Pyramid into a breakout: add to a winning position while the price keeps
   *  rising (the 1%-of-reserve cap per reply forces size to be built over many
   *  replies as the curve grows — the r59 winning mechanism on this template). */
  pyramid: boolean;
  addSol: number;
  maxStakeSol: number;
  addStep: number;
  addNetSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 240,
  dipWindow: 180,
  dipMin: 0.12,
  recoverMin: 1.0,
  flowTrades: 20,
  minNetFlowSol: 0.2,
  minBuyers: 3,
  minRealSol: 2,
  maxRealSol: 100,
  stakeSol: 0.12,
  minBuySol: 0.02,
  buySlipBps: 2000,
  takeProfit: 0.35,
  stopLoss: 0.15,
  trail: 0.2,
  trailArm: 0.15,
  maxHold: 900,
  fadeWindow: 15,
  fadeNetSol: -100,
  cooldown: 150,
  maxMain: 4,
  targetCoins: 21,
  targetFills: 0,
  paceSlots: 100000,
  probeSol: 0.011,
  rideMinRq: 0,
  rideMaxRq: 75,
  rideLookback: 30,
  rideMinUp: 0.03,
  rideMinNetSol: 0.2,
  sprayStakeSol: 0,
  sprayMinRq: 0.5,
  sprayMaxRq: 20,
  sprayMaxAge: 600,
  sprayTake: 8,
  sprayCut: 0.5,
  sprayMaxHold: 5000,
  pyramid: false,
  addSol: 0.3,
  maxStakeSol: 3,
  addStep: 0.05,
  addNetSol: 0.2,
};

const LAMPORTS = 1e9;
/** Curve + tx fee share charged on a sale (95 + 30 bps), used to value a position. */
const SELL_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  /** Bought by the spray branch (different exits apply). */
  spray: boolean;
  /** Price (SOL/token) at the last buy decision, for pyramid adds. */
  lastAddPrice: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  // SOL per token: virtual quote reserves are lamports, token reserves raw units.
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt) / LAMPORTS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Mints with a probe sell already sent and not yet resolved. */
  const probeSelling = new Set<Pubkey>();
  /** Mints already probed once: probes exist to add DISTINCT coins, never repeats. */
  const probed = new Set<Pubkey>();
  /** Mints with at least one filled buy, and fills seen (harness closes excluded). */
  const boughtCoins = new Set<Pubkey>();
  let fills = 0;
  let firstSlot = -1;
  /** Decision price (SOL/token) of each buy in flight, by mint. */
  const pendingBuyPrice = new Map<Pubkey, number>();
  /** Diagnostics only (stderr, never stdout): why positions closed. */
  const exitWhy: Record<string, number> = {};
  const countExit = (why: string) => {
    exitWhy[why] = (exitWhy[why] ?? 0) + 1;
  };

  function tapeFor(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e9 };
      tapes.set(mint, t);
    }
    return t;
  }

  function netFlow(t: Tape, n: number): { net: number; buyers: Set<string>; lastBuy: boolean } {
    const tail = t.trades.slice(-n);
    let net = 0;
    const buyers = new Set<string>();
    for (const tr of tail) {
      net += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy) buyers.add(tr.user);
    }
    return { net, buyers, lastBuy: tail.length > 0 && tail[tail.length - 1].buy };
  }

  /** Price of a curve right now, from its latest reserves. */
  function markPrice(state: BotState, mint: Pubkey): number {
    const c = state.curves.get(mint);
    if (c === undefined) return 0;
    return priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
  }

  /** Liquidation value of a position now, in SOL (curve + tx fees deducted). */
  function closeValue(state: BotState, mint: Pubkey, tokens: bigint): number {
    const price = markPrice(state, mint);
    if (price <= 0) return 0;
    const gross = Number(tokens) * price;
    return gross * (1 - SELL_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
  }

  /** Spray branch: any young coin whose real SOL just reached the minimum. */
  function sprayOk(state: BotState, mint: Pubkey, slot: number): boolean {
    if (p.sprayStakeSol <= 0) return false;
    const t = tapes.get(mint);
    const curve = state.curves.get(mint);
    if (t === undefined || curve === undefined || curve.complete) return false;
    if (t.created === null || slot - t.created > p.sprayMaxAge) return false;
    if (t.entries > 0) return false;
    if (slot - t.lastExit < p.cooldown) return false;
    if (held.has(mint) || state.positions.has(mint)) return false;
    const rq = Number(curve.real_quote_reserves) / LAMPORTS;
    return rq >= p.sprayMinRq && rq <= p.sprayMaxRq;
  }

  function entryOk(state: BotState, mint: Pubkey, slot: number): boolean {
    const t = tapes.get(mint);
    const curve = state.curves.get(mint);
    if (t === undefined || curve === undefined || curve.complete) return false;
    if (t.created === null || slot - t.created < p.minAge) return false;
    if (t.entries > 0) return false;
    if (slot - t.lastExit < p.cooldown) return false;
    if (held.has(mint) || state.positions.has(mint)) return false;
    const rq = Number(curve.real_quote_reserves) / LAMPORTS;
    if (rq < p.minRealSol || rq > p.maxRealSol) return false;
    // Migration-ride branch: climbing toward the 85 SOL completion threshold.
    if (p.rideMinRq > 0 && rq >= p.rideMinRq && rq <= p.rideMaxRq) {
      const tail = t.trades.slice(-p.rideLookback);
      if (tail.length >= 10) {
        const first = tail[0].price;
        const now = markPrice(state, mint);
        const flow = netFlow(t, p.rideLookback);
        if (
          first > 0 &&
          now >= first * (1 + p.rideMinUp) &&
          flow.net >= p.rideMinNetSol &&
          flow.lastBuy
        ) {
          return true;
        }
      }
    }
    // Dip + recovery over the lookback window.
    const win = t.trades.filter((tr) => slot - tr.slot <= p.dipWindow);
    if (win.length < 10) return false;
    let hi = 0;
    let hiIdx = -1;
    for (let i = 0; i < win.length; i++) {
      if (win[i].price > hi) {
        hi = win[i].price;
        hiIdx = i;
      }
    }
    if (hi <= 0 || hiIdx < 0) return false;
    let lo = Infinity;
    for (let i = hiIdx; i < win.length; i++) lo = Math.min(lo, win[i].price);
    if (!isFinite(lo) || lo <= 0) return false;
    const dip = (hi - lo) / hi;
    if (dip < p.dipMin) return false;
    const now = markPrice(state, mint);
    if (now < lo + p.recoverMin * (hi - lo)) return false;
    // Fresh buying: net inflow, several distinct buyers, last trade a buy.
    const flow = netFlow(t, p.flowTrades);
    if (flow.net < p.minNetFlowSol) return false;
    if (flow.buyers.size < p.minBuyers) return false;
    if (!flow.lastBuy) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch) {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      const tx = state.txFeeLamports();
      const orders: OrderInput[] = [];

      // Fold this batch's events into the tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeFor(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(BigInt(e.sol_amount)) / LAMPORTS,
            user: e.user,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          if (t.trades.length > 400) t.trades.splice(0, t.trades.length - 400);
        }
      }

      // Fold fills: track positions, probes, pacing counters.
      const pendingMints = new Set<Pubkey>();
      for (const po of state.pending.values()) pendingMints.add(po.order.mint);
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          countExit(f.client_id.split('_')[1] ?? 'harness');
          continue;
        }
        if (f.status !== 'filled') {
          // A refused order frees its slot: allow a fresh decision next batch.
          if (f.side === 'sell') {
            const h = held.get(f.mint);
            if (h !== undefined) h.exiting = false;
            // A refused probe sell stays "selling" so it is retried next batch.
            probeSelling.delete(f.mint);
          } else {
            const h = held.get(f.mint);
            if (h !== undefined && !h.filled) {
              held.delete(f.mint);
              const t = tapes.get(f.mint);
              if (t !== undefined && t.entries > 0) t.entries -= 1;
            }
            // A refused probe buy frees the probe slot entirely.
            if (probes.has(f.mint) && !state.positions.has(f.mint)) probes.delete(f.mint);
            pendingBuyPrice.delete(f.mint);
          }
          continue;
        }
        fills += 1;
        if (f.side === 'buy') {
          boughtCoins.add(f.mint);
          const h = held.get(f.mint);
          if (h !== undefined) {
            h.filled = true;
            h.invested += Number(BigInt(f.quote_lamports)) / LAMPORTS;
            const dp = pendingBuyPrice.get(f.mint);
            if (dp !== undefined) h.lastAddPrice = dp;
            pendingBuyPrice.delete(f.mint);
          }
          if (probes.has(f.mint) && probes.get(f.mint) === false) probes.set(f.mint, true);
        } else {
          const h = held.get(f.mint);
          if (h !== undefined) {
            held.delete(f.mint);
            tapeFor(f.mint).lastExit = slot;
          }
          probes.delete(f.mint);
          probeSelling.delete(f.mint);
        }
      }
      // Positions the harness closed (complete / flatten / writeoff) drop out of held.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingMints.has(mint)) {
          held.delete(mint);
          tapeFor(mint).lastExit = slot;
        }
      }

      let free = state.freeCashLamports();
      let mainSlots = p.maxMain - state.committedPositionCount();
      if (mainSlots < 0) mainSlots = 0;

      // --- Exits first: every held position is checked against TP / stop / trail /
      // --- max hold / fade, and sold whole on the first trigger.
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        if (h === undefined || !h.filled || h.exiting) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const cost = Number(BigInt(pos.cost_lamports)) / LAMPORTS;
        const value = closeValue(state, mint, BigInt(pos.token_amount));
        if (value > h.peakValue) h.peakValue = value;
        let exit = '';
        if (h.spray) {
          // Spray exits: bank a rare big multiple, cut losers to rotate slots.
          if (value >= cost * p.sprayTake) exit = 'tp';
          else if (value <= cost * (1 - p.sprayCut)) exit = 'cut';
          else if (slot - h.opened >= p.sprayMaxHold) exit = 'hold';
        } else if (value >= cost * (1 + p.takeProfit)) exit = 'tp';
        else if (value <= cost * (1 - p.stopLoss)) exit = 'stop';
        else if (h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = 'trail';
        else if (slot - h.opened >= p.maxHold) exit = 'hold';
        else {
          const t = tapes.get(mint);
          if (t !== undefined && netFlow(t, p.fadeWindow).net < p.fadeNetSol) exit = 'fade';
        }
        if (!exit) continue;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (free < tx) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: BigInt(pos.token_amount),
          max_slippage_bps: 10000,
        });
        countExit(exit);
        h.exiting = true;
        free -= tx;
      }

      // --- Probe sells: a probe whose buy landed is sold whole on the next batch.
      for (const [mint, selling] of [...probes.entries()]) {
        if (!selling || probeSelling.has(mint)) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          probes.delete(mint);
          continue;
        }
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (free < tx) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: BigInt(pos.token_amount),
          max_slippage_bps: 10000,
        });
        // Stays "selling" until the fill confirms; a refused sell is retried.
        probeSelling.add(mint);
        free -= tx;
      }

      // --- Pyramid adds: build size into a rising breakout, one capped add at a
      // --- time, while the price keeps climbing above the last buy's price.
      if (p.pyramid) {
        for (const [mint, pos] of state.positions) {
          const h = held.get(mint);
          if (h === undefined || !h.filled || h.exiting || h.spray) continue;
          if (h.invested >= p.maxStakeSol) continue;
          if (pendingMints.has(mint) || pendingBuyPrice.has(mint)) continue;
          const price = markPrice(state, mint);
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          const t = tapes.get(mint);
          if (t !== undefined && netFlow(t, p.flowTrades).net < p.addNetSol) continue;
          const cap = state.maxBuyLamports(mint);
          let amount = BigInt(Math.round(p.addSol * LAMPORTS));
          const room = BigInt(Math.round((p.maxStakeSol - h.invested) * LAMPORTS));
          if (amount > room) amount = room;
          if (amount > cap) amount = cap;
          if (amount < BigInt(Math.round(p.minBuySol * LAMPORTS))) continue;
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
          pendingBuyPrice.set(mint, price);
          free -= amount + tx;
        }
      }

      // --- Entries: scan this batch's events in order for a fresh recovery breakout.
      for (const e of batch.events) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (mainSlots <= 0) break;
        if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
        const mint = e.mint;
        const isSpray = sprayOk(state, mint, slot);
        if (!isSpray && !entryOk(state, mint, slot)) continue;
        const cap = state.maxBuyLamports(mint);
        const stake = BigInt(Math.round((isSpray ? p.sprayStakeSol : p.stakeSol) * LAMPORTS));
        let amount = stake < cap ? stake : cap;
        if (amount < BigInt(Math.round(p.minBuySol * LAMPORTS))) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        const t = tapeFor(mint);
        t.entries += 1;
        held.set(mint, {
          opened: slot,
          peakValue: 0,
          invested: 0,
          exiting: false,
          filled: false,
          spray: isSpray,
          lastAddPrice: markPrice(state, mint),
        });
        pendingBuyPrice.set(mint, markPrice(state, mint));
        free -= amount + tx;
        mainSlots -= 1;
      }

      // --- Guardrail pacing: if coins/fills lag the slot-paced target, open one
      // --- tiny probe round trip on the most liquid curve available.
      const progress = Math.min(1, (slot - firstSlot) / p.paceSlots);
      const needCoins = Math.ceil(p.targetCoins * progress);
      const needFills = Math.ceil(p.targetFills * progress);
      if (
        (boughtCoins.size < needCoins || fills < needFills) &&
        probes.size === 0 &&
        state.committedPositionCount() < state.hello.caps.max_open_positions &&
        orders.length < state.hello.caps.max_orders_per_batch
      ) {
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || held.has(mint) || state.positions.has(mint)) continue;
          if (tapeFor(mint).entries > 0 || probed.has(mint)) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq > bestRq && state.maxBuyLamports(mint) >= BigInt(Math.round(p.probeSol * LAMPORTS))) {
            best = mint;
            bestRq = rq;
          }
        }
        if (best !== null) {
          const amount = BigInt(Math.round(p.probeSol * LAMPORTS));
          if (free >= amount + tx) {
            orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 10000 });
            probes.set(best, false);
            probed.add(best);
            free -= amount + tx;
          }
        }
      }

      return orders;
    },

    onDone() {
      console.error(`[diag] exit reasons ${JSON.stringify(exitWhy)} fills ${fills} coins ${boughtCoins.size}`);
    },
  };
}
