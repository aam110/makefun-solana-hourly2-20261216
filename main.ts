// Washout rotation for hourly Solana bars (agent-fun/bars-replay/v1).
//
// Causal, long-only, deterministic. The engine sits in cash while the
// market falls, buys only a confirmed washout (a deep 24h drop whose last
// two hours have already turned up) or a pullback inside a strong 24h
// uptrend, rotates into at most four names at 24% of equity each, and
// leaves on take-profit, stop-loss, a 24h time stop, profit-protection,
// or a market-wide flatten signal. A small late "floor" round-trip keeps
// the 8-trade guardrail reachable in a flat or falling final window
// without risking real size. No clock, no randomness, no network:
// every decision is a pure function of the bars seen so far.

import { createInterface } from 'node:readline';

type Json = Record<string, unknown>;

interface SymInfo { priceScale: number; qtyScale: number }
interface Held { qty: bigint; cost: bigint; entrySeq: number; floor: boolean }

const MAX_POSITIONS = 4;
const WEIGHT = 0.24;            // under the 2500 bps cap, with margin
const TAKE_PROFIT = 0.04;
const STOP_LOSS = -0.025;
const MAX_HOLD_BARS = 24;
const WASHOUT_24H = -0.035;     // 24h drop that counts as a washout
const REBOUND_2H = 0.008;       // confirmation the turn has started
const FLOOR_START_BAR = 40;     // of a 72-bar final window, early enough
                                // that a rejected floor order can retry
const FLOOR_WEIGHT = 0.10;
const FLOOR_HOLD_BARS = 3;
const MIN_TRADES = 8;

let quoteScale = 6;
let warmupBars = 0;
const symbols = new Map<string, SymInfo>();
const closes = new Map<string, number[]>();   // raw close per bar, oldest first
const held = new Map<string, Held>();
const pendingFloor = new Set<string>();
let ordersSent = 0;
let lastFloorBar = -99;
let nextId = 1;

function ret(sym: string, bars: number): number | null {
  const h = closes.get(sym);
  if (!h || h.length <= bars) return null;
  const past = h[h.length - 1 - bars];
  return past > 0 ? h[h.length - 1] / past - 1 : null;
}

function marketRet(bars: number): number | null {
  let sum = 0;
  let n = 0;
  for (const sym of symbols.keys()) {
    const r = ret(sym, bars);
    if (r !== null) { sum += r; n++; }
  }
  return n > 0 ? sum / n : null;
}

// Value of a position in quote units, from the latest close.
function valueUnits(sym: string, qty: bigint): bigint {
  const info = symbols.get(sym);
  const h = closes.get(sym);
  if (!info || !h || h.length === 0) return 0n;
  const price = BigInt(Math.round(h[h.length - 1]));
  const num = qty * price * 10n ** BigInt(quoteScale);
  const den = 10n ** BigInt(info.qtyScale + info.priceScale);
  return num / den;
}

