// Sharpest-6h paper bot: filtered early-entry momentum with hard risk exits.
//
// Idea (tuned on the kit's published dev window, not copied from a baseline):
// most pump.fun coins are decided in their first few trades. Chasing a coin
// after many trades, or one a single bundled wallet pushed to several SOL,
// was consistently negative after the ~1.25%/side fees and 2-slot latency.
// The least-bad / near-breakeven cohort was coins that reached ~2 SOL of real
// reserve quickly through 2-5 distinct buyers with no single buy dominating:
// organic early demand without a whale bundle to dump on us. We buy those
// small, add once if the coin keeps absorbing, take profit fast, stop hard,
// trail runners, and time out stale positions. A late guardrail mode relaxes
// the filters only if we still need distinct round trips, and a drawdown
// brake de-risks long before the 50% guardrail.
//
// Deterministic: decisions depend only on hello/batch data. No clock, no
// randomness, no environment, no network.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;

// Entry filters (primary sleeve).
const MIN_REAL_LAMPORTS = 2_000_000_000n; // 2.0 SOL real reserve => size cap >= 0.02 SOL
const MAX_REAL_LAMPORTS = 28_000_000_000n; // beyond this the easy move is gone
const MAX_AGE_SLOTS = 160; // signal must be early in the coin's life
const MAX_TRADES_AT_ENTRY = 10;
const MIN_BUYERS = 2;
const MAX_BUYERS = 6;
const MAX_SINGLE_BUY_LAMPORTS = 2_200_000_000n; // no whale/bundle dominance
const MAX_SELL_SHARE = 0.18; // sells so far must be a small share of volume

// Sizing.
const TARGET_POSITION_LAMPORTS = 90_000_000n; // 0.09 SOL total per coin
const MIN_BUY_LAMPORTS = 15_000_000n; // above the 0.01 SOL round-trip guardrail
const BUY_SLIPPAGE_BPS = 900; // reject fills that ran >9% during latency
const SELL_SLIPPAGE_BPS = 2_500; // exits must go through

// Exits (fractions of entry price, price = virtual quote / virtual token).
const STOP_LOSS = -0.13;
const TAKE_PROFIT = 0.9;
const TRAIL_ARM = 0.4; // once peak gain >= 40%, trail ...
const TRAIL_GIVEBACK = 0.22; // ... exit on a 22% fall from peak
const MAX_HOLD_SLOTS = 700; // ~4-5 minutes
const ADD_ON_WINDOW_SLOTS = 180;
const ADD_ON_MAX_RUNUP = 0.12; // only top up if price has not run away

// Window / guardrail / drawdown management. 6h is roughly 54k slots.
const NO_NEW_ENTRIES_AFTER_SLOTS = 49_000;
const GUARDRAIL_RELAX_AFTER_SLOTS = 30_000;
const GUARDRAIL_TARGET_MINTS = 30;
const DD_HALVE = 0.1;
const DD_STOP = 0.18;

interface MintTrack {
  createdSlot: number | null;
  buyers: Set<string>;
  trades: number;
  buyVolume: bigint;
  sellVolume: bigint;
  maxSingleBuy: bigint;
  entered: boolean;
  rejected: boolean;
}

interface PositionTrack {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  spentLamports: bigint;
  addedOn: boolean;
  sellPending: boolean;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export class SharpestBot {
  private tracks = new Map<string, MintTrack>();
  private positions = new Map<string, PositionTrack>();
  private firstSlot: number | null = null;
  private peakEquity = 0;
  private roundTripped = new Set<string>();
  private boughtMints = new Set<string>();

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.firstSlot === null) this.firstSlot = batch.slot;
    const elapsed = batch.slot - this.firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    this.ingest(batch);
    this.reconcile(state, batch);

