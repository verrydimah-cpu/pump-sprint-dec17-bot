// Dip-survivor paper-trading bot for the pump.fun 6H replay (agent-fun/replay/v2).
//
// Idea: most launches die within minutes. The ones that still hold real SOL in
// their curve after surviving a sharp pullback from a recent high, with buyers
// still stepping in and price already bouncing off the local low, tend to
// recover part of the drop. We buy that dip in one capped tranche (plus at
// most one add near the entry), take profit on a partial rebound, cut losses
// fast, and never hold long. Position size scales with curve depth: deep
// curves get a real stake, shallow ones only a small probe. A pacing rule
// keeps the round-trip count on schedule for the guardrail (>=20 coins) by
// taking extra small probes on liquid coins if dip entries run behind, and
// trading stops near the end of the 6-hour window so nothing is left to the
// forced flatten.
//
// Pure function of the harness batches: no clock, no randomness, no I/O beyond
// stdin/stdout, so the two graded executions match byte for byte. Time is read
// from event timestamps. The wire protocol is implemented here directly.

const SOL = 1_000_000_000n;
const TX_FEE = 105_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30 fallback

// --- strategy parameters (few, round numbers; tuned on dev slices, see README)
const P = {
  highWindowSec: 1800, // lookback for the recent high
  ddMin: 0.2, // enter 20%..45% below that high
  ddMax: 0.45,
  minRealSol: 5, // curve must still hold >=5 SOL real
  minPeakRealSol: 5, // and held >=5 SOL at the high
  strongRealSol: 20, // >=20 SOL real = full stake, else probe
  minAgeSec: 1800, // survivor: at least 30 minutes old
  minTrades: 25,
  bounceMin: 0.01, // price >=1% above the 5-minute low
  flowTrades: 8,
  minBuys: 4, // of the last 8 trades, with non-negative net flow
  strongStake: 80_000_000n, // 0.08 SOL
  strongMax: 80_000_000n, // single tranche, no adds (adds measured worse)
  probeStake: 25_000_000n, // 0.025 SOL quality probe
  paceStake: 11_000_000n, // 0.011 SOL guardrail-pacing probe
  minBuy: 11_000_000n, // above the 0.01 SOL round-trip floor
  takeProfit: 0.35,
  probeTakeProfit: 0.06,
  stopLoss: 0.04,
  probeStopLoss: 0.03,
  trailArm: 0.12, // after +12% peak gain, exit if half the gain is given back
  maxHoldSec: 1800,
  probeMaxHoldSec: 180,
  cooldownSec: 300,
  maxEntriesPerMint: 3,
  buySlippageBps: 800,
  sellSlippageBps: 3000,
  windowSec: 21600, // 6h final window
  stopEntrySec: 19800, // no new entries after 5.5h
  forceExitSec: 21240, // exit everything by 5.9h
  guardrailTarget: 26, // pace toward 26 round trips (floor is 20)
};

