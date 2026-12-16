// Kestrel Tidepool Rotation — paper-only bot for agent-fun/bars-replay/v1.
// Hourly Solana bars, 72h forward window, long-only, no leverage.
// Idea: seed a liquid core on the first bar so an uptrend is not missed while
// history is still thin, then rotate every few bars toward the names whose
// short momentum, trend slope and dip-recovery agree, with the total gross
// exposure set by market breadth. Stops and a trailing exit run every bar.
import { createInterface } from 'node:readline';

type SymInfo = { symbol: string; priceScale: number; qtyScale: number };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const CORE_PREFERENCE = ['SOL', 'JITOSOL', 'WETH', 'RAY', 'WIF', 'POPCAT', 'FARTCOIN'];
const MAX_WEIGHT = 0.24;       // per-symbol target ceiling (harness cap is 25%)
const REBALANCE_EVERY = 6;     // bars between rotations (fee drag matters)
const BAND = 0.045;            // ignore target drift smaller than this share of equity
const STOP_LOSS = -0.045;      // from average cost
const TRAIL_ARM = 0.02;        // profit needed before trailing exit arms
const TRAIL_DROP = 0.03;       // fall from peak that triggers the trailing exit
const COOLDOWN_BARS = 6;       // no re-entry after a stop for this many bars

const symbols = new Map<string, SymInfo>();
const closes = new Map<string, number[]>();
const peaks = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let quoteScale = 6;
let warmupBars = 0;
let orderSeq = 0;
let seeded = false;

