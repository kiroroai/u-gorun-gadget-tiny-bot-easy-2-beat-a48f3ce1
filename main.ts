// Tiny trend bot for "Tiny Bot, Easy $2: Beat Buy-and-Hold on Solana" (make.fun).
//
// Strategy (written from scratch for this competition):
//   Per symbol, track EMA(6) and EMA(16) of hourly closes (seeded as the mean of
//   their first span of closes). The bot is long-only and holds a symbol only while
//   its short trend is up AND the price sits above its slow EMA AND its 12-hour
//   momentum is positive — i.e. it rides established uptrends and sits in USDC
//   through downtrends and chop, which is how it beats buy-and-hold when the
//   market falls and keeps up when it rallies.
//   - Entry: fast EMA above slow EMA, close above slow EMA, 12h return > 0.
//     Stake is equity / 5 per symbol (capped at the 25% per-position weight cap).
//   - Exit (whole position): trend flips (fast EMA back below slow EMA), or a
//     stop-loss at -8% of cost, or a trailing stop 2% below the position's peak
//     value, or a take-profit at +4% of cost. After an exit the symbol rests for
//     4 bars (cooldown) so a whipsaw does not churn it straight back in.
//   - Orders are decided on a bar's close and fill at the next bar's open, so
//     every signal is re-checked on each new bar; a refused order is simply
//     re-decided on the next bar while its reason still holds.
//
// Determinism: decisions depend only on the bars and the hello seed. No clock,
// no environment, no randomness, no network. All arithmetic is IEEE-754 float64
// for indicators and exact bigint math for money, iterated in universe order.
//
// Wire protocol: agent-fun/bars-replay/v1, implemented here directly on stdin /
// stdout (one JSON line per message, exactly one reply per batch echoing its seq).

import { createInterface } from 'node:readline';

const PROTOCOL = 'agent-fun/bars-replay/v1';
const BPS = 10_000n;
const MAX_SLIPPAGE_BPS = 100;
const MAX_ORDERS_PER_BAR = 16;

// ---- strategy parameters (chosen by offline sweep over the dev window and
// its return-inverted mirror: this set beats buy-and-hold on the full window,
// both 72-bar halves, and the mirrored uptrend window) ----
const FAST_SPAN = 6;
const SLOW_SPAN = 16;
const MOMENTUM_BARS = 12;
const STOP_BPS = 800; // -8% of cost
const TRAIL_BPS = 200; // -2% below the position's peak value
const TAKE_PROFIT_BPS = 400; // +4% of cost
const COOLDOWN_BARS = 4;
const STAKE_DIVISOR = 5n; // equity / 5 per entry (under the 25% weight cap)

// ---- minimal wire types ----
type U64 = string;
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; protocol: string; seed: U64; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  latency_bars: number; warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64; v: U64 | null; o_depth: U64[]; c_depth: U64[] }
interface Position { symbol: string; qty: U64; cost_quote_units: U64 }
interface Account { cash_quote_units: U64; positions: Position[]; equity_quote_units: U64 }
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: unknown[]; account: Account }
interface Done { type: 'done'; seq: number; reason: string; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: U64; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: U64; max_slippage_bps: number };

// ---- one EMA over closes ----
interface Ema { span: number; warm: number[]; value: number | null }
function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

// ---- per-symbol strategy state ----
interface Series {
  fast: Ema;
  slow: Ema;
  closes: number[]; // last MOMENTUM_BARS + 1 closes, oldest first
  peak: bigint; // peak value of the open position, quote units
  cooldown: number; // bars left before this symbol may be bought again
}

const series = new Map<string, Series>();
let nextClientId = 1;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = {
      fast: { span: FAST_SPAN, warm: [], value: null },
      slow: { span: SLOW_SPAN, warm: [], value: null },
      closes: [],
      peak: 0n,
      cooldown: 0,
    };
    series.set(symbol, s);
  }
  return s;
}