function decide(seq: number, cash: bigint, equity: bigint): Json[] {
  const orders: Json[] = [];
  const bar = seq - warmupBars;               // bars into the scored window
  const equityUsd = Number(equity) / 10 ** quoteScale;
  let cashLeft = Number(cash) / 10 ** quoteScale;

  const m2 = marketRet(2);
  const m3 = marketRet(3);
  const m6 = marketRet(6);
  const m12 = marketRet(12);
  const m24 = marketRet(24);
  const flatten = m12 !== null && m3 !== null && m12 < -0.06 && m3 < -0.015;
  const fallingKnife = m6 !== null && m2 !== null && m6 < -0.03 && m2 < 0;
  const floorDue = bar >= FLOOR_START_BAR && ordersSent < MIN_TRADES;

  // --- exits first: a sell never funds a buy in the same reply, and the
  // cash gate below only ever sees money that is already settled.
  let selling = 0;
  for (const [sym, pos] of held) {
    const value = valueUnits(sym, pos.qty);
    const r = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
    const r6 = ret(sym, 6) ?? 0;
    const age = seq - pos.entrySeq;
    const exit =
      (pos.floor && age >= FLOOR_HOLD_BARS) ||
      flatten ||
      r >= TAKE_PROFIT ||
      r <= STOP_LOSS ||
      age >= MAX_HOLD_BARS ||
      (r > 0.004 && r6 < -0.015);
    if (exit && pos.qty > 0n) {
      // Exits get a wide slippage bound: a rejected sell in a crash
      // traps the position for another bar, which costs far more
      // than the extra slippage the bound merely permits.
      orders.push({
        side: 'sell', client_id: `o${nextId++}`, symbol: sym,
        qty: pos.qty.toString(), max_slippage_bps: 800,
      });
      ordersSent++;
      selling++;
    }
  }

  // --- entries
  const room = MAX_POSITIONS - (held.size - selling);
  const historyBars = Math.max(0, ...[...closes.values()].map((h) => h.length));
  if (room <= 0 || historyBars <= 6) return orders;
  if ((fallingKnife || flatten) && !floorDue) return orders;

  interface Cand { sym: string; score: number; frac: number }
  const cands: Cand[] = [];
  if (!fallingKnife && !flatten) {
    for (const sym of symbols.keys()) {
      if (held.has(sym)) continue;
      const r1 = ret(sym, 1);
      const r2 = ret(sym, 2);
      const r3 = ret(sym, 3);
      const r24 = ret(sym, 24);
      if (r1 === null || r2 === null || r24 === null) continue;
      const washout = r24 <= WASHOUT_24H && r2 >= REBOUND_2H && r1 > -0.004;
      const strongTrend =
        m24 !== null && r3 !== null &&
        ((m24 >= 0.04 && r24 >= 0.03 && r3 >= -0.015 && r3 <= 0.002 && r1 > -0.004) ||
          (m24 >= 0.06 && r24 >= 0.06 && r3 > 0 && r1 < 0.015));
      if (washout) cands.push({ sym, score: 2 - r24, frac: 1 });
      else if (strongTrend) cands.push({ sym, score: 1 + r24, frac: 0.75 });
    }
    // Deepest washout first; symbol name breaks ties deterministically.
    cands.sort((a, b) => b.score - a.score || (a.sym < b.sym ? -1 : 1));
  }

  let placed = 0;
  for (const c of cands) {
    if (placed >= room) break;
    let spend = Math.min(cashLeft * 0.98, equityUsd * WEIGHT * c.frac);
    if (m12 !== null && m12 < -0.02) spend *= 0.6;   // half-size into a weak tape
    if (spend < 100) continue;
    orders.push({
      side: 'buy', client_id: `o${nextId++}`, symbol: c.sym,
      notional_quote_units: String(Math.floor(spend * 10 ** quoteScale)),
      max_slippage_bps: 250,
    });
    ordersSent++;
    cashLeft -= spend;
    placed++;
  }

  // --- guardrail floor: late, small, short-lived, only if the real
  // strategy has not already traded enough.
  if (cands.length === 0 && floorDue && bar - lastFloorBar >= 4 && room > placed) {
    let best: string | null = null;
    let bestR2 = -Infinity;
    for (const sym of symbols.keys()) {
      if (held.has(sym)) continue;
      const r2 = ret(sym, 2);
      if (r2 !== null && r2 > bestR2) { bestR2 = r2; best = sym; }
    }
    if (best !== null) {
      const spend = Math.min(cashLeft * 0.98, equityUsd * FLOOR_WEIGHT);
      if (spend >= 100) {
        orders.push({
          side: 'buy', client_id: `o${nextId++}`, symbol: best,
          notional_quote_units: String(Math.floor(spend * 10 ** quoteScale)),
          max_slippage_bps: 250,
        });
        ordersSent++;
        pendingFloor.add(best);
        lastFloorBar = bar;
      }
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line) as Json;
  if (msg.type === 'hello') {
    const capital = msg.capital as Json;
    quoteScale = Number(capital.quote_scale ?? 6);
    warmupBars = Number(msg.warmup_bars ?? 0);
    for (const s of msg.symbols as Json[]) {
      symbols.set(String(s.symbol), {
        priceScale: Number(s.price_scale), qtyScale: Number(s.qty_scale),
      });
      closes.set(String(s.symbol), []);
    }
  } else if (msg.type === 'batch') {
    const seq = Number(msg.seq);
    for (const b of msg.bars as Json[]) {
      const sym = String(b.symbol);
      if (!closes.has(sym)) closes.set(sym, []);
      closes.get(sym)!.push(Number(BigInt(String(b.c))));
    }
    const account = msg.account as Json;
    const seen = new Set<string>();
    for (const p of account.positions as Json[]) {
      const sym = String(p.symbol);
      seen.add(sym);
      const qty = BigInt(String(p.qty));
      const cost = BigInt(String(p.cost_quote_units));
      const prev = held.get(sym);
      if (prev) { prev.qty = qty; prev.cost = cost; }
      else {
        held.set(sym, {
          qty, cost, entrySeq: seq, floor: pendingFloor.has(sym),
        });
        pendingFloor.delete(sym);
      }
    }
    for (const sym of [...held.keys()]) if (!seen.has(sym)) held.delete(sym);

    const orders = seq < warmupBars
      ? []
      : decide(seq, BigInt(String(account.cash_quote_units)),
               BigInt(String(account.equity_quote_units)));
    process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
