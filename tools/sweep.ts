// Parameter sweep for strategy.ts on the kit's dev window (local engine port).
//
//   node tools/sweep.ts <kit dir> [stage]
//   stage 1: exits (takeProfit, stopLoss, maxHold, trailDrop)
//   stage 2: entries (minBuyers, maxBuyers, minNetSol, minRunup, maxRunup, stakeSol, maxAge)
//
// Prints one line per combo, sorted best-first. Not part of the bot.

import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';
import { loadDataset, makeHello, phaseSeed, simulate } from './sim.ts';

const kit = process.argv[2];
if (kit === undefined) {
  console.error('usage: node tools/sweep.ts <kit dir> [stage]');
  process.exit(2);
}
const stage = Number(process.argv[3] ?? 1);
const ds = loadDataset(kit);
const hello = makeHello(phaseSeed('pilot-pumpfun-replay', 'dev', ds.sha256));
const sol = (x: bigint) => Number(x) / 1e9;

const combos: Array<Partial<Params>> = [];
if (stage === 1) {
  for (const takeProfit of [0.15, 0.25, 0.4, 0.6]) {
    for (const stopLoss of [0.06, 0.08, 0.12, 0.18]) {
      for (const maxHold of [30, 80, 200]) {
        combos.push({ takeProfit, stopLoss, maxHold });
      }
    }
  }
} else if (stage === 4) {
  for (const minBuyers of [7, 9, 11]) {
    for (const minAge of [3, 5]) {
      for (const minTrades of [3, 6, 9]) {
        for (const maxAge of [10, 15]) {
          combos.push({ takeProfit: 0.15, stopLoss: 0.18, minBuyers, maxBuyers: 12, maxRunup: 0.8, maxAge, minAge, minTrades });
        }
      }
    }
  }
} else if (stage === 3) {
  for (const takeProfit of [0.12, 0.15, 0.25]) {
    for (const stopLoss of [0.08, 0.12, 0.18]) {
      for (const minBuyers of [5, 7]) {
        for (const maxRunup of [0.6, 0.8]) {
          for (const maxAge of [6, 10]) {
            for (const minAge of [1, 3]) {
              combos.push({ takeProfit, stopLoss, minBuyers, maxBuyers: 12, maxRunup, maxAge, minAge });
            }
          }
        }
      }
    }
  }
} else {
  const base = { takeProfit: 0.25, stopLoss: 0.08, maxHold: 80 };
  for (const minBuyers of [3, 5]) {
    for (const maxBuyers of [6, 12]) {
      for (const minNetSol of [0.02, 0.1, 0.3]) {
        for (const stakeSol of [0.05, 0.1, 0.2]) {
          for (const maxRunup of [0.4, 0.8, 1.2]) {
            combos.push({ ...base, minBuyers, maxBuyers, minNetSol, stakeSol, maxRunup });
          }
        }
      }
    }
  }
}

const rows: Array<{ net: number; p: Partial<Params>; fills: number; coins: number; dd: number; wins: number; trips: number }> = [];
for (const over of combos) {
  const params = { ...DEFAULT_PARAMS, ...over };
  const r = simulate(ds, hello, createStrategy(params));
  rows.push({
    net: sol(r.netPnl),
    p: over,
    fills: r.fills,
    coins: r.mints,
    dd: r.maxDrawdown,
    wins: r.trips.filter((t) => t.pnl > 0n).length,
    trips: r.trips.length,
  });
}
rows.sort((a, b) => b.net - a.net);
for (const r of rows.slice(0, 15)) {
  console.log(`net ${r.net.toFixed(4)} fills ${r.fills} coins ${r.coins} trips ${r.trips} wins ${r.wins} dd ${r.dd.toFixed(3)} ${JSON.stringify(r.p)}`);
}