    // Equity / drawdown brake (marked at latest known reserves).
    let equity = Number(state.cash);
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equity += priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) * Number(holding.token_amount);
      else equity += Number(holding.cost_lamports);
    }
    if (equity > this.peakEquity) this.peakEquity = equity;
    const drawdown = this.peakEquity > 0 ? 1 - equity / this.peakEquity : 0;

    // 1) Exits first: they free position slots and lock in the risk rules.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const track = this.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!track || !curve || curve.complete || track.sellPending) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || track.entryPrice <= 0) continue;
      if (price > track.peakPrice) track.peakPrice = price;
      const gain = price / track.entryPrice - 1;
      const peakGain = track.peakPrice / track.entryPrice - 1;
      const held = batch.slot - track.entrySlot;
      const shouldExit =
        gain <= STOP_LOSS ||
        gain >= TAKE_PROFIT ||
        (peakGain >= TRAIL_ARM && price <= track.peakPrice * (1 - TRAIL_GIVEBACK)) ||
        held >= MAX_HOLD_SLOTS;
      if (shouldExit) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        track.sellPending = true;
      }
    }

    if (elapsed > NO_NEW_ENTRIES_AFTER_SLOTS) return orders;

    const relax = elapsed > GUARDRAIL_RELAX_AFTER_SLOTS && this.roundTripped.size + this.boughtMints.size < GUARDRAIL_TARGET_MINTS;
    if (drawdown >= DD_STOP && !relax) return orders;
    const sizeScale = drawdown >= DD_HALVE ? 2n : 1n; // halve sizes past 10% drawdown

    let free = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    let committed = state.committedPositionCount();
    const maxOpen = state.hello.caps.max_open_positions;

    // 2) One add-on per held coin, only while it is still near entry price.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const track = this.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!track || !curve || curve.complete || track.addedOn || track.sellPending) continue;
      if (batch.slot - track.entrySlot > ADD_ON_WINDOW_SLOTS) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (track.entryPrice <= 0 || price / track.entryPrice - 1 > ADD_ON_MAX_RUNUP) continue;
      const room = TARGET_POSITION_LAMPORTS / sizeScale - track.spentLamports;
      if (room < MIN_BUY_LAMPORTS) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = room < cap ? room : cap;
      if (amount < MIN_BUY_LAMPORTS || amount + txFee > free) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      track.addedOn = true;
      track.spentLamports += amount;
      free -= amount + txFee;
      void holding;
    }

    // 3) New entries, in the order this batch's events presented them.
    const seenThisBatch = new Set<string>();
    for (const event of batch.events) {
      if (orders.length >= maxOrders || committed >= maxOpen) break;
      if (event.event !== 'TradeEvent') continue;
      const mint = event.mint;
      if (seenThisBatch.has(mint)) continue;
      seenThisBatch.add(mint);
      if (state.positions.has(mint)) continue;
      const track = this.tracks.get(mint);
      const curve = state.curves.get(mint);
      if (!track || !curve || curve.complete || track.entered) continue;
      if (!this.passesFilters(track, curve.real_quote_reserves, batch.slot, relax)) continue;
      const cap = state.maxBuyLamports(mint);
      const target = TARGET_POSITION_LAMPORTS / sizeScale;
      const amount = target < cap ? target : cap;
      if (amount < MIN_BUY_LAMPORTS || amount + txFee > free) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      track.entered = true;
      this.positions.set(mint, {
        entrySlot: batch.slot,
        entryPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
        peakPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
        spentLamports: amount,
        addedOn: false,
        sellPending: false,
      });
      committed += 1;
      free -= amount + txFee;
    }

    return orders;
  }

  private passesFilters(track: MintTrack, realQuote: bigint, slot: number, relax: boolean): boolean {
    if (relax) {
      // Guardrail mode: any reasonably liquid young coin, tiny size handled by caller caps.
      return realQuote >= 1_200_000_000n && track.trades <= 60;
    }
    if (realQuote < MIN_REAL_LAMPORTS || realQuote > MAX_REAL_LAMPORTS) return false;
    if (track.createdSlot === null || slot - track.createdSlot > MAX_AGE_SLOTS) return false;
    if (track.trades > MAX_TRADES_AT_ENTRY) return false;
    if (track.buyers.size < MIN_BUYERS || track.buyers.size > MAX_BUYERS) return false;
    if (track.maxSingleBuy > MAX_SINGLE_BUY_LAMPORTS) return false;
    const total = track.buyVolume + track.sellVolume;
    if (total <= 0n) return false;
    if (Number(track.sellVolume) / Number(total) > MAX_SELL_SHARE) return false;
    return true;
  }

  private ingest(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!this.tracks.has(event.mint)) {
          this.tracks.set(event.mint, {
            createdSlot: event.slot, buyers: new Set(), trades: 0,
            buyVolume: 0n, sellVolume: 0n, maxSingleBuy: 0n, entered: false, rejected: false,
          });
        }
      } else if (event.event === 'TradeEvent') {
        let track = this.tracks.get(event.mint);
        if (!track) {
          track = {
            createdSlot: null, buyers: new Set(), trades: 0,
            buyVolume: 0n, sellVolume: 0n, maxSingleBuy: 0n, entered: false, rejected: false,
          };
          this.tracks.set(event.mint, track);
        }
        track.trades += 1;
        const amount = BigInt(event.quote_amount);
        if (event.is_buy) {
          track.buyers.add(event.user);
          track.buyVolume += amount;
          if (amount > track.maxSingleBuy) track.maxSingleBuy = amount;
        } else {
          track.sellVolume += amount;
        }
      }
    }
    // Prune stale tracks we will never enter, to bound memory on long replays.
    if (this.tracks.size > 4000) {
      for (const [mint, track] of this.tracks) {
        if (!track.entered && track.createdSlot !== null && batch.slot - track.createdSlot > 5000) {
          this.tracks.delete(mint);
        }
      }
    }
  }

  private reconcile(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'buy' && BigInt(fill.quote_lamports) >= LAMPORTS / 100n) {
        this.boughtMints.add(fill.mint);
      }
      if (fill.status === 'filled' && fill.side === 'sell' && this.boughtMints.has(fill.mint)) {
        this.roundTripped.add(fill.mint);
      }
      if (fill.status !== 'filled' && fill.side === 'buy') {
        // A rejected/failed buy frees the coin only if we hold nothing in it;
        // keep it marked entered to avoid churn on a coin that ran away.
        const track = this.positions.get(fill.mint);
        if (track && !state.positions.has(fill.mint)) this.positions.delete(fill.mint);
      }
      if (fill.side === 'sell') {
        const track = this.positions.get(fill.mint);
        if (track) track.sellPending = false;
        if (fill.status === 'filled' && !state.positions.has(fill.mint)) this.positions.delete(fill.mint);
      }
    }
    // Correct entry price from actual cost once a position is on the books.
    for (const [mint, holding] of state.positions) {
      const track = this.positions.get(mint);
      if (track && holding.token_amount > 0n && track.spentLamports > 0n) {
        const implied = Number(holding.cost_lamports) / Number(holding.token_amount);
        if (implied > 0) {
          track.entryPrice = implied;
          if (track.peakPrice < implied) track.peakPrice = implied;
        }
      }
    }
  }
}