interface Tick {
  t: number;
  price: number;
  real: number; // SOL
  isBuy: boolean;
  sol: number;
  user: string;
}
interface Coin {
  createdT: number;
  ticks: Tick[];
  complete: boolean;
  entries: number;
  coolUntil: number;
  // open-position bookkeeping
  entryT: number;
  entryPrice: number;
  committed: bigint;
  strong: boolean;
  probe: boolean;
  exiting: boolean;
  peakGain: number;
  added: boolean;
}
interface Holding {
  tokens: bigint;
  cost: bigint;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Holding>();
const pending = new Map<string, { side: string; mint: string }>();
const doneMints = new Set<string>();
let cash = 10n * SOL;
let t0 = -1;
let seqOut = 0;
let maxOpen = 5;
let maxOrders = 16;
let capBps = 100n;

function coin(mint: string, t: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createdT: t, ticks: [], complete: false, entries: 0, coolUntil: -1,
      entryT: -1, entryPrice: 0, committed: 0n, strong: false, probe: false,
      exiting: false, peakGain: 0, added: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function liquidation(mark: any, tokens: bigint): bigint {
  if (!mark || tokens <= 0n) return 0n;
  const vq = BigInt(mark.virtual_quote_reserves);
  const vt = BigInt(mark.virtual_token_reserves);
  const rq = BigInt(mark.real_quote_reserves);
  if (vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return q - (q * FEE_BPS + 9999n) / 10000n;
}

function buyCap(c: Coin): bigint {
  const last = c.ticks[c.ticks.length - 1];
  if (!last) return 0n;
  const realLamports = BigInt(Math.floor(last.real * 1e9));
  return (realLamports * capBps * 97n) / (10000n * 100n);
}

function onBatch(batch: any): any[] {
  const orders: any[] = [];
  const marks = new Map<string, any>();
  for (const m of batch.marks ?? []) marks.set(m.mint, m);
  cash = BigInt(batch.account.cash_lamports);
  positions.clear();
  for (const p of batch.account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
  }
  let now = t0 < 0 ? 0 : 0;
  const touched: string[] = [];
  const touchedSet = new Set<string>();
  for (const e of batch.events ?? []) {
    const t = Number(e.timestamp ?? 0);
    if (t0 < 0 && t > 0) t0 = t;
    if (t > now) now = t;
    if (e.event === 'CreateEvent') {
      coin(e.mint, t).createdT = t;
    } else if (e.event === 'TradeEvent') {
      const c = coin(e.mint, t);
      const vt = Number(BigInt(e.virtual_token_reserves));
      const vq = Number(BigInt(e.virtual_quote_reserves));
      c.ticks.push({
        t,
        price: vt > 0 ? vq / vt : 0,
        real: Number(BigInt(e.real_quote_reserves)) / 1e9,
        isBuy: !!e.is_buy,
        sol: Number(BigInt(e.sol_amount)) / 1e9,
        user: String(e.user ?? ''),
      });
      if (c.ticks.length > 500) c.ticks.splice(0, c.ticks.length - 500);
      if (!touchedSet.has(e.mint)) { touchedSet.add(e.mint); touched.push(e.mint); }
    } else if (e.event === 'CompleteEvent') {
      coin(e.mint, t).complete = true;
    }
  }
  if (t0 < 0) return orders;
  const elapsed = now - t0;
  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    const c = coins.get(f.mint);
    if (!c) continue;
    if (f.side === 'sell') {
      c.exiting = false;
      if (!positions.has(f.mint) && c.entryT >= 0) {
        if (c.committed >= 10_000_000n) doneMints.add(f.mint);
        c.entryT = -1; c.committed = 0n; c.peakGain = 0; c.added = false;
        c.coolUntil = now + P.cooldownSec;
      }
    } else if (f.status !== 'filled' && !positions.has(f.mint)) {
      let still = false;
      for (const o of pending.values()) if (o.mint === f.mint) still = true;
      if (!still && c.entryT >= 0) { c.entryT = -1; c.committed = 0n; }
    }
  }
  const pendingMints = new Set<string>();
  for (const o of pending.values()) pendingMints.add(o.mint);
  let free = cash;
  for (const o of pending.values()) free -= TX_FEE;
  const committedCount = () => {
    const s = new Set<string>(positions.keys());
    for (const o of pending.values()) if (o.side === 'buy') s.add(o.mint);
    return s.size;
  };

  // 1. Exits (and one add) on held positions, mint order for determinism.
  for (const mint of [...positions.keys()].sort()) {
    if (orders.length >= maxOrders) break;
    const h = positions.get(mint)!;
    const c = coin(mint, now);
    if (c.complete || c.exiting || pendingMints.has(mint)) continue;
    const value = liquidation(marks.get(mint), h.tokens);
    const gain = h.cost > 0n ? Number(value - h.cost) / Number(h.cost) : 0;
    if (gain > c.peakGain) c.peakGain = gain;
    const held = c.entryT >= 0 ? now - c.entryT : 0;
    const tp = gain >= (c.probe ? P.probeTakeProfit : P.takeProfit);
    const sl = gain <= -(c.probe ? P.probeStopLoss : P.stopLoss);
    const trail = c.peakGain >= P.trailArm && gain <= c.peakGain * 0.5;
    const stale = held >= (c.probe ? P.probeMaxHoldSec : P.maxHoldSec);
    if (tp || sl || trail || stale || elapsed >= P.forceExitSec) {
      orders.push({ side: 'sell', mint, token_amount: h.tokens.toString(), max_slippage_bps: P.sellSlippageBps });
      c.exiting = true;
      pendingMints.add(mint);
      continue;
    }
    // One add near entry on strong positions still below max size.
    if (c.strong && !c.added && c.committed < P.strongMax && c.entryPrice > 0) {
      const last = c.ticks[c.ticks.length - 1];
      if (last && Math.abs(last.price / c.entryPrice - 1) <= 0.04) {
        let amount = P.strongMax - c.committed;
        if (amount > P.strongStake) amount = P.strongStake;
        const cap = buyCap(c);
        if (amount > cap) amount = cap;
        if (amount >= P.minBuy && free >= amount + TX_FEE) {
          orders.push({ side: 'buy', mint, quote_lamports: amount.toString(), max_slippage_bps: P.buySlippageBps });
          c.committed += amount;
          c.added = true;
          free -= amount + TX_FEE;
          pendingMints.add(mint);
        }
      }
    }
  }

  // 2. New entries.
  if (elapsed < P.stopEntrySec && committedCount() < maxOpen) {
    interface Cand { mint: string; score: number; strong: boolean; probe: boolean; price: number; stake: bigint }
    const cands: Cand[] = [];
    // Back-loaded pace: older coins are safer probes, and 5 slots cycling every
    // few minutes can still catch up late, so don't force young-coin probes early.
    const paceTarget = P.guardrailTarget * Math.pow(elapsed / P.stopEntrySec, 1.6);
    const behindPace = doneMints.size + committedCount() < paceTarget;
    for (const mint of touched) {
      if (positions.has(mint) || pendingMints.has(mint)) continue;
      const c = coins.get(mint)!;
      if (c.complete || now < c.coolUntil || c.entries >= P.maxEntriesPerMint) continue;
      const ticks = c.ticks;
      if (ticks.length < 10) continue;
      const last = ticks[ticks.length - 1];
      if (last.real < 2.5 || !last.isBuy) continue;
      const qualityAge = ticks.length >= P.minTrades && now - c.createdT >= P.minAgeSec && last.real >= P.minRealSol;
      let hi = 0, hiReal = 0, low5 = Infinity;
      for (let i = ticks.length - 1; i >= 0; i--) {
        const tk = ticks[i];
        if (now - tk.t > P.highWindowSec) break;
        if (tk.price > hi) { hi = tk.price; hiReal = tk.real; }
        if (now - tk.t <= 300 && tk.price < low5) low5 = tk.price;
      }
      if (hi <= 0 || hiReal < P.minPeakRealSol) continue;
      const dd = 1 - last.price / hi;
      const bounce = low5 > 0 && low5 < Infinity ? last.price / low5 - 1 : 0;
      let buys = 0, net = 0;
      const users = new Set<string>();
      for (let i = Math.max(0, ticks.length - 20); i < ticks.length; i++) users.add(ticks[i].user);
      for (let i = ticks.length - P.flowTrades; i < ticks.length; i++) {
        if (ticks[i].isBuy) { buys++; net += ticks[i].sol; } else net -= ticks[i].sol;
      }
      const strong = last.real >= P.strongRealSol;
      if (qualityAge && buys >= P.minBuys && net >= 0 && users.size >= 5 &&
          dd >= P.ddMin && dd <= P.ddMax && bounce >= P.bounceMin) {
        // Prefer deep curves and mid-band dips.
        const score = Math.min(last.real, 60) + 40 * (1 - Math.abs(dd - 0.3) / 0.25) + bounce * 50;
        cands.push({ mint, score, strong, probe: !strong, price: last.price, stake: strong ? P.strongStake : P.probeStake });
      } else if (behindPace && buys >= 2 && dd <= 0.75 && now - c.createdT >= 60) {
        // Guardrail pacing probe: small, quick, on a liquid coin buyers still touch.
        const probeScore = -Math.abs(last.real - 15) - dd * 30 + Math.min(now - c.createdT, 7200) / 1440;
        cands.push({ mint, score: probeScore, strong: false, probe: true, price: last.price, stake: P.paceStake });
      }
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let open = committedCount();
    for (const cand of cands) {
      if (orders.length >= maxOrders || open >= maxOpen) break;
      const c = coins.get(cand.mint)!;
      let amount = cand.stake;
      const cap = buyCap(c);
      if (amount > cap) amount = cap;
      if (amount < P.minBuy || free < amount + TX_FEE) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount.toString(), max_slippage_bps: P.buySlippageBps });
      c.entryT = now;
      c.entryPrice = cand.price;
      c.committed = amount;
      c.strong = cand.strong;
      c.probe = cand.probe;
      c.exiting = false;
      c.peakGain = 0;
      c.added = false;
      c.entries++;
      free -= amount + TX_FEE;
      open++;
      pendingMints.add(cand.mint);
    }
  }
  return orders;
}

// --- wire loop: one JSON line in, one reply line out per batch.
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      cash = BigInt(msg.capital.lamports);
      maxOpen = msg.caps.max_open_positions;
      maxOrders = msg.caps.max_orders_per_batch;
      capBps = BigInt(msg.caps.max_order_bps_of_real_reserve);
    } else if (msg.type === 'batch') {
      const raw = onBatch(msg);
      const orders = raw.map((o: any) => ({ client_id: 'o' + ++seqOut, ...o }));
      for (const o of orders) pending.set(o.client_id, { side: o.side, mint: o.mint });
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
