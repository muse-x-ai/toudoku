// Scripted-human verification for the playable bundle.
// Plays full games through game-server.mjs (the exact layer the Space
// server uses): the "human" picks legal options by a fixed strategy,
// the CPU is driven by alpha / beta. A game passes when it ends with a
// winner, no step ever offered zero options on a human decision point,
// and the auto-play never threw.
// Usage: node playable/verify.mjs
import { newSession, currentView, applyHuman } from './game-server.mjs';

function mulberry(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DECLINE_KINDS = new Set(['setupBenchDone', 'selectFinish', 'bonusDone', 'heavyPass']);

function pickOption(view, strategy, rnd) {
  const opts = view.options;
  if (!opts.length) return null;
  if (strategy === 'first') return opts[0];
  if (strategy === 'last') return opts[opts.length - 1];
  if (strategy === 'greedy') {
    const real = opts.filter(o => !DECLINE_KINDS.has(o.kind));
    return (real.length && rnd() < 0.85 ? real[Math.floor(rnd() * real.length)] : opts[Math.floor(rnd() * opts.length)]);
  }
  return opts[Math.floor(rnd() * opts.length)]; // random
}

function playGame(driver, order, strategy, seed) {
  const s = newSession({ driver, order, seed });
  const rnd = mulberry(seed * 7919 + 13);
  let humanMoves = 0;
  let view = currentView(s);
  const maxMoves = 4000;
  while (!view.over) {
    if (!view.yourTurn) throw new Error('session returned while CPU still to act');
    if (!view.options.length) throw new Error(`human decision with zero options (phase=${view.phase}, pending=${view.pendingKind})`);
    const pick = pickOption(view, strategy, rnd);
    const payload = applyHuman(s, pick.id);
    view = payload.view;
    if (++humanMoves > maxMoves) throw new Error('exceeded human-move cap');
  }
  return { winner: view.winner, winReason: view.winReason, turns: view.turn, humanMoves };
}

let failures = 0;
for (const driver of ['alpha', 'beta']) {
  for (const [strategy, order, seed] of [
    ['greedy', 'second', 101],
    ['random', 'first', 202],
    ['first', 'second', 303],
    ['greedy', 'first', 404],
  ]) {
    try {
      const r = playGame(driver, order, strategy, seed);
      console.log(`OK   driver=${driver} strategy=${strategy} order=${order} seed=${seed} -> winner=${r.winner === 0 ? 'human' : 'CPU'} reason=${r.winReason} turns=${r.turns} humanMoves=${r.humanMoves}`);
    } catch (e) {
      failures++;
      console.log(`FAIL driver=${driver} strategy=${strategy} order=${order} seed=${seed} -> ${e.message}`);
    }
  }
}
console.log(failures ? `${failures} FAILURES` : 'ALL GAMES COMPLETED');
process.exit(failures ? 1 : 0);
