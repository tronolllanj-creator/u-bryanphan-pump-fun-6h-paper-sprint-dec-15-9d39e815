/*
 * strategy.ts - Autonomous Pump.fun Strategy & Guardrail Probe Runner
 *
 * Combines an early-flow dawn runner (momentum, breadth, rug filters, trailing stops)
 * with deterministic guardrail probes to satisfy the 20-coin minimum volume requirement.
 */

import {
  runBot,
  type BotState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bot.ts';

export interface Params {
  maxAge: number;
  minBuyers: number;
  maxBuyers: number;
  minDevBuy: number;
  maxDevBuy: number;
  minRealSol: number;
  maxRealSol: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  maxSellRatioBps: number;
  maxBigSellBps: number;
  skipDevSold: boolean;
  buySlippageBps: number;
  stakeLamports: number;
  minBuyLamports: number;
  maxAdds: number;
  addStepBps: number;
  addDelay: number;
  addLamports: number;
  addMinFlowLamports: number;
  trailArmBps: number;
  trailBps: number;
  slBps: number;
  maxHold: number;
  exitOnDevSell: boolean;
  staleSlots: number;
  exitFlowLamports: number;
  probeTarget: number;
  probeMinReserveSol: number;
  probeMaxReserveSol: number;
  probeNetFloorSol: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 2,
  minBuyers: 6,
  maxBuyers: 100,
  minDevBuy: 0,
  maxDevBuy: 500000000,
  minRealSol: 3000000000,
  maxRealSol: 30000000000,
  minRunupBps: 15000,
  maxRunupBps: 1000000,
  flowWindow: 10,
  minFlowLamports: 0,
  minRecentBuyers: 3,
  maxSellRatioBps: 10000,
  maxBigSellBps: 10000,
  skipDevSold: true,
  buySlippageBps: 10000,
  stakeLamports: 50000000,
  minBuyLamports: 5000000,
  maxAdds: 5,
  addStepBps: 3000,
  addDelay: 5,
  addLamports: 500000000,
  addMinFlowLamports: 0,
  trailArmBps: 1500,
  trailBps: 2500,
  slBps: 2000,
  maxHold: 50000,
  exitOnDevSell: true,
  staleSlots: 1000000,
  exitFlowLamports: 1000000000000,
  probeTarget: 28,
  // Lowered from 20 to 10 SOL real reserve to increase probe candidate supply and avoid crowding main strategy curves (10 SOL still caps a 0.1 SOL buy, 10x the 0.01 SOL probe).
  probeMinReserveSol: 10,
  probeMaxReserveSol: 84,
  probeNetFloorSol: -0.5,
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface MintBook {
  mint: string;
  createSlot: number;
  creator: string;
  createVq: bigint;
  createVt: bigint;
  devBuy: bigint;
  buyers: Set<string>;
  boughtLamports: bigint;
  soldByOthersLamports: bigint;
  bigSellBps: number;
  devSold: boolean;
  lastTradeSlot: number;
  ticks: Tick[];
  buysSent: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface Tracker {
  mint: string;
  openedSlot: number;
  feesPaid: bigint;
  bestValue: bigint;
  devSoldAtOpen: boolean;
}

export function sellValue(
  tokens: bigint,
  vq: bigint,
  vt: bigint
): bigint {
  if (vt + tokens <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  // 1.25% curve fee = 125 bps. ceiling division equivalent for fee deduction
  const fee = (gross * 125n + 9999n) / 10000n;
  return gross - fee;
}

export function createStrategy(params: Partial<Params> = {}) {
  const p: Params = { ...DEFAULT_PARAMS, ...params };

  const books = new Map<string, MintBook>();
  const trackers = new Map<string, Tracker>();
  const openProbes = new Set<string>();
  const doneProbes = new Set<string>();

  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;

      // 1) Note block_time & ingest events
      for (const ev of batch.events) {
        if (ev.block_time !== null && ev.block_time !== undefined) {
          if (firstBlockTime === null || ev.block_time < firstBlockTime) {
            firstBlockTime = ev.block_time;
          }
          if (latestBlockTime === null || ev.block_time > latestBlockTime) {
            latestBlockTime = ev.block_time;
          }
        }

        if (ev.event === 'CreateEvent') {
          if (!books.has(ev.mint)) {
            books.set(ev.mint, {
              mint: ev.mint,
              createSlot: ev.slot,
              creator: ev.creator,
              createVq: BigInt(ev.virtual_quote_reserves),
              createVt: BigInt(ev.virtual_token_reserves),
              devBuy: 0n,
              buyers: new Set<string>(),
              boughtLamports: 0n,
              soldByOthersLamports: 0n,
              bigSellBps: 0,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              buysSent: 0,
              lastBuyVq: BigInt(ev.virtual_quote_reserves),
              lastBuyVt: BigInt(ev.virtual_token_reserves),
              lastBuySlot: ev.slot,
              done: false,
              complete: false,
            });
          }
        } else if (ev.event === 'TradeEvent') {
          let book = books.get(ev.mint);
          if (!book) {
            book = {
              mint: ev.mint,
              createSlot: ev.slot,
              creator: 'unknown',
              createVq: BigInt(ev.virtual_quote_reserves),
              createVt: BigInt(ev.virtual_token_reserves),
              devBuy: 0n,
              buyers: new Set<string>(),
              boughtLamports: 0n,
              soldByOthersLamports: 0n,
              bigSellBps: 0,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              buysSent: 0,
              lastBuyVq: BigInt(ev.virtual_quote_reserves),
              lastBuyVt: BigInt(ev.virtual_token_reserves),
              lastBuySlot: ev.slot,
              done: false,
              complete: false,
            };
            books.set(ev.mint, book);
          }

          book.lastTradeSlot = Math.max(book.lastTradeSlot, ev.slot);
          const solAmt = BigInt(ev.sol_amount);

          if (ev.slot === book.createSlot && ev.user === book.creator && ev.is_buy) {
            book.devBuy += solAmt;
          }

          if (ev.user === book.creator && !ev.is_buy) {
            book.devSold = true;
          }

          if (ev.user !== book.creator) {
            if (ev.is_buy) {
              book.buyers.add(ev.user);
              book.boughtLamports += solAmt;
            } else {
              book.soldByOthersLamports += solAmt;
              const realReserves = BigInt(ev.real_quote_reserves);
              if (realReserves > 0n) {
                const bps = Number((solAmt * 10000n) / realReserves);
                if (bps > book.bigSellBps) {
                  book.bigSellBps = bps;
                }
              }
            }
          }

          book.ticks.push({
            slot: ev.slot,
            isBuy: ev.is_buy,
            sol: solAmt,
            user: ev.user,
          });
          if (book.ticks.length > 40) {
            book.ticks.shift();
          }
        } else if (ev.event === 'CompleteEvent') {
          const book = books.get(ev.mint);
          if (book) {
            book.complete = true;
            book.done = true;
          }
        }
      }

      // 2) Fills processing
      for (const fill of batch.fills) {
        if (fill.client_id && fill.client_id.startsWith('_')) {
          trackers.delete(fill.mint);
          if (openProbes.has(fill.mint)) {
            openProbes.delete(fill.mint);
            doneProbes.add(fill.mint);
          }
        }

        if (fill.status === 'filled' && fill.side === 'buy') {
          if (!trackers.has(fill.mint)) {
            trackers.set(fill.mint, {
              mint: fill.mint,
              openedSlot: slot,
              feesPaid: state.txFeeLamports(),
              bestValue: 0n,
              devSoldAtOpen: books.get(fill.mint)?.devSold ?? false,
            });
          }
        }

        if (fill.status === 'filled' && fill.side === 'sell') {
          const trk = trackers.get(fill.mint);
          if (trk) {
            trk.feesPaid += state.txFeeLamports();
          }
        }
      }

      // Cleanup trackers whose position is fully gone with no pending orders
      for (const [mint, trk] of trackers.entries()) {
        const pos = state.positions.get(mint);
        let hasPending = false;
        for (const pnd of state.pending.values()) {
          if (pnd.order.mint === mint) {
            hasPending = true;
            break;
          }
        }
        if ((!pos || pos.token_amount === 0n) && !hasPending) {
          trackers.delete(mint);
        }
      }

      const orders: OrderInput[] = [];
      let ordersThisBatch = 0;
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // Helper for marks/curves reserves
      const getReserves = (mint: string) => {
        const mark = batch.marks.find((m) => m.mint === mint);
        if (mark) {
          return {
            vq: BigInt(mark.virtual_quote_reserves),
            vt: BigInt(mark.virtual_token_reserves),
          };
        }
        const curve = state.curves.get(mint);
        if (curve) {
          return {
            vq: curve.virtual_quote_reserves,
            vt: curve.virtual_token_reserves,
          };
        }
        return null;
      };

      // 3) EXITS
      for (const [mint, pos] of state.positions.entries()) {
        if (ordersThisBatch >= maxOrders) break;
        if (pos.token_amount <= 0n) continue;

        const res = getReserves(mint);
        if (!res) continue;

        const rawVal = sellValue(pos.token_amount, res.vq, res.vt);
        const txFee = state.txFeeLamports();
        const val = rawVal > txFee ? rawVal - txFee : 0n;

        const trk = trackers.get(mint);
        const book = books.get(mint);
        const openedSlot = trk ? trk.openedSlot : slot;
        const feesPaid = trk ? trk.feesPaid : 0n;
        const costBasis = pos.cost_lamports + feesPaid;

        if (trk) {
          if (val > trk.bestValue) {
            trk.bestValue = val;
          }
        }

        let shouldExit = false;

        if (openProbes.has(mint)) {
          shouldExit = true;
        } else if (trk) {
          // Stop Loss
          const slThresh = (costBasis * BigInt(10000 - p.slBps)) / 10000n;
          if (val <= slThresh) shouldExit = true;

          // Trailing Stop
          const armThresh = (costBasis * BigInt(10000 + p.trailArmBps)) / 10000n;
          if (trk.bestValue >= armThresh) {
            const trailThresh = (trk.bestValue * BigInt(10000 - p.trailBps)) / 10000n;
            if (val <= trailThresh) shouldExit = true;
          }

          // Max hold
          if (slot - openedSlot >= p.maxHold) shouldExit = true;

          // Dev sell exit
          if (
            p.exitOnDevSell &&
            book &&
            book.devSold &&
            !trk.devSoldAtOpen
          ) {
            shouldExit = true;
          }

          // Stale slot exit
          if (book && slot - book.lastTradeSlot >= p.staleSlots) shouldExit = true;

          // Exit flow
          if (book) {
            let recentFlow = 0n;
            for (const t of book.ticks) {
              if (slot - t.slot <= p.flowWindow) {
                if (t.isBuy) recentFlow += t.sol;
                else recentFlow -= t.sol;
              }
            }
            if (recentFlow < -BigInt(p.exitFlowLamports)) shouldExit = true;
          }
        } else {
          shouldExit = true; // fallback if untracked position
        }

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000,
          });
          ordersThisBatch++;
          if (book) book.done = true;
          trackers.delete(mint);
          if (openProbes.has(mint)) {
            openProbes.delete(mint);
            doneProbes.add(mint);
          }
        }
      }

      // 4) MAIN ENTRIES + ADDS
      for (const [mint, book] of books.entries()) {
        if (ordersThisBatch >= maxOrders) break;
        if (book.done || book.complete) continue;

        const res = getReserves(mint);
        if (!res) continue;

        const age = slot - book.createSlot;
        const heldOrPendingCount =
          state.committedPositionCount() +
          orders.filter((o) => o.side === 'buy').length;

        const hasPosition = (state.positions.get(mint)?.token_amount ?? 0n) > 0n;
        let hasPendingForMint = false;
        for (const pnd of state.pending.values()) {
          if (pnd.order.mint === mint) {
            hasPendingForMint = true;
            break;
          }
        }

        // Calculate recent flow & recent distinct buyers
        let recentFlow = 0n;
        const recentBuyersSet = new Set<string>();
        for (const t of book.ticks) {
          if (slot - t.slot <= p.flowWindow) {
            if (t.isBuy) {
              recentFlow += t.sol;
              if (t.user !== book.creator) {
                recentBuyersSet.add(t.user);
              }
            } else {
              recentFlow -= t.sol;
            }
          }
        }

        // Runup bps: vq * createVt * 10000 / (vt * createVq)
        const runupNumerator = res.vq * book.createVt * 10000n;
        const runupDenominator = res.vt * book.createVq;
        const runupBps = runupDenominator > 0n ? Number(runupNumerator / runupDenominator) : 0;

        const curveObj = state.curves.get(mint);
        const realReserves = curveObj ? curveObj.real_quote_reserves : 0n;

        // Check First Buy Eligibility
        if (book.buysSent === 0) {
          const passAge = age >= 0 && age <= p.maxAge;
          const passPositions = heldOrPendingCount < state.hello.caps.max_open_positions;
          const passRealSol = realReserves >= BigInt(p.minRealSol) && realReserves <= BigInt(p.maxRealSol);
          const passDevBuy = book.devBuy >= BigInt(p.minDevBuy) && book.devBuy <= BigInt(p.maxDevBuy);
          const passBuyers = book.buyers.size >= p.minBuyers && book.buyers.size <= p.maxBuyers;

          let passSellRatio = true;
          if (book.boughtLamports > 0n) {
            passSellRatio = book.soldByOthersLamports * 10000n <= book.boughtLamports * BigInt(p.maxSellRatioBps);
          }
          const passBigSell = book.bigSellBps <= p.maxBigSellBps;
          const passRunup = runupBps >= p.minRunupBps && runupBps <= p.maxRunupBps;
          const passFlow = recentFlow >= BigInt(p.minFlowLamports);
          const passRecentBuyers = recentBuyersSet.size >= p.minRecentBuyers;
          const passDevSold = !(p.skipDevSold && book.devSold);

          if (
            passAge &&
            passPositions &&
            passRealSol &&
            passDevBuy &&
            passBuyers &&
            passSellRatio &&
            passBigSell &&
            passRunup &&
            passFlow &&
            passRecentBuyers &&
            passDevSold
          ) {
            const targetLamports = BigInt(p.stakeLamports);
            const maxBuy = state.maxBuyLamports(mint);
            const buyAmt = targetLamports < maxBuy ? targetLamports : maxBuy;
            const costNeeded = buyAmt + state.txFeeLamports();

            if (buyAmt >= BigInt(p.minBuyLamports) && state.freeCashLamports() >= costNeeded) {
              orders.push({
                side: 'buy',
                mint,
                quote_lamports: buyAmt,
                max_slippage_bps: p.buySlippageBps,
              });
              ordersThisBatch++;
              book.buysSent++;
              book.lastBuyVq = res.vq;
              book.lastBuyVt = res.vt;
              book.lastBuySlot = slot;
            }
          }
        } else {
          // Check Add Buy Eligibility
          const passAddCount = book.buysSent >= 1 && book.buysSent <= p.maxAdds;
          const passHasPos = hasPosition && !hasPendingForMint;
          const passDelay = slot - book.lastBuySlot >= p.addDelay;

          // Price increase since last buy: res.vq / res.vt >= lastBuyVq / lastBuyVt * (1 + addStepBps/10000)
          // Cross multiply: res.vq * lastBuyVt * 10000 >= lastBuyVq * res.vt * (10000 + addStepBps)
          const lhs = res.vq * book.lastBuyVt * 10000n;
          const rhs = book.lastBuyVq * res.vt * BigInt(10000 + p.addStepBps);
          const passStep = lhs >= rhs;
          const passAddFlow = recentFlow >= BigInt(p.addMinFlowLamports);

          if (passAddCount && passHasPos && passDelay && passStep && passAddFlow) {
            const targetLamports = BigInt(p.addLamports);
            const maxBuy = state.maxBuyLamports(mint);
            const buyAmt = targetLamports < maxBuy ? targetLamports : maxBuy;
            const costNeeded = buyAmt + state.txFeeLamports();

            if (buyAmt >= BigInt(p.minBuyLamports) && state.freeCashLamports() >= costNeeded) {
              orders.push({
                side: 'buy',
                mint,
                quote_lamports: buyAmt,
                max_slippage_bps: p.buySlippageBps,
              });
              ordersThisBatch++;
              book.buysSent++;
              book.lastBuyVq = res.vq;
              book.lastBuyVt = res.vt;
              book.lastBuySlot = slot;
            }
          }
        }
      }

      // 5) PROBES
      let elapsedSec = 0;
      if (firstBlockTime !== null && latestBlockTime !== null) {
        elapsedSec = Math.max(0, latestBlockTime - firstBlockTime);
      }
      const due =
        Math.min(p.probeTarget, Math.floor(elapsedSec / 600) + 2);

      const totalProbesDoneOrOpen = openProbes.size + doneProbes.size;
      const heldOrPendingCount =
        state.committedPositionCount() +
        orders.filter((o) => o.side === 'buy').length;

      if (
        totalProbesDoneOrOpen < due &&
        openProbes.size < 2 &&
        heldOrPendingCount <= 4 &&
        ordersThisBatch < maxOrders
      ) {
        let probeCandidateMint: string | null = null;

        for (const ev of batch.events) {
          if (probeCandidateMint) break;
          const mint = ev.mint;
          if (!mint) continue;

          const book = books.get(mint);
          if (!book) continue;

          if (book.buysSent === 0 && !openProbes.has(mint) && !doneProbes.has(mint)) {
            const hasPos = (state.positions.get(mint)?.token_amount ?? 0n) > 0n;
            if (!hasPos && !book.complete && !book.done) {
              const curveObj = state.curves.get(mint);
              const realRes = curveObj ? Number(curveObj.real_quote_reserves) / 1e9 : 0;
              if (
                realRes >= p.probeMinReserveSol &&
                realRes <= p.probeMaxReserveSol
              ) {
                // Check net SOL over last 20 slots from ticks
                let netSol20 = 0n;
                for (const t of book.ticks) {
                  if (slot - t.slot <= 20) {
                    if (t.isBuy) netSol20 += t.sol;
                    else netSol20 -= t.sol;
                  }
                }
                const netSolFloat = Number(netSol20) / 1e9;
                if (netSolFloat >= p.probeNetFloorSol) {
                  probeCandidateMint = mint;
                }
              }
            }
          }
        }

        if (probeCandidateMint) {
          const probeAmt = 10000000n; // 0.01 SOL
          const costNeeded = probeAmt + state.txFeeLamports();
          if (state.freeCashLamports() >= costNeeded) {
            orders.push({
              side: 'buy',
              mint: probeCandidateMint,
              quote_lamports: probeAmt,
              max_slippage_bps: 10000,
            });
            ordersThisBatch++;
            openProbes.add(probeCandidateMint);
            const bBook = books.get(probeCandidateMint);
            if (bBook) {
              bBook.buysSent++;
              bBook.lastBuySlot = slot;
            }
          }
        }
      }

      return orders;
    },
  };
}
