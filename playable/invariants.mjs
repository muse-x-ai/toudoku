// Invariant checks: callable after every applied option.
// Returns a list of violation strings (empty = all invariants hold).
import { CARD_DEFS } from './cards.mjs';
import { benchLimit } from './engine.mjs';

export function checkInvariants(state) {
  const v = [];
  const seen = new Map(); // inst -> where
  const claim = (inst, where) => {
    if (seen.has(inst)) v.push(`card ${inst} in two places: ${seen.get(inst)} and ${where}`);
    seen.set(inst, where);
  };
  let total = 0;
  state.players.forEach((P, s) => {
    let mine = 0;
    for (const z of ['deck', 'hand', 'prizes', 'trash', 'lostZone']) {
      for (const c of P[z]) { claim(c, `p${s}.${z}`); mine++; }
    }
    if (P.prizes.length > 6) v.push(`p${s} has ${P.prizes.length} prizes (>6)`);
    if (P.active) { claim(P.active, `p${s}.active`); mine++; }
    for (const b of P.bench) { claim(b, `p${s}.bench`); mine++; }
    const lim = benchLimit(state, s);
    // While an excess-bench trim is open (either seat — trims resolve one
    // seat at a time), a bench above the limit is a legitimate transient.
    // The same holds while any other decision or effect is mid-resolution:
    // the limit can drop inside an effect (e.g. Guzma switches Wobbuffet
    // out of the Active spot, がまんのかべ lifts, and Sudowoodo's
    // みちをふさぐ applies again), and enforceBenchLimit runs at the
    // first clean point after the current decision chain completes.
    const trimOpen = (state.pending && state.pending.kind === 'trashExcessBench')
      || state.pending || (state.fxStack && state.fxStack.length > 0);
    // A finished game is exempt: the game can end inside きぜつ処理
    // itself — the last Prize taken on the very KO that dropped the
    // limit (e.g. ゼロの大空洞's only Tera Pokémon Knocked Out). The
    // bench trim officially follows きぜつ処理 (and precedes
    // promotion), so it is never reached, and the frozen final bench
    // above the reverted limit is legitimate. Same reasoning as the
    // phase-'over' exemption on the KO check below.
    if (state.phase !== 'over' && P.bench.length > lim && !trimOpen) v.push(`p${s} bench has ${P.bench.length} (> limit ${lim})`);
    total += mine;
  });
  if (state.stadium) { claim(state.stadium, 'stadium'); total++; }
  for (const c of state.stack) { claim(c, 'stack'); total++; }
  for (const pk of Object.values(state.pokes)) {
    const def = CARD_DEFS.get(state.cards[pk.stack[pk.stack.length - 1]].def);
    for (const c of pk.stack.slice(1)) { claim(c, `under ${pk.inst}`); total++; }
    for (const e of pk.energies) {
      claim(e, `attached to ${pk.inst}`); total++;
      const ed = CARD_DEFS.get(state.cards[e].def);
      if (ed.id === 'double-dragon-energy' && def.type !== 'dragon') {
        v.push(`double-dragon-energy attached to non-dragon ${pk.inst}`);
      }
    }
    if (pk.tool) { claim(pk.tool, `tool on ${pk.inst}`); total++; }
    if (pk.damage < 0) v.push(`${pk.inst} has negative damage`);
    // While an attack is still resolving, a Pokémon at lethal damage is a
    // legitimate transient state: KO processing is the last step of the
    // attack (manual A-01, step 7), so it is deferred until the attack
    // frame leaves the stack. At every other decision point, a Pokémon
    // with damage >= HP must already have been processed.
    const attackResolving = state.fxStack.some(f => f.onDone === 'attack');
    if (state.phase !== 'over' && !attackResolving && pk.damage >= def.hp) v.push(`${pk.inst} in play with damage ${pk.damage} >= HP ${def.hp} (KO not processed)`);
  }
  if (total !== 120) v.push(`total cards across zones = ${total}, expected 120`);
  if (seen.size !== 120) v.push(`distinct cards located = ${seen.size}, expected 120`);
  return v;
}