function pushBar(s: Series, bar: Bar): void {
  const close = Number(bar.c);
  s.closes.push(close);
  if (s.closes.length > MOMENTUM_BARS + 1) s.closes.shift();
  emaStep(s.fast, close);
  emaStep(s.slow, close);
  if (s.cooldown > 0) s.cooldown--;
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let hello: Hello | null = null;
  let cash = 0n;
  let equity = 0n;
  const symbols = new Map<string, HelloSymbol>();
  const latest = new Map<string, Bar>();
  const positions = new Map<string, { qty: bigint; cost: bigint }>();

  const closeOf = (symbol: string): bigint | null => {
    const b = latest.get(symbol);
    return b === undefined ? null : BigInt(b.c);
  };
  // Value of qty units of symbol at its latest close, in quote units.
  const valueOf = (symbol: string, qty: bigint): bigint => {
    const sym = symbols.get(symbol);
    const price = closeOf(symbol);
    if (sym === undefined || price === null) return 0n;
    return (qty * price * 10n ** BigInt(hello!.capital.quote_scale)) / 10n ** BigInt(sym.qty_scale + sym.price_scale);
  };

  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      const h = msg as unknown as Hello;
      if (h.protocol !== PROTOCOL) throw new Error(`harness speaks ${h.protocol}; this bot speaks ${PROTOCOL}`);
      hello = h;
      cash = BigInt(h.capital.quote_units);
      equity = cash;
      for (const s of h.symbols) symbols.set(s.symbol, s);
      continue;
    }
    if (hello === null) throw new Error('batch before hello');
    if (msg.type === 'done') {
      const done = msg as unknown as Done;
      cash = BigInt(done.account.cash_quote_units);
      equity = BigInt(done.account.equity_quote_units);
      break;
    }
    if (msg.type !== 'batch') throw new Error(`unknown message type ${msg.type}`);
    const batch = msg as unknown as Batch;
    const warmingUp = (hello.warmup_bars ?? 0) > 0 && batch.seq < (hello.warmup_bars ?? 0);

    // Fold the batch in: bars, then the account.
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      latest.set(bar.symbol, bar);
      fresh.add(bar.symbol);
      pushBar(getSeries(bar.symbol), bar);
    }
    cash = BigInt(batch.account.cash_quote_units);
    equity = BigInt(batch.account.equity_quote_units);
    positions.clear();
    for (const p of batch.account.positions) {
      positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
    }

    const orders: Order[] = [];
    if (!warmingUp) {
      const { caps, fees } = hello;
      const minNotional = BigInt(fees.min_notional_quote_units);
      const maxOrders = Math.min(caps.max_orders_per_bar, MAX_ORDERS_PER_BAR);
      const sells: Order[] = [];
      const buys: Order[] = [];

      // Exits first: trend flip, stop-loss, trailing stop, take-profit.
      for (const { symbol } of hello.symbols) {
        if (!fresh.has(symbol)) continue;
        const held = positions.get(symbol);
        if (held === undefined) continue;
        const st = getSeries(symbol);
        const close = closeOf(symbol);
        if (close === null) continue;
        const val = valueOf(symbol, held.qty);
        if (val > st.peak) st.peak = val;
        const up = st.fast.value !== null && st.slow.value !== null && st.fast.value > st.slow.value;
        const stopHit = val * BPS <= held.cost * (BPS - BigInt(STOP_BPS));
        const trailHit = st.peak > 0n && val * BPS <= st.peak * (BPS - BigInt(TRAIL_BPS));
        const tpHit = val * BPS >= held.cost * (BPS + BigInt(TAKE_PROFIT_BPS));
        if (!up || stopHit || trailHit || tpHit) {
          sells.push({ side: 'sell', client_id: `o${nextClientId++}`, symbol, qty: held.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
          st.cooldown = COOLDOWN_BARS;
        }
      }

      // Entries: only into an established uptrend with positive 12h momentum.
      const slots = Math.min(hello.symbols.length, caps.max_open_positions);
      const stake = equity / STAKE_DIVISOR;
      const byWeight = (BigInt(caps.max_weight_bps) * equity) / BPS;
      let room = slots - positions.size;
      let cashLeft = cash;
      for (const { symbol } of hello.symbols) {
        if (room <= 0 || sells.length + buys.length >= maxOrders) break;
        if (!fresh.has(symbol)) continue;
        if (positions.has(symbol)) continue;
        const st = getSeries(symbol);
        if (st.cooldown > 0) continue;
        if (st.fast.value === null || st.slow.value === null) continue;
        if (!(st.fast.value > st.slow.value)) continue;
        const close = closeOf(symbol);
        if (close === null) continue;
        // Price above the slow EMA: no buying into a falling knife.
        if (Number(close) <= st.slow.value) continue;
        // 12h momentum positive: the trend is actually moving, not flat.
        if (st.closes.length <= MOMENTUM_BARS) continue;
        const momentum = st.closes[st.closes.length - 1] / st.closes[st.closes.length - 1 - MOMENTUM_BARS] - 1;
        if (!(momentum > 0)) continue;
        let slice = stake < byWeight ? stake : byWeight;
        if (cashLeft < slice) slice = cashLeft;
        if (slice < minNotional) continue;
        buys.push({ side: 'buy', client_id: `o${nextClientId++}`, symbol, notional_quote_units: slice.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= slice;
        room--;
        st.peak = slice;
      }
      orders.push(...sells, ...buys);
    }

    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  }
  lines.close();
  process.stdin.destroy();
}

await main();