function scaledFloat(raw: unknown, scale: number): number {
  // Integer decimal string at a fixed scale -> float, without bigint overflow.
  const s = String(raw ?? '0');
  if (!/^\d+$/.test(s)) return 0;
  const padded = s.padStart(scale + 1, '0');
  const whole = scale === 0 ? padded : padded.slice(0, -scale);
  const frac = scale === 0 ? '' : '.' + padded.slice(-scale);
  const v = Number(whole + frac);
  return Number.isFinite(v) ? v : 0;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function ret(hist: number[], bars: number): number {
  if (hist.length <= bars) return 0;
  const a = hist[hist.length - 1 - bars];
  const b = hist[hist.length - 1];
  return a > 0 ? b / a - 1 : 0;
}

function ema(hist: number[], span: number): number {
  if (hist.length === 0) return 0;
  const k = 2 / (span + 1);
  let e = hist[0];
  for (let i = 1; i < hist.length; i++) e += k * (hist[i] - e);
  return e;
}

function volatility(hist: number[]): number {
  const n = Math.min(hist.length - 1, 12);
  if (n < 2) return 0.01;
  const rs: number[] = [];
  for (let i = hist.length - n; i < hist.length; i++) {
    if (hist[i - 1] > 0) rs.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rs.length < 2) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const varSum = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return Math.max(0.002, Math.sqrt(varSum / rs.length));
}

// Composite score: multi-horizon momentum scaled by volatility, a trend-slope
// term, and a mean-reversion bonus for a sharp dip inside a still-rising
// 12h trend (buy the pullback, not the falling knife).
function scoreOf(symbol: string): number {
  const hist = closes.get(symbol) ?? [];
  if (hist.length < 4) return -Infinity;
  const vol = volatility(hist);
  const mom = (0.5 * ret(hist, 3) + 0.35 * ret(hist, 6) + 0.15 * ret(hist, 12)) / (vol * 3);
  const fast = ema(hist.slice(-14), 5);
  const slow = ema(hist.slice(-14), 12);
  const slope = slow > 0 ? clamp((fast / slow - 1) / (vol * 2), -2, 2) : 0;
  const dip3 = ret(hist, 3);
  const trend12 = ret(hist, 12);
  const dipBonus = dip3 < -0.03 && trend12 > 0 ? clamp(-dip3 * 8, 0, 0.9) : 0;
  const crashPenalty = dip3 < -0.09 && trend12 < 0 ? 1.2 : 0;
  return mom + 0.45 * slope + dipBonus - crashPenalty;
}

type Holding = { qty: bigint; costUsd: number; valueUsd: number };

function decide(msg: any): Order[] {
  const seq: number = Number(msg.seq ?? 0);
  const orders: Order[] = [];
  const account = msg.account ?? {};
  const cashUsd = scaledFloat(account.cash_quote_units, quoteScale);
  const equityUsd = scaledFloat(account.equity_quote_units, quoteScale);
  if (!(equityUsd > 0)) return orders;

  const held = new Map<string, Holding>();
  for (const p of Array.isArray(account.positions) ? account.positions : []) {
    const info = symbols.get(p.symbol);
    if (!info) continue;
    const hist = closes.get(p.symbol) ?? [];
    const last = hist.length ? hist[hist.length - 1] : 0;
    let qty = 0n;
    try { qty = BigInt(String(p.qty ?? '0')); } catch { qty = 0n; }
    if (qty <= 0n) continue;
    const qtyUnits = scaledFloat(p.qty, info.qtyScale);
    held.set(p.symbol, {
      qty,
      costUsd: scaledFloat(p.cost_quote_units, quoteScale),
      valueUsd: qtyUnits * last,
    });
    if (last > 0) peaks.set(p.symbol, Math.max(peaks.get(p.symbol) ?? last, last));
  }
  for (const s of [...peaks.keys()]) if (!held.has(s)) peaks.delete(s);

  const sellAll = (symbol: string, slip: number) => {
    const h = held.get(symbol);
    if (!h || h.qty <= 0n) return;
    orders.push({ side: 'sell', client_id: `k${++orderSeq}`, symbol, qty: h.qty.toString(), max_slippage_bps: slip });
    held.delete(symbol);
    peaks.delete(symbol);
  };
  const sellFraction = (symbol: string, frac: number) => {
    const h = held.get(symbol);
    if (!h || h.qty <= 0n || frac <= 0) return;
    const qty = frac >= 0.999 ? h.qty : (h.qty * BigInt(Math.round(frac * 1000))) / 1000n;
    if (qty <= 0n) return;
    orders.push({ side: 'sell', client_id: `k${++orderSeq}`, symbol, qty: qty.toString(), max_slippage_bps: 120 });
  };
  let cashLeft = cashUsd;
  const buyUsd = (symbol: string, usd: number) => {
    const info = symbols.get(symbol);
    if (!info) return;
    const room = MAX_WEIGHT * equityUsd - (held.get(symbol)?.valueUsd ?? 0);
    const spend = Math.min(usd, room, cashLeft * 0.995);
    if (!(spend >= 15)) return; // comfortably above the $1 minimum notional
    const units = BigInt(Math.floor(spend * 10 ** quoteScale));
    if (units <= 0n) return;
    orders.push({ side: 'buy', client_id: `k${++orderSeq}`, symbol, notional_quote_units: units.toString(), max_slippage_bps: 120 });
    cashLeft -= spend;
  };

  // 1) Risk exits every bar, before any rotation.
  for (const [symbol, h] of [...held.entries()]) {
    const hist = closes.get(symbol) ?? [];
    const last = hist.length ? hist[hist.length - 1] : 0;
    if (!(last > 0) || !(h.costUsd > 0)) continue;
    const pnl = h.valueUsd / h.costUsd - 1;
    const peak = peaks.get(symbol) ?? last;
    const qtyUnits = h.valueUsd / last;
    const avgCost = qtyUnits > 0 ? h.costUsd / qtyUnits : 0;
    const fromPeak = peak > 0 ? last / peak - 1 : 0;
    if (pnl <= STOP_LOSS) {
      sellAll(symbol, 180);
      cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
    } else if (avgCost > 0 && peak / avgCost - 1 >= TRAIL_ARM && fromPeak <= -TRAIL_DROP) {
      sellAll(symbol, 150);
      cooldownUntil.set(symbol, seq + 3);
    } else if (pnl >= 0.10 && ret(hist, 3) < 0) {
      sellFraction(symbol, 0.5); // bank half of a fading double-digit winner
    }
  }

  // 2) First tradable bar: seed the liquid core at ~60% gross so early
  //    upside is captured before enough bars exist to rank momentum.
  if (!seeded) {
    seeded = true;
    const core = CORE_PREFERENCE.filter((s) => symbols.has(s) && (closes.get(s)?.length ?? 0) > 0).slice(0, 4);
    const fallback = core.length ? core : [...symbols.keys()].slice(0, 4);
    for (const s of fallback) buyUsd(s, 0.17 * equityUsd);
    return orders.slice(0, 16);
  }

  // 3) Rotation on a fixed cadence; between rotations only exits trade,
  //    which keeps fee + slippage drag low over a 72-bar window.
  const tradableSeq = seq - warmupBars;
  if (tradableSeq % REBALANCE_EVERY !== 0) return orders.slice(0, 16);

  const scored = [...symbols.keys()]
    .filter((s) => (cooldownUntil.get(s) ?? -1) <= seq)
    .map((s) => ({ s, score: scoreOf(s), r6: ret(closes.get(s) ?? [], 6) }))
    .filter((x) => Number.isFinite(x.score))
    .sort((a, b) => b.score - a.score || (a.s < b.s ? -1 : 1));
  if (scored.length === 0) return orders.slice(0, 16);

  // Breadth regime: share of names rising over 6h sets gross exposure.
  const breadth = scored.filter((x) => x.r6 > 0).length / scored.length;
  const median6 = [...scored].sort((a, b) => a.r6 - b.r6)[Math.floor(scored.length / 2)].r6;
  let gross = 0.65;
  if (breadth >= 0.65 && median6 > 0.004) gross = 0.92;
  else if (breadth <= 0.35 && median6 < -0.004) gross = 0.3;
  else if (breadth >= 0.5) gross = 0.8;

  const slots = gross <= 0.3 ? 2 : 4;
  const picks = scored.slice(0, slots).filter((x) => x.score > -0.35);
  if (picks.length === 0) {
    for (const s of [...held.keys()]) sellFraction(s, 0.6);
    return orders.slice(0, 16);
  }

  // Score-weighted targets, capped per symbol, cash reserve kept.
  const weights = picks.map((x) => Math.max(0.15, x.score + 0.6));
  const wSum = weights.reduce((a, b) => a + b, 0);
  const target = new Map<string, number>();
  picks.forEach((x, i) => target.set(x.s, Math.min(MAX_WEIGHT, (gross * weights[i]) / wSum)));

  // Trim names that fell out of the picks or sit well above target.
  for (const [symbol, h] of [...held.entries()]) {
    const t = (target.get(symbol) ?? 0) * equityUsd;
    if (h.valueUsd > t + BAND * equityUsd && h.valueUsd > 0) {
      sellFraction(symbol, clamp((h.valueUsd - t) / h.valueUsd, 0, 1));
    }
  }
  // Top up picks that sit well below target (sells settle next bar, so
  // buys are sized from cash on hand only — never from expected proceeds).
  for (const x of picks) {
    const t = (target.get(x.s) ?? 0) * equityUsd;
    const have = held.get(x.s)?.valueUsd ?? 0;
    if (t - have > BAND * equityUsd) buyUsd(x.s, t - have);
  }
  return orders.slice(0, 16);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const text = line.trim();
    if (!text) continue;
    let msg: any;
    try { msg = JSON.parse(text); } catch { continue; }
    if (!msg || typeof msg !== 'object') continue;
    if (msg.type === 'hello') {
      quoteScale = Number(msg.capital?.quote_scale ?? 6) || 6;
      warmupBars = Number(msg.warmup_bars ?? 0) || 0;
      for (const s of Array.isArray(msg.symbols) ? msg.symbols : []) {
        if (s && typeof s.symbol === 'string') {
          symbols.set(s.symbol, {
            symbol: s.symbol,
            priceScale: Number(s.price_scale ?? 6) || 0,
            qtyScale: Number(s.qty_scale ?? 6) || 0,
          });
          if (!closes.has(s.symbol)) closes.set(s.symbol, []);
        }
      }
    } else if (msg.type === 'batch') {
      for (const bar of Array.isArray(msg.bars) ? msg.bars : []) {
        const info = symbols.get(bar?.symbol);
        if (!info) continue;
        const close = scaledFloat(bar.c, info.priceScale);
        if (close > 0 && Number.isFinite(close)) {
          const hist = closes.get(bar.symbol) ?? [];
          hist.push(close);
          if (hist.length > 96) hist.splice(0, hist.length - 96);
          closes.set(bar.symbol, hist);
        }
      }
      const seq = Number(msg.seq ?? 0);
      let orders: Order[] = [];
      if (seq >= warmupBars) {
        try { orders = decide(msg); } catch { orders = []; }
      }
      process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
