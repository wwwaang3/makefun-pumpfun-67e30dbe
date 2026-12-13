import type {
  BPS,
  Batch,
  Bot,
  BotState,
  Mark,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

const BPS_BI = 10_000n;
const FEE_BPS_BI = 125n;
const LAMPORTS_PER_SOL = 1_000_000_000;
const INIT_REAL_TOKEN_RESERVES = 793_100_000_000_000;
const FINAL_WINDOW_SEC = 21_600;
const MIN_ORDER_LAMPORTS = 11_000_000n;

/**
 * Configuration parameters for the Mid-Life Dispersion & Liquidity Confirmation (S10) strategy.
 */
export interface StrategyConfig {
  minAgeSlots: number;
  maxAgeSlots: number;
  minRealQuoteSol: number;
  maxRealQuoteSol: number;
  minScore: number;
  wCumTrades: number;
  targetFracPerPos: number;
  maxTotalExposureFrac: number;
  maxTranches: number;
  highConvScore: number;
  highConvFracPerPos: number;
  highConvMaxTranches: number;
  driftLo: number;
  driftHi: number;
  takeProfitRoi: number;
  stopLossRoi: number;
  trailArmRoi: number;
  trailDropPct: number;
  maxHoldSlots: number;
  staleIdleSlots: number;
  staleMinHoldSlots: number;
  cooldownSlots: number;
  paceTargetMints: number;
  reserveCapSafetyBps: bigint;
}

/**
 * Default parameters calibrated via Train-only 2-fold CV and parameter-plateau analysis.
 */
export const DEFAULT_CONFIG: StrategyConfig = {
  minAgeSlots: 40,
  maxAgeSlots: 400,
  minRealQuoteSol: 24,
  maxRealQuoteSol: 60,
  minScore: 4.5,
  wCumTrades: 0.8,
  targetFracPerPos: 0.25,
  maxTotalExposureFrac: 0.88,
  maxTranches: 3,
  highConvScore: 5.2,
  highConvFracPerPos: 0.28,
  highConvMaxTranches: 4,
  driftLo: -0.05,
  driftHi: 0.06,
  takeProfitRoi: 0.60,
  stopLossRoi: 0.35,
  trailArmRoi: 0.35,
  trailDropPct: 0.14,
  maxHoldSlots: 160,
  staleIdleSlots: 100,
  staleMinHoldSlots: 40,
  cooldownSlots: 80,
  paceTargetMints: 24,
  reserveCapSafetyBps: 9_700n,
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  price: number;
}

interface MintTrack {
  createSlot: number;
  creator: Pubkey | null;
  initRealTokens: number;
  athPrice: number;
  devSoldSlot: number;
  lastTradeSlot: number;
  lastPrice: number;
  cumVolSol: number;
  cumTrades: number;
  buyCountByUser: Map<Pubkey, number>;
  balances: Map<Pubkey, number>;
  ticks: Tick[];
  coolUntilSlot: number;
  offsetQuoteLamports: bigint;
}

interface ActivePosition {
  regime: 'main' | 'pace';
  openedSlot: number;
  entryPrice: number;
  tranches: number;
  maxTranches: number;
  lastTrancheSlot: number;
  targetSol: number;
  spentSol: number;
  peakRoi: number;
  exiting: boolean;
}

function clip(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

/**
 * Estimates net SOL lamports returned after curve sale, 1.25% swap fee, and priority fee.
 */
function estimateCloseLamports(
  tokens: bigint,
  vq: bigint,
  vt: bigint,
  rq: bigint,
  txFee: bigint,
): bigint {
  if (tokens <= 0n || vt + tokens <= 0n) return 0n;
  let grossQuote = (tokens * vq) / (vt + tokens);
  if (grossQuote > rq) grossQuote = rq;
  const curveFee = (grossQuote * FEE_BPS_BI + BPS_BI - 1n) / BPS_BI;
  const net = grossQuote - curveFee - txFee;
  return net > 0n ? net : 0n;
}

function getOrCreateMint(mints: Map<Pubkey, MintTrack>, mint: Pubkey): MintTrack {
  let track = mints.get(mint);
  if (!track) {
    track = {
      createSlot: -1,
      creator: null,
      initRealTokens: INIT_REAL_TOKEN_RESERVES,
      athPrice: 0,
      devSoldSlot: -1_000_000_000,
      lastTradeSlot: -1,
      lastPrice: 0,
      cumVolSol: 0,
      cumTrades: 0,
      buyCountByUser: new Map(),
      balances: new Map(),
      ticks: [],
      coolUntilSlot: -1,
      offsetQuoteLamports: 0n,
    };
    mints.set(mint, track);
  }
  return track;
}

function hasPendingOrder(st: BotState, mint: Pubkey, side?: 'buy' | 'sell'): boolean {
  for (const po of st.pending.values()) {
    if (po.order.mint === mint && (!side || po.order.side === side)) return true;
  }
  return false;
}

/**
 * Computes conservative per-order cap strictly below the 100 bps real-reserve constraint.
 */
function safeOrderCapLamports(
  st: BotState,
  mints: Map<Pubkey, MintTrack>,
  mint: Pubkey,
  safetyBps: bigint,
  mark?: Mark,
): bigint {
  const cv = st.curves.get(mint);
  if (!cv || cv.complete) return 0n;
  let rq = mark ? BigInt(mark.real_quote_reserves) : cv.real_quote_reserves;
  if (!mark) {
    const off = mints.get(mint)?.offsetQuoteLamports ?? 0n;
    if (off < 0n) rq = rq > -off ? rq + off : 0n;
  }
  const rawCap = (rq * BigInt(st.hello.caps.max_order_bps_of_real_reserve)) / BPS_BI;
  return (rawCap * safetyBps) / BPS_BI;
}

/**
 * Computes the causal 10-feature Mid-Life Dispersion & Liquidity Score (S10) at slot `now`.
 */
function scoreMidLifeCandidate(
  m: MintTrack,
  realTokens: bigint,
  realQuoteSol: number,
  now: number,
  wCumTrades: number,
): number | null {
  let net30 = 0;
  let net300 = 0;
  let high300 = 0;
  let price10Ago = m.lastPrice;
  let price30Ago = m.lastPrice;
  let numBuys10 = 0;

  for (let i = m.ticks.length - 1; i >= 0 && m.ticks[i].slot >= now - 300; i--) {
    const t = m.ticks[i];
    if (t.price > high300) high300 = t.price;
    const signedSol = t.buy ? t.sol : -t.sol;
    net300 += signedSol;
    if (t.slot >= now - 30) {
      net30 += signedSol;
      price30Ago = t.price;
    }
    if (t.slot >= now - 10) {
      price10Ago = t.price;
      if (t.buy) numBuys10++;
    }
  }
  if (numBuys10 < 1 || net300 <= 0) return null;

  const circulating = Math.max(1, m.initRealTokens - Number(realTokens));
  const heldSorted = [...m.balances.values()].sort((a, b) => b - a);
  let top10Tokens = 0;
  const topN = Math.min(10, heldSorted.length);
  for (let i = 0; i < topN; i++) top10Tokens += heldSorted[i];
  const top10Held = top10Tokens / circulating;

  let repeatBuyers = 0;
  for (const cnt of m.buyCountByUser.values()) {
    if (cnt >= 2) repeatBuyers++;
  }
  const cumBuyers = m.buyCountByUser.size;
  const repeatRatio = cumBuyers > 0 ? repeatBuyers / cumBuyers : 1;
  const turnover = Math.min(12, m.cumVolSol / Math.max(realQuoteSol, 1));
  const athDrawdown = m.athPrice > 0 ? 1 - m.lastPrice / m.athPrice : 0;
  const dd300 = high300 > 0 ? 1 - m.lastPrice / high300 : 0;
  const ret10 = price10Ago > 0 ? m.lastPrice / price10Ago - 1 : 0;
  const ret30 = price30Ago > 0 ? m.lastPrice / price30Ago - 1 : 0;

  return (
    2.3 * clip((Math.log1p(cumBuyers) - 4.3) / 0.9, -2.5, 2.5) -
    2.7 * clip((repeatRatio - 0.13) / 0.10, -2.0, 2.5) -
    1.8 * clip((top10Held - 0.67) / 0.25, -2.5, 2.0) -
    1.4 * clip((athDrawdown - 0.16) / 0.15, -1.5, 2.5) -
    1.1 * clip((dd300 - 0.15) / 0.15, -1.5, 2.5) -
    0.7 * clip(ret10 / 0.10, -2.0, 2.5) +
    0.8 * clip(ret30 / 0.25, -2.0, 2.5) +
    1.0 * clip(net30 / 5.0, -2.0, 2.5) +
    0.5 * clip((turnover - 4.0) / 3.0, -1.5, 2.5) +
    wCumTrades * clip((Math.log1p(m.cumTrades) - 4.7) / 0.8, -2.0, 2.0)
  );
}

/**
 * Instantiates the stateful deterministic pump.fun replay trading bot.
 */
export function createStrategy(cfg: StrategyConfig = DEFAULT_CONFIG): Bot {
  const mints = new Map<Pubkey, MintTrack>();
  const active = new Map<Pubkey, ActivePosition>();
  const tradedMints = new Set<Pubkey>();
  let firstTimeSec: number | null = null;
  let lastTimeSec: number | null = null;
  let hwmSol = 10;

  return {
    onBatch(st: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const txFee = st.txFeeLamports();
      const maxBatchOrders = st.hello.caps.max_orders_per_batch;

      // 1. Reconcile fills and pending states deterministically.
      for (const f of batch.fills) {
        if (f.status === 'filled') {
          tradedMints.add(f.mint);
          const track = mints.get(f.mint);
          if (track) {
            const q = BigInt(f.quote_lamports);
            const fee = BigInt(f.fee_lamports);
            if (f.side === 'buy') {
              track.offsetQuoteLamports += q > fee ? q - fee : 0n;
            } else {
              track.offsetQuoteLamports -= q + fee;
            }
          }
        }
        if (f.side === 'sell') {
          const ap = active.get(f.mint);
          if (ap) {
            ap.exiting = false;
            if (!st.positions.has(f.mint)) {
              getOrCreateMint(mints, f.mint).coolUntilSlot = now + cfg.cooldownSlots;
              active.delete(f.mint);
            }
          }
        } else if (f.status !== 'filled' && !st.positions.has(f.mint) && !hasPendingOrder(st, f.mint)) {
          active.delete(f.mint);
        }
      }
      for (const mint of [...active.keys()]) {
        if (!st.positions.has(mint) && !hasPendingOrder(st, mint)) {
          getOrCreateMint(mints, mint).coolUntilSlot = now + cfg.cooldownSlots;
          active.delete(mint);
        }
      }

      // 2. Update causal order-flow and holder-dispersion statistics from batch events.
      const touched: Pubkey[] = [];
      const touchedSet = new Set<Pubkey>();
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (firstTimeSec === null) firstTimeSec = ev.block_time;
          if (lastTimeSec === null || ev.block_time > lastTimeSec) lastTimeSec = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          const m = getOrCreateMint(mints, ev.mint);
          m.createSlot = ev.slot;
          m.creator = ev.creator;
          m.initRealTokens = Number(ev.real_token_reserves);
          const vt = Number(ev.virtual_token_reserves);
          if (vt > 0) {
            m.lastPrice = Number(ev.virtual_quote_reserves) / vt;
            m.athPrice = m.lastPrice;
          }
        } else if (ev.event === 'TradeEvent') {
          const m = getOrCreateMint(mints, ev.mint);
          const sol = Number(ev.quote_amount) / LAMPORTS_PER_SOL;
          const tok = Number(ev.token_amount);
          const vt = Number(ev.virtual_token_reserves);
          const price = vt > 0 ? Number(ev.virtual_quote_reserves) / vt : m.lastPrice;
          m.lastPrice = price;
          if (price > m.athPrice) m.athPrice = price;
          m.lastTradeSlot = ev.slot;
          m.cumVolSol += sol;
          m.cumTrades++;
          if (!m.creator) m.creator = ev.creator;
          if (ev.user === m.creator && !ev.is_buy) m.devSoldSlot = ev.slot;

          if (ev.is_buy) {
            if (ev.user !== m.creator) {
              m.buyCountByUser.set(ev.user, (m.buyCountByUser.get(ev.user) ?? 0) + 1);
            }
            m.balances.set(ev.user, (m.balances.get(ev.user) ?? 0) + tok);
          } else {
            const nextBal = (m.balances.get(ev.user) ?? 0) - tok;
            if (nextBal > 0) m.balances.set(ev.user, nextBal);
            else m.balances.delete(ev.user);
          }

          m.ticks.push({ slot: ev.slot, buy: ev.is_buy, sol, price });
          if (!touchedSet.has(ev.mint)) {
            touchedSet.add(ev.mint);
            touched.push(ev.mint);
          }
        }
      }
      for (const mint of touched) {
        const m = mints.get(mint)!;
        let drop = 0;
        while (drop < m.ticks.length && m.ticks[drop].slot < now - 350) drop++;
        if (drop > 32) m.ticks.splice(0, drop);
      }

      // 3. Mark-to-market equity and drawdown governor.
      const marks = new Map<Pubkey, Mark>();
      for (const mk of batch.marks) marks.set(mk.mint, mk);

      let equityLamports = st.cash;
      let deployedSol = 0;
      const heldMints = [...st.positions.keys()].sort();
      for (const mint of heldMints) {
        const pos = st.positions.get(mint)!;
        deployedSol += Number(pos.cost_lamports) / LAMPORTS_PER_SOL;
        const mk = marks.get(mint);
        const cv = st.curves.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : cv?.virtual_quote_reserves ?? 0n;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : cv?.virtual_token_reserves ?? 0n;
        const rq = mk ? BigInt(mk.real_quote_reserves) : cv?.real_quote_reserves ?? 0n;
        equityLamports += estimateCloseLamports(pos.token_amount, vq, vt, rq, txFee);
      }
      const equitySol = Number(equityLamports) / LAMPORTS_PER_SOL;
      if (equitySol > hwmSol) hwmSol = equitySol;
      const dd = hwmSol > 0 ? 1 - equitySol / hwmSol : 0;
      const ddScale = dd <= 0.12 ? 1 : dd >= 0.28 ? 0.40 : 1 - ((dd - 0.12) / 0.16) * 0.60;
      const orders: OrderInput[] = [];

      // 4. Manage exits: hard stop, take profit, high-water trailing stop, time decay, stale rotation.
      for (const mint of heldMints) {
        if (orders.length >= maxBatchOrders) break;
        const pos = st.positions.get(mint)!;
        const cv = st.curves.get(mint);
        if (!cv || cv.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : cv.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : cv.virtual_token_reserves;
        const rq = mk ? BigInt(mk.real_quote_reserves) : cv.real_quote_reserves;
        const closeVal = Number(estimateCloseLamports(pos.token_amount, vq, vt, rq, txFee));
        const cost = Number(pos.cost_lamports);
        const roi = cost > 0 ? closeVal / cost - 1 : 0;

        const m = getOrCreateMint(mints, mint);
        let ap = active.get(mint);
        if (!ap) {
          ap = {
            regime: 'main',
            openedSlot: now,
            entryPrice: m.lastPrice,
            tranches: 1,
            maxTranches: cfg.maxTranches,
            lastTrancheSlot: now,
            targetSol: cost / LAMPORTS_PER_SOL,
            spentSol: cost / LAMPORTS_PER_SOL,
            peakRoi: roi,
            exiting: false,
          };
          active.set(mint, ap);
        }
        if (roi > ap.peakRoi) ap.peakRoi = roi;
        if (ap.exiting || hasPendingOrder(st, mint, 'sell')) continue;

        const holdSlots = now - ap.openedSlot;
        const shouldExit =
          (ap.regime === 'pace' && holdSlots >= 2) ||
          roi <= -cfg.stopLossRoi ||
          roi >= cfg.takeProfitRoi ||
          (ap.peakRoi >= cfg.trailArmRoi && roi <= ap.peakRoi - cfg.trailDropPct) ||
          holdSlots >= cfg.maxHoldSlots ||
          (now - m.lastTradeSlot >= cfg.staleIdleSlots && holdSlots >= cfg.staleMinHoldSlots);

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10_000 satisfies typeof BPS | number,
          });
          ap.exiting = true;
        }
      }

      // 5. Staged follow-on tranches for active positions while entry thesis holds.
      let freeCash = st.freeCashLamports() - txFee * BigInt(orders.length);
      for (const mint of heldMints) {
        if (orders.length >= maxBatchOrders) break;
        const ap = active.get(mint);
        if (!ap || ap.regime !== 'main' || ap.exiting || hasPendingOrder(st, mint)) continue;
        if (ap.tranches >= ap.maxTranches || ap.spentSol >= ap.targetSol - 0.01 || now - ap.lastTrancheSlot < 1) {
          continue;
        }
        const m = getOrCreateMint(mints, mint);
        if (m.lastPrice <= 0 || now - m.devSoldSlot <= 5) continue;
        const drift = m.lastPrice / ap.entryPrice - 1;
        if (drift > cfg.driftHi || drift < cfg.driftLo) continue;

        const maxCap = safeOrderCapLamports(st, mints, mint, cfg.reserveCapSafetyBps, marks.get(mint));
        let amt = BigInt(Math.floor(Math.max(0, ap.targetSol - ap.spentSol) * LAMPORTS_PER_SOL));
        if (amt > maxCap) amt = maxCap;
        if (amt > freeCash - txFee) amt = freeCash - txFee;
        if (amt < MIN_ORDER_LAMPORTS) continue;

        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amt,
          max_slippage_bps: 2_500,
        });
        freeCash -= amt + txFee;
        ap.tranches++;
        ap.lastTrancheSlot = now;
        const spent = Number(amt) / LAMPORTS_PER_SOL;
        ap.spentSol += spent;
        deployedSol += spent;
      }

      // 6. Round-trip diversity pace guard across the 6-hour competition window.
      let paceNeeded = false;
      if (firstTimeSec !== null && lastTimeSec !== null && cfg.paceTargetMints > 0) {
        const elapsed = Math.max(0, lastTimeSec - firstTimeSec);
        const expectedMints = Math.ceil(
          (cfg.paceTargetMints * Math.min(elapsed, FINAL_WINDOW_SEC)) / FINAL_WINDOW_SEC,
        );
        if (tradedMints.size < expectedMints) paceNeeded = true;
      }

      // 7. Score fresh mid-life candidates and allocate scarce open-position slots.
      let slotsLeft = st.hello.caps.max_open_positions - st.committedPositionCount();
      const candidates: { mint: Pubkey; score: number; regime: 'main' | 'pace' }[] = [];
      for (const mint of touched) {
        if (st.positions.has(mint) || active.has(mint) || hasPendingOrder(st, mint)) continue;
        const cv = st.curves.get(mint);
        if (!cv || cv.complete) continue;
        const m = getOrCreateMint(mints, mint);
        const realQuoteSol = Number(cv.real_quote_reserves) / LAMPORTS_PER_SOL;
        const age = m.createSlot >= 0 ? now - m.createSlot : 999_999;

        let mainMatched = false;
        if (
          age >= cfg.minAgeSlots &&
          age <= cfg.maxAgeSlots &&
          realQuoteSol >= cfg.minRealQuoteSol &&
          realQuoteSol <= cfg.maxRealQuoteSol &&
          now >= m.coolUntilSlot &&
          now - m.devSoldSlot > 5
        ) {
          const score = scoreMidLifeCandidate(
            m,
            cv.real_token_reserves,
            realQuoteSol,
            now,
            cfg.wCumTrades,
          );
          if (score !== null && score >= cfg.minScore) {
            mainMatched = true;
            candidates.push({ mint, score, regime: 'main' });
          }
        }

        if (
          !mainMatched &&
          paceNeeded &&
          !tradedMints.has(mint) &&
          realQuoteSol >= 5 &&
          m.buyCountByUser.size >= 12 &&
          now - m.devSoldSlot > 10
        ) {
          candidates.push({ mint, score: -999, regime: 'pace' });
        }
      }

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

      for (const cand of candidates) {
        if (orders.length >= maxBatchOrders || slotsLeft <= 0) break;
        if (cand.regime === 'pace' && slotsLeft < 2) continue;
        if (cand.regime === 'main' && deployedSol >= equitySol * cfg.maxTotalExposureFrac) continue;

        const isHi = cand.score >= cfg.highConvScore;
        const tf = isHi ? cfg.highConvFracPerPos : cfg.targetFracPerPos;
        const maxTr = cand.regime === 'pace' ? 1 : isHi ? cfg.highConvMaxTranches : cfg.maxTranches;
        const targetSol =
          cand.regime === 'pace'
            ? 0.0115
            : Math.min(equitySol * tf * ddScale, equitySol * cfg.maxTotalExposureFrac - deployedSol);
        const maxCap = safeOrderCapLamports(st, mints, cand.mint, cfg.reserveCapSafetyBps, marks.get(cand.mint));
        let amt = BigInt(Math.floor(targetSol * LAMPORTS_PER_SOL));
        if (amt > maxCap) amt = maxCap;
        if (amt > freeCash - txFee) amt = freeCash - txFee;
        if (amt < MIN_ORDER_LAMPORTS) continue;

        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: amt,
          max_slippage_bps: 2_500,
        });
        freeCash -= amt + txFee;
        slotsLeft--;
        const spent = Number(amt) / LAMPORTS_PER_SOL;
        deployedSol += spent;
        active.set(cand.mint, {
          regime: cand.regime,
          openedSlot: now,
          entryPrice: getOrCreateMint(mints, cand.mint).lastPrice,
          tranches: 1,
          maxTranches: maxTr,
          lastTrancheSlot: now,
          targetSol,
          spentSol: spent,
          peakRoi: 0,
          exiting: false,
        });
      }

      return orders;
    },
  };
}
