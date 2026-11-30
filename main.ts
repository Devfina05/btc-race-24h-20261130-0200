// Swing catcher for make.fun's "Race a BTC trading bot live for 24 hours"
// (btc-race-24h-20261130-0200): cbBTC against USDC, 1-minute bars, $1,000
// of paper money, long only, no leverage.
//
// What the dev window taught me (measured with the kit's own grader before
// writing this): the window is mostly flat chop with one big swing — price
// sits near $59,200 for the first eleven hours, drops about 1.6% to
// $58,350, then recovers through $60,500 before sliding back to $59,291.
// Every timing baseline in the kit ends the window negative (EMA cross
// -$86, RSI/Bollinger -$48, ADX momentum -$22) and even buy-and-hold loses
// -$2.77, because a full round trip costs about 26 bps while a typical
// one-minute bar moves only ~7 bps. So a bot that trades often, or holds
// through the chop, bleeds fees; the only money on the table is a swing
// of a percent or more.
//
// The bot therefore trades rarely and only on a sharp fall followed by a
// bounce, which is how the one big swing in the window starts:
//
//   - Arm: the close has fallen at least 100 bps over the last 30 bars
//     AND the latest bar closed up on the previous close, above its
//     own open, and at least 15 bps above its low — the fall is over and
//     buyers are stepping back in, not just printing a green close
//     while the bar still slides into its low.
//   - Enter: the whole $1,000, one position, no averaging down.
//   - Exit: a trailing stop 150 bps below the highest close since entry,
//     or a hard stop 120 bps below the entry reference. No fixed
//     take-profit: the point is to stay in while the swing runs.
//   - Cooldown: 60 bars after any exit before a new entry, so a choppy
//     top cannot whipsaw the bot straight back in.
//   - Tail guard: no new buys in the last 45 bars of the 1,440-bar
//     window, so a late entry is not flattened at a near-certain loss.
//   - Late probe: if the window has produced no swing trade by bar 1,080,
//     a smaller $250 probe may enter on a shallower 50 bps dip with a
//     tighter 60 bps stop, so a flat race still meets the one-trade bar
//     instead of finishing with nothing.
//
// Everything is deterministic: decisions come only from the bars, the
// fills and the position the harness reports. No clock, no environment,
// no network, no randomness, no files outside the repo.

import { runBars } from './vendor/makefun-bars.ts';
import type { BuyInput, SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MICRO = 1_000_000n; // quote units per USDC
const FULL_SIZE = 1000n * MICRO; // $1,000: the whole account on a swing
const PROBE_SIZE = 250n * MICRO; // $250: the late-window probe
const WINDOW_BARS = 1440; // the race is 1,440 one-minute bars (see RULES)
const LOOKBACK = 30; // bars over which the entry fall is measured
const ENTRY_DROP_BPS = 100n; // main entry: 30-bar fall at least this deep
const PROBE_DROP_BPS = 50n; // probe entry: shallower fall is enough
const BOUNCE_RECOVERY_BPS = 15n; // the bounce bar must close this far above its low:
// a bar that closes at its low is still sliding, not bouncing, however
// green its close-to-close print looks. 15 bps keeps the dev window's
// swing entry (checked in the offline backtest) while 25 bps kills it,
// so the level is set from the data, not guessed.
const TRAIL_BPS = 150n; // exit when the close falls this far below its peak
const STOP_BPS = 120n; // exit when the close falls this far below entry
const PROBE_STOP_BPS = 60n; // the probe's tighter stop
const COOLDOWN_BARS = 60; // bars to wait after an exit before re-entering
const TAIL_GUARD_BARS = 45; // no new buys this close to the end
const PROBE_AFTER_BAR = 1080; // the probe only arms after this bar
const MAX_SLIPPAGE_BPS = 300; // far above any one-minute move seen (~100 bps)

// Closes seen so far, oldest first; only the last LOOKBACK + 1 are kept.
const closes: bigint[] = [];
// Reference price of the open position (the close of the bar on which the
// fill first shows up) and the highest close since then. Null while flat.
let entryRef: bigint | null = null;
let peakRef: bigint | null = null;
// Seq of the last exit, for the cooldown. Very negative while never exited.
let lastExitSeq = -1000000;
// Whether any swing or probe entry has ever been sent.
let everTraded = false;
// Whether the open position is the small probe (tighter stop) or a full swing.
let probePosition = false;

function bpsDrop(from: bigint, to: bigint): bigint {
  if (from <= 0n) return 0n;
  return ((from - to) * 10000n) / from;
}

await runBars({
  onBatch(state) {
    if (state.warmingUp) return [];
    const bar = state.latest.get(SYMBOL);
    const close = state.close(SYMBOL);
    if (bar === undefined || close === null) return [];
    const open = BigInt(bar.o);

    closes.push(close);
    if (closes.length > LOOKBACK + 1) closes.shift();
    const prevClose = closes.length >= 2 ? closes[closes.length - 2] : null;

    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;
    const scoredBar = state.seq - state.warmupBars;

    // Holding: maintain the peak and check the exits.
    if (qty > 0n) {
      if (entryRef === null) {
        entryRef = close;
        peakRef = close;
      } else if (peakRef !== null && close > peakRef) {
        peakRef = close;
      }
      const stopBps = probePosition ? PROBE_STOP_BPS : STOP_BPS;
      const fellFromPeak =
        peakRef !== null ? bpsDrop(peakRef, close) : 0n;
      const fellFromEntry =
        entryRef !== null ? bpsDrop(entryRef, close) : 0n;
      if (fellFromPeak >= TRAIL_BPS || fellFromEntry >= stopBps) {
        entryRef = null;
        peakRef = null;
        probePosition = false;
        lastExitSeq = state.seq;
        const exit: SellInput = {
          side: 'sell',
          symbol: SYMBOL,
          qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
        return [exit];
      }
      return [];
    }

    // Flat: reset the references and look for an entry.
    entryRef = null;
    peakRef = null;
    probePosition = false;
    if (closes.length < LOOKBACK + 1 || prevClose === null) return [];
    if (state.seq - lastExitSeq < COOLDOWN_BARS) return [];
    if (scoredBar > WINDOW_BARS - TAIL_GUARD_BARS) return [];

    const monthAgo = closes[0];
    const fell = bpsDrop(monthAgo, close);
    // The bounce: this bar closed up on the last, above its own open, and
    // recovered off its low — a close printed at the low is still sliding.
    const low = BigInt(bar.l);
    const bouncing =
      close > prevClose &&
      close > open &&
      close >= low + (low * BOUNCE_RECOVERY_BPS) / 10000n;
    if (!bouncing) return [];

    const room = state.weightRoom(SYMBOL);
    const spendable = state.cash < room ? state.cash : room;
    let size: bigint | null = null;
    if (fell >= ENTRY_DROP_BPS) {
      size = spendable < FULL_SIZE ? spendable : FULL_SIZE;
    } else if (
      !everTraded &&
      scoredBar >= PROBE_AFTER_BAR &&
      fell >= PROBE_DROP_BPS
    ) {
      size = spendable < PROBE_SIZE ? spendable : PROBE_SIZE;
      probePosition = true;
    }
    if (size === null || size < BigInt(state.hello.fees.min_notional_quote_units)) {
      probePosition = false;
      return [];
    }
    everTraded = true;
    const enter: BuyInput = {
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: size,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
    return [enter];
  },
});
