// Extra engine v1 — Pokémon TCG rules core for one mirror-match deck.
//
// Declared protocol (the ONLY surface consumers may use):
//   createGame(deckA, deckB, seed) -> state
//   legalOptions(state)            -> [option]   (options for the seat to act)
//   applyOption(state, optionId)   -> state      (mutates; emits events)
//   observe(state, seat)           -> JSON-safe view for that seat
//   state.log                      -> event log (戯譜 vocabulary: 『対象.動詞』)
//   projectState(state)            -> canonical projection (replayer diff target)
//
// All state mutation flows through emitMove()/setDamage() so the event log
// alone can rebuild the state (see src/replay.mjs).
import { CARD_DEFS } from './cards.mjs';
import { rngNext, shuffleInPlace } from './rng.mjs';

export const ZONES = ['deck', 'hand', 'prizes', 'trash', 'active', 'bench', 'attached', 'under', 'stadium', 'stack', 'lostZone'];

const defOf = (state, inst) => CARD_DEFS.get(state.cards[inst].def);
const pokeDef = (state, p) => CARD_DEFS.get(state.cards[p.stack[p.stack.length - 1]].def);

function emit(state, type, data) {
  state.log.push({ seq: state.log.length, type, ...data });
}

// Move one card instance between zones, emitting card.move.
// dest 'attached'/'under' require opts.poke; dest 'active'/'bench' place a Pokémon.
function emitMove(state, inst, dest, opts = {}) {
  const card = state.cards[inst];
  const seat = card.owner;
  const P = state.players[seat];
  const src = locate(state, inst);
  // remove from src
  if (src.zone === 'deck') P.deck.splice(P.deck.indexOf(inst), 1);
  else if (src.zone === 'hand') P.hand.splice(P.hand.indexOf(inst), 1);
  else if (src.zone === 'prizes') P.prizes.splice(P.prizes.indexOf(inst), 1);
  else if (src.zone === 'trash') P.trash.splice(P.trash.indexOf(inst), 1);
  else if (src.zone === 'lostZone') P.lostZone.splice(P.lostZone.indexOf(inst), 1);
  else if (src.zone === 'stack') state.stack.splice(state.stack.indexOf(inst), 1);
  else if (src.zone === 'stadium') {
    state.stadium = null;
    state.stadiumSide = null;
    // Sky Field's printed text: when it is trashed, the excess-bench trim
    // starts with this card's owner.
    state.lastStadiumOwner = card.owner;
  }
  else if (src.zone === 'attached') {
    const pk = state.pokes[src.poke];
    if (pk.tool === inst) pk.tool = null;
    else pk.energies.splice(pk.energies.indexOf(inst), 1);
  } else if (src.zone === 'under') {
    const pk = state.pokes[src.poke];
    pk.stack.splice(pk.stack.indexOf(inst), 1);
  } else if (src.zone === 'active' || src.zone === 'bench') {
    // Pokémon leaving the field is handled by removePoke(); not via emitMove.
    throw new Error('emitMove cannot move a Pokémon in play directly');
  }
  // add to dest
  if (dest === 'deck') P.deck.push(inst);
  else if (dest === 'hand') P.hand.push(inst);
  else if (dest === 'prizes') P.prizes.push(inst);
  else if (dest === 'trash') P.trash.push(inst);
  else if (dest === 'lostZone') P.lostZone.push(inst);
  else if (dest === 'stack') state.stack.push(inst);
  else if (dest === 'stadium') state.stadium = inst;
  else if (dest === 'attached') {
    const pk = state.pokes[opts.poke];
    if (opts.asTool) pk.tool = inst; else pk.energies.push(inst);
  } else if (dest === 'under') {
    state.pokes[opts.poke].stack.unshift(inst);
  } else if (dest === 'active' || dest === 'bench') {
    state.pokes[inst] = freshPoke(state, inst);
    if (dest === 'active') { P.active = inst; state.pokes[inst].activeSeq = state.pokes[inst].enteredSeq; }
    else P.bench.push(inst);
  }
  emit(state, 'card.move', { seat, card: inst, src: src.zone, dest, ...(opts.category ? { category: opts.category } : {}), ...(opts.poke ? { onto: opts.poke } : {}), ...(opts.asTool ? { asTool: true } : {}) });
}

export function locate(state, inst) {
  const card = state.cards[inst];
  const P = state.players[card.owner];
  if (P.deck.includes(inst)) return { zone: 'deck' };
  if (P.hand.includes(inst)) return { zone: 'hand' };
  if (P.prizes.includes(inst)) return { zone: 'prizes' };
  if (P.trash.includes(inst)) return { zone: 'trash' };
  if (P.lostZone.includes(inst)) return { zone: 'lostZone' };
  if (state.stack.includes(inst)) return { zone: 'stack' };
  if (state.stadium === inst) return { zone: 'stadium' };
  if (P.active === inst || P.bench.includes(inst)) return { zone: P.active === inst ? 'active' : 'bench' };
  for (const pk of Object.values(state.pokes)) {
    if (pk.energies.includes(inst) || pk.tool === inst) return { zone: 'attached', poke: pk.inst };
    if (pk.stack.includes(inst)) return { zone: 'under', poke: pk.inst };
  }
  throw new Error('card not located: ' + inst);
}

function freshPoke(state, inst) {
  return {
    inst, stack: [inst], damage: 0, energies: [], tool: null, status: [],
    enteredTurn: state.turnCount, evolvedTurn: -1,
    // Sequence stamps for ordering suppression layers (TPCi Rules Team,
    // Compendium 2023-04-06: when two negation layers would erase each
    // other, the one in effect FIRST takes precedence). enteredSeq: when
    // this Pokémon entered play; evolvedSeq: when its current top card
    // was put on (0 = never evolved); activeSeq: when it last became the
    // Active Pokémon (null = never active). Never derived from turnCount
    // — several things happen in one turn, in a definite order.
    enteredSeq: nextSeq(state), evolvedSeq: 0, activeSeq: null,
    abilityUsedTurn: {}, // abilityName -> turnCount (per-pokémon once-per-turn)
    shield: null,         // {kind, amount, oppTurnsAtSet, erasable} — attack-effect record (fx:attribute.erasable)
    cantAttack: null,     // {name|'*', ownerTurns, erasable} — attack-effect record (fx:attribute.erasable)
  };
}
// Monotonic sequence: each stamp hands out a fresh number, so no two
// Pokémon (and no two events in one Pokémon's history) ever share one.
function nextSeq(state) {
  state.clock = (state.clock || 0) + 1;
  return state.clock;
}

// Remove a Pokémon from play: its stack, energies and tool move to destZone.
function removePoke(state, pokeInst, destZone, category) {
  const pk = state.pokes[pokeInst];
  const seat = state.cards[pokeInst].owner;
  const P = state.players[seat];
  const wasActive = P.active === pokeInst;
  if (wasActive) P.active = null; else P.bench.splice(P.bench.indexOf(pokeInst), 1);
  const parts = [...pk.stack, ...pk.energies, ...(pk.tool ? [pk.tool] : [])];
  delete state.pokes[pokeInst];
  for (const c of parts) {
    // parts are located as attached/under; move them out manually
    emitMoveRaw(state, c, destZone, category, pokeInst);
  }
  return wasActive;
}
// emitMove variant that can pull cards out of a (possibly just-deleted) poke.
function emitMoveRaw(state, inst, dest, category, fromPoke) {
  const card = state.cards[inst];
  const seat = card.owner;
  const P = state.players[seat];
  let src = 'attached';
  const pk = state.pokes[fromPoke];
  if (pk) {
    if (pk.stack.includes(inst)) { pk.stack.splice(pk.stack.indexOf(inst), 1); src = 'under'; }
    else if (pk.energies.includes(inst)) pk.energies.splice(pk.energies.indexOf(inst), 1);
    else if (pk.tool === inst) pk.tool = null;
  }
  if (dest === 'hand') P.hand.push(inst);
  else if (dest === 'trash') P.trash.push(inst);
  else if (dest === 'lostZone') P.lostZone.push(inst);
  else if (dest === 'deck') P.deck.push(inst);
  emit(state, 'card.move', { seat, card: inst, src, dest, ...(category ? { category } : {}) });
}

function setDamage(state, pokeInst, value) {
  const pk = state.pokes[pokeInst];
  pk.damage = value;
  emit(state, 'counter.set', { poke: pokeInst, kind: 'damage', value });
}
// Special conditions. A Pokémon's status is a SET (array of names):
// poisoned/burned coexist with each other and with exactly one of the
// rotating trio (asleep / paralyzed / confused), which replace each other.
export const ROTATING_STATUSES = ['asleep', 'paralyzed', 'confused'];
export function hasStatus(pk, s) {
  if (!pk) return false;
  return Array.isArray(pk.status) ? pk.status.includes(s) : pk.status === s;
}
function statusSet(state, pokeInst, arr) {
  const pk = state.pokes[pokeInst];
  if (!pk) return;
  pk.status = [...arr];
  // A custom poison counter count (Mega Dragalge ex's Deadly Poison)
  // lives only while this Pokémon is poisoned; losing the condition
  // (benching, evolving, a fresh normal poison overwriting handled at
  // the apply site) resets it to the standard 1 counter.
  if (!arr.includes('poisoned')) pk.poisonPerCheck = 1;
  emit(state, 'status.set', { poke: pokeInst, status: [...arr] });
}
export function addStatus(state, pokeInst, status) {
  const pk = state.pokes[pokeInst];
  if (!pk) return;
  let cur = Array.isArray(pk.status) ? [...pk.status] : (pk.status ? [pk.status] : []);
  if (ROTATING_STATUSES.includes(status)) cur = cur.filter(s => !ROTATING_STATUSES.includes(s));
  if (!cur.includes(status)) cur.push(status);
  statusSet(state, pokeInst, cur);
}
export function removeStatus(state, pokeInst, status) {
  const pk = state.pokes[pokeInst];
  if (!pk) return;
  const cur = Array.isArray(pk.status) ? [...pk.status] : (pk.status ? [pk.status] : []);
  statusSet(state, pokeInst, cur.filter(s => s !== status));
}
function setStatus(state, pokeInst, status) {
  // legacy single-value setter: null clears all conditions
  if (status == null) statusSet(state, pokeInst, []);
  else addStatus(state, pokeInst, status);
}
// Coin flip: the engine's coin mechanism (coin.flip event in the 戯譜).
export function coinFlip(state, purpose) {
  const result = rngNext(state.rng) < 0.5 ? 'heads' : 'tails';
  emit(state, 'coin.flip', { result, purpose });
  return result;
}
function setMarker(state, seat, marker, value) {
  state.players[seat][marker] = value;
  emit(state, 'marker.set', { seat, marker, value });
}

// ---------- game creation / setup ----------
export function expandDeck(deckJson) {
  const out = [];
  for (const [defId, n] of Object.entries(deckJson.cards)) {
    if (!CARD_DEFS.has(defId)) throw new Error('unknown card def: ' + defId);
    for (let i = 0; i < n; i++) out.push(defId);
  }
  if (out.length !== 60) throw new Error('deck must be 60 cards, got ' + out.length);
  return out;
}

export function createGame(deckA, deckB, seed = 1) {
  const state = {
    rng: { a: seed | 0 },
    log: [],
    cards: {}, pokes: {}, stack: [], stadium: null,
    players: [0, 1].map(() => ({
      deck: [], hand: [], prizes: [], trash: [], lostZone: [], active: null, bench: [],
      supporterUsed: false, stadiumUsed: false, energyAttached: false, retreated: false,
      vstarUsed: false, gxUsed: false,
      abilityNameUsed: {}, stadiumUsedTurn: -1, turnsTaken: 0,
      koFlagTurn: -1, koByAttackFlagTurn: -1, locks: [],
    })),
    turnCount: 0, turnOwners: {}, current: 0, firstPlayer: 0, clock: 0,
    phase: 'setup', pending: null, fxStack: [],
    stadiumSide: null, pendingStadiumSide: null, lastStadiumOwner: null,
    winner: null, winReason: null,
    extraTurnPending: false, endTurnRequested: false, betweenResume: false,
    fxCause: 'effect',
  };
  const decks = [expandDeck(deckA), expandDeck(deckB)];
  const instances = [];
  decks.forEach((defs, seat) => {
    defs.forEach((def, i) => {
      const id = `p${seat}-${i}`;
      state.cards[id] = { id, def, owner: seat };
      state.players[seat].deck.push(id);
      instances.push({ id, def, owner: seat });
    });
  });
  state.firstPlayer = coinFlip(state, 'firstPlayer') === 'heads' ? 0 : 1;
  emit(state, 'game.setup', { firstPlayer: state.firstPlayer, instances });
  const mulligans = [0, 0];
  for (const seat of [0, 1]) {
    shuffleDeck(state, seat);
    drawCards(state, seat, 7, 'draw');
    while (!state.players[seat].hand.some(c => isBasicPokemon(state, c))) {
      mulligans[seat]++;
      for (const c of [...state.players[seat].hand]) emitMove(state, c, 'deck', { category: 'mulligan' });
      shuffleDeck(state, seat);
      drawCards(state, seat, 7, 'draw');
      emit(state, 'player.mulligan', { seat, count: mulligans[seat] });
    }
  }
  state.mulliganBonus = [mulligans[1], mulligans[0]]; // seat -> bonus draws owed
  state.phase = 'setup';
  advanceSetup(state);
  return state;
}

function isBasicPokemon(state, inst) {
  const d = defOf(state, inst);
  return d.kind === 'pokemon' && d.stage === 'basic';
}
function shuffleDeck(state, seat) {
  const P = state.players[seat];
  shuffleInPlace(state.rng, P.deck);
  emit(state, 'deck.shuffle', { seat, order: [...P.deck] });
}
function shufflePrizes(state, seat) {
  const P = state.players[seat];
  shuffleInPlace(state.rng, P.prizes);
  emit(state, 'prizes.shuffle', { seat, order: [...P.prizes] });
}
function drawCards(state, seat, n, category = 'draw') {
  const P = state.players[seat];
  const k = Math.min(n, P.deck.length);
  for (let i = 0; i < k; i++) emitMove(state, P.deck[0], 'hand', { category });
  return k;
}

function advanceSetup(state) {
  // Setup is simultaneous in the real game; here it is sequenced in a way
  // that leaks nothing: bonus draws, then BOTH players' Actives, then BOTH
  // players' Benches, then Prizes. observe() masks the opponent's setup
  // placements (face-down) until setup ends, so the order is unobservable.
  for (const seat of [0, 1]) {
    if (state.mulliganBonus[seat] > 0) {
      state.pending = { seat, kind: 'bonusDraw', remaining: state.mulliganBonus[seat] };
      state.mulliganBonus[seat] = 0;
      return;
    }
  }
  if (!state.setupActivePlaced) state.setupActivePlaced = [false, false];
  for (const seat of [0, 1]) {
    if (!state.setupActivePlaced[seat]) {
      state.pending = { seat, kind: 'setupActive' };
      return;
    }
  }
  if (!state.setupBenchDone) state.setupBenchDone = [false, false];
  for (const seat of [0, 1]) {
    if (!state.setupBenchDone[seat]) {
      state.pending = { seat, kind: 'setupBench' };
      return;
    }
  }
  // prizes + first turn
  for (const seat of [0, 1]) {
    const P = state.players[seat];
    for (let i = 0; i < 6; i++) emitMove(state, P.deck[0], 'prizes', { category: 'prize' });
  }
  state.phase = 'main';
  startTurn(state, state.firstPlayer);
  enforceBenchLimit(state); // a setup-placed Sudowoodo trims before turn 1
}

// ---------- shared rule queries ----------
// Ability suppression is declared, never hardcoded, and layered by
// source. Sources: a stadium whose def declares
// fx:mechanism.nullifyRuleBoxAbilities (頂への雪道), a Pokémon ability
// declaring fx:mechanism.nullifyAbilitiesExceptType while its owner is
// in the Active spot (ソーナンス「がまんのかべ」), a Pokémon ability
// declaring fx:mechanism.nullifyBasicAbilities (アローラ
// ベトベトン「かがくのちから」), and a Pokémon ability declaring
// fx:mechanism.nullifyOpponentActiveAbilities while its owner is in the
// Active spot (ハバタクカミ「あんやのはばたき」: only the opponent's
// Active Pokémon, except the ability itself by name). Each source is one
// layer: a layer applies only while its own ability is not itself erased
// by another active layer, and it lifts when its source leaves play.
// Official Q&A （がまんのかべ × かがくのちから): when Alolan Muk
// evolves under がまんのかべ, かがくのちから erases がまんのかべ
// itself (Wobbuffet is a Basic Pokémon), so the evolved Pokémon's
// abilities it was erasing start working again, while Basic Pokémon's
// abilities stay erased by かがくのちから. When two layers would erase
// EACH OTHER (あんやのはばたき × かがくのちから: Flutter Mane is a
// Basic, Muk is the opponent's Active), TPCi Rules Team (Pokémon Rulings
// Compendium, 2023-04-06; Emperor's Eyes vs Mischievous Lock) rules the
// layer in effect FIRST takes precedence — the later one never activates
// while the first is in effect. So each layer carries `since`, the
// sequence stamp of when its ability started being in effect (entered
// play / evolved / became Active, whichever is latest for that
// mechanism), and layers are resolved in that order, never by seat.
// "Ability used" records are never touched by suppression, so they
// survive an erase/restore cycle within the turn (official Q&A).
// A layer's target test takes the target instance (its seat and spot)
// and the ability under test, because あんやのはばたき is scoped by
// position and excepts one ability by name, per ability, not per card.
function pokeSeat(state, pi) {
  for (const s of [0, 1]) {
    const P = state.players[s];
    if (P.active === pi || P.bench.includes(pi)) return s;
  }
  return null;
}
// When did this Pokémon's current ability start being in effect? For a
// play-anywhere mechanism, the later of entering play and evolving; for
// an Active-only mechanism, also the last time it became Active. Test-
// built Pokémon (placePoke) carry no stamps and default to 0.
function layerSince(state, pi, activeOnly) {
  const pk = state.pokes[pi];
  if (!pk) return 0;
  let since = Math.max(pk.enteredSeq || 0, pk.evolvedSeq || 0);
  if (activeOnly) since = Math.max(since, pk.activeSeq || 0);
  return since;
}
function suppressionSources(state) {
  const sources = [];
  if (state.stadium) {
    const sd = defOf(state, state.stadium);
    if (sd.passive && sd.passive.fx === 'fx:mechanism.nullifyRuleBoxAbilities') {
      sources.push({ fx: sd.passive.fx, def: null, seat: null, pi: null });
    }
  }
  for (const seat of [0, 1]) {
    const P = state.players[seat];
    for (const pi of [P.active, ...P.bench].filter(x => x != null)) {
      const d = pokeDef(state, state.pokes[pi]);
      for (const ab of d.abilities || []) {
        if (ab.mechanism === 'fx:mechanism.nullifyAbilitiesExceptType') {
          if (P.active === pi) sources.push({ fx: ab.mechanism, exceptType: ab.exceptType, def: d, seat, pi, since: layerSince(state, pi, true) });
        } else if (ab.mechanism === 'fx:mechanism.nullifyBasicAbilities') {
          sources.push({ fx: ab.mechanism, def: d, seat, pi, since: layerSince(state, pi, false) });
        } else if (ab.mechanism === 'fx:mechanism.nullifyOpponentActiveAbilities') {
          if (P.active === pi) sources.push({ fx: ab.mechanism, exceptAbility: ab.exceptAbility, def: d, seat, pi, since: layerSince(state, pi, true) });
        }
      }
    }
  }
  return sources;
}
function suppressionTargets(state, src, tpi, tdef, ab) {
  switch (src.fx) {
    case 'fx:mechanism.nullifyRuleBoxAbilities': return tdef.rule != null;
    case 'fx:mechanism.nullifyBasicAbilities': return tdef.stage === 'basic';
    case 'fx:mechanism.nullifyAbilitiesExceptType': return tdef.type !== src.exceptType;
    case 'fx:mechanism.nullifyOpponentActiveAbilities': {
      if (tpi == null || src.seat == null) return false;
      const tSeat = pokeSeat(state, tpi);
      if (tSeat == null || tSeat === src.seat) return false;
      if (state.players[tSeat].active !== tpi) return false;
      if (ab && ab.name === src.exceptAbility) return false;
      return true;
    }
    default: return false;
  }
}
function activeSuppressors(state) {
  const sources = suppressionSources(state);
  // Layers resolve in effective-since order, never by seat. A layer
  // activates only if no already-active layer erases its source (the
  // first-in-effect layer wins a mutual erasure). A later layer that
  // does activate can still erase an earlier one the earlier does not
  // erase （がまんのかべ × かがくのちから), so after the activation pass
  // any active layer erased by another active layer is dropped and the
  // passes repeat until stable. Stadium layers are always active (no
  // ability erases a stadium) and are never dropped. The loop is
  // guarded; no cycle exists among the current mechanisms.
  const stadium = sources.filter(s => !s.def);
  const abilities = sources.filter(s => s.def).sort((a, b) => a.since - b.since);
  const active = new Set(stadium);
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 10) {
    changed = false;
    for (const src of abilities) {
      if (active.has(src)) continue;
      const srcAb = (src.def.abilities || []).find(a => a.mechanism === src.fx);
      let blocked = false;
      for (const other of active) {
        if (suppressionTargets(state, other, src.pi, src.def, srcAb)) { blocked = true; break; }
      }
      if (!blocked) { active.add(src); changed = true; }
    }
    for (const src of [...active]) {
      if (!src.def) continue; // stadium layers are not abilities
      const srcAb = (src.def.abilities || []).find(a => a.mechanism === src.fx);
      for (const other of active) {
        if (other !== src && suppressionTargets(state, other, src.pi, src.def, srcAb)) {
          active.delete(src); changed = true; break;
        }
      }
    }
  }
  return [...active];
}
export function abilitySuppressed(state, pokeInst, ab) {
  const pk = state.pokes[pokeInst];
  if (!pk) return false;
  const d = pokeDef(state, pk);
  return activeSuppressors(state).some(src => suppressionTargets(state, src, pokeInst, d, ab));
}
export function abilitiesSuppressed(state, pokeInst) {
  const pk = state.pokes[pokeInst];
  if (!pk) return false;
  const d = pokeDef(state, pk);
  if (!(d.abilities || []).length) return false;
  return d.abilities.every(ab => abilitySuppressed(state, pokeInst, ab));
}
export function benchLimit(state, seat) {
  let limit = 5;
  if (state.stadium) {
    const sd = defOf(state, state.stadium);
    // Sky Field: the base limit itself becomes 8 for both players.
    if (sd.passive && sd.passive.fx === 'fx:mechanism.benchLimitAll') limit = sd.passive.limit;
    // Area Zero Underdepths: 8 only for a player with a Tera Pokémon in
    // play; the other player stays at 5. Checked per seat, not per card.
    if (sd.passive && sd.passive.fx === 'fx:mechanism.benchLimitIfTera' && hasTeraInPlay(state, seat)) limit = sd.passive.limit;
    // Parallel City: the blue side caps the bench of the player it faces.
    if (sd.sides && state.stadiumSide && sd.blueSide) {
      const owner = state.cards[state.stadium].owner;
      const blueFacesSeat = (state.stadiumSide === 'blue') === (seat === owner);
      if (blueFacesSeat) limit = Math.min(limit, sd.blueSide.limit);
    }
  }
  const opp = state.players[1 - seat];
  const oppPokes = [opp.active, ...opp.bench].filter(x => x != null);
  for (const pi of oppPokes) {
    const d = pokeDef(state, state.pokes[pi]);
    const ab = (d.abilities || []).find(a => a.mechanism === 'fx:mechanism.opponentBenchLimit');
    if (ab && !abilitySuppressed(state, pi, ab)) limit = Math.min(limit, ab.limit);
  }
  return limit;
}
function hasTeraInPlay(state, seat) {
  const P = state.players[seat];
  return [P.active, ...P.bench].filter(x => x != null)
    .some(pi => pokeDef(state, state.pokes[pi]).tera);
}
// True when the red side of the stadium in play (Parallel City) faces
// `seat`: that player's Grass/Fire/Water Pokémon deal reduced damage.
export function stadiumRedFaces(state, seat) {
  if (!state.stadium || !state.stadiumSide) return null;
  const sd = defOf(state, state.stadium);
  if (!sd.sides || !sd.redSide) return null;
  const owner = state.cards[state.stadium].owner;
  const blueFacesSeat = (state.stadiumSide === 'blue') === (seat === owner);
  return blueFacesSeat ? null : sd.redSide;
}
function playerHasLock(state, seat, kind) {
  // A lock covers exactly the target's next turn, counted in the TARGET's own
  // turns — extra turns on either side do not stretch or shrink it.
  return state.players[seat].locks.some(l => l.kind === kind && state.players[seat].turnsTaken === l.targetTurnsAtSet + 1);
}
function koFlags(state, seat) {
  // "前の相手の番" = the opponent's most recent turn. Own extra turns in
  // between do not move the reference point.
  let oppPrevTurn = -1;
  for (let t = state.turnCount - 1; t >= 1; t--) {
    if (state.turnOwners[t] === 1 - seat) { oppPrevTurn = t; break; }
  }
  const P = state.players[seat];
  return {
    any: oppPrevTurn > 0 && P.koFlagTurn === oppPrevTurn,
    byAttack: oppPrevTurn > 0 && P.koByAttackFlagTurn === oppPrevTurn,
  };
}
export function evalCondition(state, seat, condId, ctx = {}) {
  switch (condId) {
    case 'fx:condition.oncePerGame': return true; // enforced via markers at option level
    case 'fx:condition.ownPokemonKOduringOppPrevTurn': return koFlags(state, seat).any;
    case 'fx:condition.ownPokemonKOByAttackDuringOppPrevTurn': return koFlags(state, seat).byAttack;
    case 'fx:condition.ownPrizesMoreThanOpp':
      return state.players[seat].prizes.length > state.players[1 - seat].prizes.length;
    case 'fx:condition.opponentActiveIsUltraBeast': {
      const oa = state.players[1 - seat].active;
      return oa != null && !!pokeDef(state, state.pokes[oa]).ultraBeast;
    }
    case 'fx:condition.stadiumInPlay': return state.stadium != null;
    case 'fx:condition.deckNotEmpty': return state.players[seat].deck.length > 0;
    case 'fx:condition.ownFirstTurn': return state.players[seat].turnsTaken === 1;
    case 'fx:condition.opponentHandNotEmpty': return state.players[1 - seat].hand.length > 0;
    default: return true;
  }
}
function matchFilter(state, inst, filter = {}) {
  const d = defOf(state, inst);
  if (filter.kind && d.kind !== filter.kind) return false;
  if (filter.kinds && !filter.kinds.includes(d.kind)) return false;
  if (filter.types && !filter.types.includes(d.type)) return false;
  if (filter.energyType && d.energyType !== filter.energyType) return false;
  if (filter.stage && d.stage !== filter.stage) return false;
  return true;
}
function zoneCards(state, seat, zone) {
  const P = state.players[seat];
  if (zone === 'deck') return P.deck;
  if (zone === 'hand') return P.hand;
  if (zone === 'trash') return P.trash;
  if (zone === 'lostZone') return P.lostZone;
  if (zone === 'prizes') return P.prizes;
  throw new Error('bad zone ' + zone);
}
// The candidate pool for ザオボー (fx:effect.lostZoneOneFromCategories):
// every Tool and Special Energy attached to the OPPONENT's Pokémon, plus
// the Stadium in play (either player's — official Q&A: the player who
// played the Stadium does not matter). Basic Energy is never a candidate.
// Official Q&A also excludes attachments on a Pokémon that does not
// receive the opponent's effects （従属保護）; that protection itself is
// unimplemented pool-wide (DESIGN #26) and no pool card grants it, so
// there is currently nothing to exclude here.
function lostZoneCandidates(state, seat) {
  const O = state.players[1 - seat];
  const out = [];
  for (const pi of [O.active, ...O.bench].filter(x => x != null)) {
    const pk = state.pokes[pi];
    if (pk.tool) out.push(pk.tool);
    for (const e of pk.energies) if (defOf(state, e).kind === 'specialEnergy') out.push(e);
  }
  if (state.stadium) out.push(state.stadium);
  return out;
}
// Where a card chosen for the Lost Zone actually goes. Official Q&A
// （ザオボー）: a Pokémon Tool F follows its own printed rule and goes to
// its owner's trash instead — the card's own rule beats the effect's
// destination. (No pool card is a Tool F yet; the branch is the ruling.)
// フィールドブロアー (fx:effect.trashToolsOrStadiumChosen) candidates:
// every Pokémon Tool in play (either player's) plus the Stadium.
function toolsAndStadiumInPlay(state) {
  const out = [];
  for (const s of [0, 1]) {
    const PP = state.players[s];
    for (const pi of [PP.active, ...PP.bench].filter(x => x != null)) {
      const pk = state.pokes[pi];
      if (pk && pk.tool) out.push(pk.tool);
    }
  }
  if (state.stadium) out.push(state.stadium);
  return out;
}
function lostZoneDestFor(state, inst) {
  return defOf(state, inst).toolClass === 'F' ? 'trash' : 'lostZone';
}
// Pokémon Ranger (fx:effect.clearAttackEffects): remove every tracked
// attack effect whose record carries erasable: true (fx:attribute.
// erasable), on BOTH players and ALL of their Pokémon. Each removal is
// logged as effect.clear so the 戯譜 shows what was lifted. Records
// stamped erasable: false (a self-imposed attack-use prohibition —
// official Q&A がんくつタックル), game-progress records (GX/VSTAR use
// rights, the extra-turn flag), "ability used" records and special
// conditions are not attack effects for this purpose and stay untouched.
function clearAttackEffects(state) {
  for (const s of [0, 1]) {
    const P = state.players[s];
    const kept = [];
    for (const l of P.locks) {
      if (l.erasable) emit(state, 'effect.clear', { seat: s, target: 'player', kind: 'lock', lock: l.kind });
      else kept.push(l);
    }
    P.locks = kept;
  }
  for (const pk of Object.values(state.pokes)) {
    const owner = state.cards[pk.inst].owner;
    if (pk.shield && pk.shield.erasable) {
      emit(state, 'effect.clear', { seat: owner, target: pk.inst, kind: 'shield', shield: pk.shield.kind });
      pk.shield = null;
    }
    if (pk.cantAttack && pk.cantAttack.erasable) {
      emit(state, 'effect.clear', { seat: owner, target: pk.inst, kind: 'cantAttack', attack: pk.cantAttack.name });
      pk.cantAttack = null;
    }
  }
}
// Energy units a list of energy defs provides to a Pokémon of the
// given type: basic = [its type]; a special energy with `provides`
// gives that many wildcards when the bearer's type matches.
// Exported so the policy (harness.mjs) prices costs with the SAME
// unit construction the engine judges with — one definition, shared,
// instead of a replica in the policy that can drift (the ddeFinish
// pricing replicated the old greedy matcher until 2026-11-30).
export function unitsFromEnergyDefs(energyDefs, bearerType) {
  const units = [];
  for (const ed of energyDefs) {
    if (ed.kind === 'basicEnergy') units.push(ed.energyType);
    else if (ed.kind === 'specialEnergy' && ed.provides && bearerType === ed.provides.requiresType) {
      for (let i = 0; i < ed.provides.count; i++) units.push('*');
    } else units.push('colorless'); // fallback: counts as colorless only (not in this deck)
  }
  return units;
}
function energyUnits(state, pokeInst) {
  const pk = state.pokes[pokeInst];
  const pd = pokeDef(state, pk);
  return unitsFromEnergyDefs(pk.energies.map(e => defOf(state, e)), pd.type);
}
// The cost matcher (差異#23, exact-first): a typed symbol takes its
// own type's unit before spending a wildcard. Wildcards can become
// anything, but a basic unit can only ever be its own type, so
// exact-first never loses a payment the official semantics allow
// (上級ガイド Ver.3.4 の支払い規定＋DDEの印刷テキスト). The old
// greedy order let an early symbol eat the wildcards and strand a
// later symbol. Exported for the policy (see unitsFromEnergyDefs).
export function matchCostUnits(units, cost) {
  const need = [...cost].sort((a, b) => (a === 'colorless') - (b === 'colorless'));
  const used = new Array(units.length).fill(false);
  for (const c of need) {
    let idx = -1;
    if (c !== 'colorless') idx = units.findIndex((u, i) => !used[i] && u === c);
    if (idx < 0) idx = units.findIndex((u, i) => !used[i] && (u === '*' || c === 'colorless'));
    if (idx < 0) return false;
    used[idx] = true;
  }
  return true;
}
export function canPayCost(state, pokeInst, cost) {
  return matchCostUnits(energyUnits(state, pokeInst), cost);
}
function retreatCostOf(state, pokeInst) {
  const pk = state.pokes[pokeInst];
  const pd = pokeDef(state, pk);
  const seat = state.cards[pokeInst].owner;
  if (pd.stage === 'basic') {
    const P = state.players[seat];
    for (const pi of [P.active, ...P.bench].filter(x => x != null)) {
      const d = pokeDef(state, state.pokes[pi]);
      const ab = (d.abilities || []).find(a => a.mechanism === 'fx:mechanism.basicRetreatFree');
      if (ab && !abilitySuppressed(state, pi, ab)) return 0;
    }
  }
  // Float Stone (かるいし): the holder's retreat cost is zero.
  if (pk.tool) {
    const td = defOf(state, pk.tool);
    if (td.passive && td.passive.fx === 'fx:mechanism.retreatFree') return 0;
  }
  return pd.retreat;
}

// ---------- options ----------
export function legalOptions(state) {
  if (state.phase === 'over') return [];
  if (state.pending) return pendingOptions(state, state.pending);
  if (state.phase === 'main') return mainOptions(state);
  return [];
}

function opt(id, kind, label, extra = {}) { return { id, kind, label, ...extra }; }

function pendingOptions(state, pd) {
  const seat = pd.seat;
  const P = state.players[seat];
  switch (pd.kind) {
    case 'bonusDraw':
      return [opt('draw', 'bonusDraw', 'カードを1枚引く'), opt('done', 'bonusDone', '引かない')];
    case 'setupActive':
      return P.hand.filter(c => isBasicPokemon(state, c))
        .map(c => opt('place:' + c, 'setupActive', 'バトル場: ' + defOf(state, c).name, { card: c }));
    case 'setupBench': {
      const out = P.hand.filter(c => isBasicPokemon(state, c) && P.bench.length < 5)
        .map(c => opt('place:' + c, 'setupBench', 'ベンチ: ' + defOf(state, c).name, { card: c }));
      out.push(opt('done', 'setupBenchDone', 'ベンチ配置を終える'));
      return out;
    }
    case 'confirmAbility':
      return [opt('yes', 'confirmYes', '特性を使う: ' + pd.abilityName), opt('no', 'confirmNo', '使わない')];
    case 'selectCards': {
      let cands = pd.candidates.filter(c => !pd.chosen.includes(c));
      if (pd.distinctTypes) {
        const usedTypes = new Set(pd.chosen.map(c => defOf(state, c).energyType));
        cands = cands.filter(c => !usedTypes.has(defOf(state, c).energyType));
      }
      const out = cands.map(c => opt('pick:' + c, 'selectPick', defOf(state, c).name, { card: c }));
      if (pd.chosen.length >= pd.min) out.push(opt('finish', 'selectFinish', '選択を終える'));
      return out;
    }
    case 'selectPoke': {
      const out = pd.candidates.filter(c => !pd.chosen.includes(c))
        .map(c => opt('pick:' + c, 'selectPick', pokeDef(state, state.pokes[c]).name, { poke: c }));
      if (pd.chosen.length >= pd.min) out.push(opt('finish', 'selectFinish', '選択を終える'));
      return out;
    }
    case 'distribute':
      return pd.targets.filter(t => state.pokes[t])
        .map(t => opt('add:' + t, 'distributeAdd', pokeDef(state, state.pokes[t]).name + ' にダメカン1個', { poke: t }));
    case 'promote':
      return P.bench.map(c => opt('promote:' + c, 'promote', pokeDef(state, state.pokes[c]).name, { poke: c }));
    case 'trashExcessBench':
      return P.bench.map(c => opt('trash:' + c, 'trashBench', pokeDef(state, state.pokes[c]).name, { poke: c }));
    case 'heavyBallPrize': {
      const out = P.prizes.map((c, i) => ({ c, i })).filter(({ c }) => isBasicPokemon(state, c))
        .map(({ c, i }) => opt('take:' + i, 'heavyTake', 'サイドのたねポケモン: ' + defOf(state, c).name, { index: i }));
      out.push(opt('pass', 'heavyPass', '手札に加えない'));
      return out;
    }
    case 'payRetreat': {
      const pk = state.pokes[pd.poke];
      return pk.energies.filter(e => !pd.paid.includes(e))
        .map(e => opt('pay:' + e, 'payPick', 'にげるコスト: ' + defOf(state, e).name, { card: e }));
    }
    case 'stadiumSide':
      return [
        opt('side:blue', 'stadiumSideBlue', '青い面を自分に向ける'),
        opt('side:red', 'stadiumSideRed', '赤い面を自分に向ける'),
      ];
    case 'selectAttachedEnergy': {
      const out = pd.candidates.filter(c => !pd.chosen.includes(c))
        .map(c => opt('pick:' + c, 'selectPick', defOf(state, c).name, { card: c }));
      if (pd.chosen.length >= pd.min) out.push(opt('finish', 'selectFinish', '選択を終える'));
      return out;
    }
    case 'akamatsuAssign': {
      // Q&A[191]: exactly one chosen energy must go to the hand; there is no
      // "attach it instead" choice, so only toHand options are ever offered.
      return pd.found.map(c => opt('toHand:' + c, 'akamatsuToHand', '手札へ: ' + defOf(state, c).name, { card: c }));
    }
  }
  return [];
}

function mainOptions(state) {
  const seat = state.current;
  const P = state.players[seat];
  const out = [];
  const firstTurnOfGame = state.turnCount === 1;
  const myFirstTurn = P.turnsTaken === 1;
  const benchSpace = P.bench.length < benchLimit(state, seat);
  // play Basic Pokémon
  for (const c of P.hand) {
    const d = defOf(state, c);
    if (d.kind === 'pokemon' && d.stage === 'basic' && benchSpace) {
      out.push(opt('play-basic:' + c, 'playBasic', 'ベンチに出す: ' + d.name, { card: c }));
    }
  }
  // evolve
  if (!myFirstTurn) {
    for (const c of P.hand) {
      const d = defOf(state, c);
      if (d.kind === 'pokemon' && d.stage !== 'basic') {
        for (const pi of [P.active, ...P.bench].filter(x => x != null)) {
          const pk = state.pokes[pi];
          if (pokeDef(state, pk).name === d.evolvesFrom && pk.enteredTurn < state.turnCount && pk.evolvedTurn < state.turnCount) {
            out.push(opt(`evolve:${c}:${pi}`, 'evolve', `${d.name} に進化 (${pokeDef(state, pk).name})`, { card: c, poke: pi }));
          }
        }
      }
    }
  }
  // attach energy (once per turn)
  if (!P.energyAttached) {
    for (const c of P.hand) {
      const d = defOf(state, c);
      if (d.kind === 'basicEnergy' || d.kind === 'specialEnergy') {
        if (d.kind === 'specialEnergy' && (playerHasLock(state, seat, 'noSpecialEnergyOrStadiumFromHand') || playerHasLock(state, seat, 'noSpecialEnergyFromHand'))) continue; // Q&A[35] / Noivern GX's ラウドソニック
        for (const pi of [P.active, ...P.bench].filter(x => x != null)) {
          if (d.attachRestriction && !d.attachRestriction.types.includes(pokeDef(state, state.pokes[pi]).type)) continue;
          out.push(opt(`attach:${c}:${pi}`, 'attachEnergy', `エネルギー: ${d.name} → ${pokeDef(state, state.pokes[pi]).name}`, { card: c, poke: pi }));
        }
      }
    }
  }
  // attach tool
  for (const c of P.hand) {
    const d = defOf(state, c);
    if (d.kind === 'tool') {
      for (const pi of [P.active, ...P.bench].filter(x => x != null)) {
        if (!state.pokes[pi].tool) out.push(opt(`tool:${c}:${pi}`, 'attachTool', `どうぐ: ${d.name} → ${pokeDef(state, state.pokes[pi]).name}`, { card: c, poke: pi }));
      }
    }
  }
  // trainers
  for (const c of P.hand) {
    const d = defOf(state, c);
    if (d.kind === 'item' || d.kind === 'supporter' || d.kind === 'stadium') {
      if (!trainerPlayable(state, seat, c, d)) continue;
      out.push(opt('trainer:' + c, 'playTrainer', d.name, { card: c }));
    }
  }
  // activated abilities
  for (const pi of [P.active, ...P.bench].filter(x => x != null)) {
    const pk = state.pokes[pi];
    const d = pokeDef(state, pk);
    for (const ab of d.abilities || []) {
      if (ab.kind !== 'activated') continue;
      if (abilitySuppressed(state, pi, ab)) continue;
      if (!abilityUsable(state, seat, pi, ab)) continue;
      out.push(opt(`ability:${pi}:${ab.name}`, 'useAbility', `特性: ${ab.name} (${d.name})`, { poke: pi, ability: ab.name }));
    }
  }
  // stadium activated effect (e.g. 嵐の山脈, トキワの森)
  if (state.stadium) {
    const sd = defOf(state, state.stadium);
    // Bench space is required only when the effect puts something on the
    // Bench (嵐の山脈); a hand destination (トキワの森) needs none. A
    // trash-from-hand cost needs a card in hand to pay with.
    const eff = sd.activated ? (sd.activated.effect || []) : [];
    const needsBench = eff.some(st => st.dest === 'bench');
    const costStep = eff.find(st => st.fx === 'fx:effect.trashFromHandChosen');
    const canPayCost = !costStep || P.hand.length >= (costStep.count || 1);
    // ポケストップ with an empty deck would change nothing (差異#25 principle).
    const millStep = eff.find(st => st.fx === 'fx:effect.millItemsToHand');
    const canMill = !millStep || P.deck.length > 0;
    if (sd.activated && P.stadiumUsedTurn !== state.turnCount && (!needsBench || benchSpace) && canPayCost && canMill) {
      out.push(opt('stadium', 'useStadium', 'スタジアム: ' + sd.name));
    }
  }
  // retreat
  if (P.active && P.bench.length > 0 && !P.retreated) {
    const pk = state.pokes[P.active];
    if (!hasStatus(pk, 'paralyzed') && !hasStatus(pk, 'asleep') && energyUnits(state, P.active).length >= retreatCostOf(state, P.active)) {
      for (const b of P.bench) {
        out.push(opt('retreat:' + b, 'retreat', 'にげる → ' + pokeDef(state, state.pokes[b]).name, { poke: b }));
      }
    }
  }
  // attacks
  if (P.active && !firstTurnOfGame) {
    const pk = state.pokes[P.active];
    const d = pokeDef(state, pk);
    if (!hasStatus(pk, 'paralyzed') && !hasStatus(pk, 'asleep') && !attackLocked(state, seat, pk, null)) {
      for (const atk of d.attacks || []) {
        if (attackLocked(state, seat, pk, atk.name)) continue;
        if (atk.gx && P.gxUsed) continue;
        if (!canPayCost(state, P.active, effectiveCost(state, seat, P.active, atk))) continue;
        if (atk.mechanism === 'fx:mechanism.copyAttackFromTrash') {
          for (const srcInst of state.players[seat].trash) {
            const sd = defOf(state, srcInst);
            if (sd.kind !== 'pokemon' || sd.type !== 'dragon') continue;
            (sd.attacks || []).forEach((sa, si) => {
              if (sa.gx && P.gxUsed) return;
              out.push(opt(`attack-copy:${srcInst}:${si}`, 'attack', `ワザ: りゅうむそう → ${sa.name} (${sd.name})`, { copyFrom: srcInst, attackIndex: si, damage: sa.damage || 0 }));
            });
          }
        } else {
          out.push(opt('attack:' + atk.name, 'attack', 'ワザ: ' + atk.name, { attackName: atk.name, damage: atk.damage || 0 }));
        }
      }
    }
  }
  out.push(opt('end', 'endTurn', '番を終える'));
  return out;
}

function attackLocked(state, seat, pk, name) {
  if (!pk.cantAttack) return false;
  const P = state.players[seat];
  if (P.turnsTaken !== pk.cantAttack.ownerTurns + 1) return false;
  return pk.cantAttack.name === '*' || pk.cantAttack.name === name;
}
function effectiveCost(state, seat, pokeInst, atk) {
  const pk = state.pokes[pokeInst];
  const d = pokeDef(state, pk);
  for (const ab of d.abilities || []) {
    if (ab.mechanism === 'fx:mechanism.costOverride' && ab.override.attack === atk.name) {
      if (evalNamedCondition(state, seat, ab.condition)) return ab.override.cost;
    }
  }
  return atk.cost;
}
function evalNamedCondition(state, seat, cond) {
  if (!cond) return true;
  if (cond.fx === 'fx:condition.zoneHasNamedCard') {
    const zone = zoneCards(state, cond.owner === 'opponent' ? 1 - seat : seat, cond.zone);
    return zone.some(c => defOf(state, c).name.includes(cond.nameContains));
  }
  return evalCondition(state, seat, cond.fx);
}
// 差異#25 (Q-68〜Q-72): an effect made only of hand-trash / draw steps
// that would change nothing cannot be used or declared — advanced guide
// B-03 (supporters) / A-02 (abilities declared to be used): what cannot
// be followed, and what is known to change nothing, is unusable. The
// played card's own move to the trash does not count as a change
// (差異#24), so callers pass the number of hand cards a trash-all
// step would actually trash, excluding the card being played.
function drawFamilyChangesNothing(state, seat, effect, trashable) {
  if (!effect || effect.length === 0) return false;
  const P = state.players[seat];
  for (const st of effect) {
    if (st.fx === 'fx:effect.trashHandAll') {
      if (trashable > 0) return false;
    } else if (st.fx === 'fx:effect.draw') {
      if (P.deck.length > 0) return false;
    } else if (st.fx === 'fx:effect.drawUntil') {
      if (P.deck.length > 0 && P.hand.length < st.count) return false;
    } else {
      return false; // any other step: not this gate's business
    }
  }
  return true;
}
function abilityUsable(state, seat, pokeInst, ab) {
  const P = state.players[seat];
  const pk = state.pokes[pokeInst];
  if (ab.vstarPower && P.vstarUsed) return false;
  if (ab.benchOnly && P.active === pokeInst) return false;
  if (ab.activeOnly && P.active !== pokeInst) return false;
  // 差異#25 (Q-70/Q-71/Q-72): たむけのまい (deck 0), デデチェンジ (hand 0
  // and deck 0), ナイトアセット (hand already at the draw-up-to count) —
  // the declaration itself is not offered when nothing would change.
  // For on-play abilities the Pokémon card is already out of the hand,
  // so the whole hand is the trash pool.
  if (drawFamilyChangesNothing(state, seat, ab.effect, P.hand.length)) return false;
  // Ogerpon ex's みどりのまい: with no matching Energy in hand the
  // Ability would change nothing (the draw alone does not save it —
  // the printed text makes the attach the primary act).
  if (ab.effect) {
    const att = ab.effect.find(st => st.fx === 'fx:effect.attachEnergyFromHandToSelf');
    if (att && !P.hand.some(c => matchFilter(state, c, att.filter))) return false;
    // レシラム「ターボブレイズ」: with no matching Energy in hand, or no
    // Pokémon of the target type in play, the Ability changes nothing.
    const attT = ab.effect.find(st => st.fx === 'fx:effect.attachEnergyFromHandToType');
    if (attT) {
      if (!P.hand.some(c => matchFilter(state, c, attT.filter))) return false;
      const targets = [P.active, ...P.bench].filter(x => x != null)
        .filter(pi => pokeDef(state, state.pokes[pi]).type === attT.targetType);
      if (!targets.length) return false;
    }
  }
  for (const cond of ab.conditions || []) {
    if (cond === 'fx:condition.oncePerTurn' && pk.abilityUsedTurn[ab.name] === state.turnCount) return false;
    if (cond === 'fx:condition.nameOncePerTurn' && P.abilityNameUsed[ab.name] === state.turnCount) return false;
    if (!evalCondition(state, seat, cond)) return false;
  }
  return true;
}
function trainerPlayable(state, seat, inst, d) {
  const P = state.players[seat];
  if (d.kind === 'item' && playerHasLock(state, seat, 'noItemsFromHand')) return false;
  if (d.kind === 'supporter') {
    if (P.supporterUsed) return false;
    const firstTurnOfGame = state.turnCount === 1;
    if (firstTurnOfGame && !(d.firstTurnException && seat === state.firstPlayer)) return false;
  }
  if (d.kind === 'stadium') {
    if (P.stadiumUsed) return false; // manual B-04: only one Stadium per turn
    if (playerHasLock(state, seat, 'noSpecialEnergyOrStadiumFromHand')) return false;
    if (state.stadium && defOf(state, state.stadium).id === d.id) return false; // same-name stadium cannot be played
  }
  if (d.playableWhen && !evalCondition(state, seat, d.playableWhen.fx)) return false;
  if (d.requires && d.requires.fx === 'fx:condition.zoneHasCard') {
    const zone = zoneCards(state, seat, d.requires.zone);
    if (!zone.some(c => matchFilter(state, c, d.requires.filter))) return false;
  }
  if (d.playCost && d.playCost.fx === 'fx:cost.trashFromHand') {
    if (P.hand.length - 1 < d.playCost.count) return false;
  }
  if (d.id === 'battle-vip-pass') {
    // Printed text: usable only during your first turn. With a full Bench
    // the search would change nothing, so it is likewise unplayable.
    if (P.turnsTaken !== 1) return false;
    if (P.bench.length >= benchLimit(state, seat)) return false;
  }
  if (d.id === 'prime-catcher' && state.players[1 - seat].bench.length === 0) return false; // official Q&A: the opponent switch must be possible
  if (d.id === 'marnie' && P.hand.length - 1 === 0 && state.players[1 - seat].hand.length === 0) return false; // official Q&A: neither player would return a card
  if (d.id === 'lillie-determination' && P.hand.length < 2 && P.deck.length === 0) return false; // official Q&A general form: usable iff hand (incl. this card) >= 2 or deck >= 1
  if (d.id === 'energy-switch') {
    const mine = [P.active, ...P.bench].filter(x => x != null);
    const hasBasic = mine.some(pi => state.pokes[pi].energies.some(c => defOf(state, c).kind === 'basicEnergy'));
    if (mine.length < 2 || !hasBasic) return false; // nothing could be moved
  }
  if (d.id === 'n-plan' && !P.bench.some(pi => state.pokes[pi] && state.pokes[pi].energies.length)) return false; // nothing on the Bench to move
  if (d.id === 'zaobo' && lostZoneCandidates(state, seat).length === 0) return false; // 差異#33: no candidate in any of the 3 categories — the #24 principle (a trainer known to change nothing is unusable); ザオボー itself has no direct Q&A on this point
  if (d.id === 'field-blower' && toolsAndStadiumInPlay(state).length === 0) return false; // 差異#24 principle: nothing to trash
  if (d.id === 'thorton') {
    // ネジキ: needs a Basic Pokémon in play to swap out (the trash side
    // is covered by the declared `requires`).
    const mine = [P.active, ...P.bench].filter(x => x != null);
    if (!mine.some(pi => pokeDef(state, state.pokes[pi]).stage === 'basic')) return false;
  }
  if (d.id === 'vs-seeker' && !P.trash.some(c => defOf(state, c).kind === 'supporter')) return false;
  if (d.id === 'counter-catcher' && state.players[1 - seat].bench.length === 0) return false;
  if (d.id === 'guzma' && state.players[1 - seat].bench.length === 0) return false; // Q&A[190]: no opponent bench Pokémon to switch in
  if (d.id === 'boss-orders' && state.players[1 - seat].bench.length === 0) return false; // same pattern as guzma / prime-catcher: no opponent bench Pokémon to switch in
  if (d.id === 'pokemon-switch' && P.bench.length === 0) return false; // nothing to switch with (#24 principle: a trainer known to change nothing is unusable)
  if (d.id === 'megaton-blower') {
    // 差異#24 (A-1): a Blower that would trash nothing cannot be played —
    // advanced guide Ver.3.4 B-01 / D-04・D-05: a Trainer known to change
    // nothing is unusable. Targets: a tool or special energy attached to
    // the opponent's Pokémon, or the stadium in play.
    const O = state.players[1 - seat];
    const oppHasTarget = [O.active, ...O.bench].filter(x => x != null).some(pi => {
      const pk = state.pokes[pi];
      return pk.tool || pk.energies.some(e => defOf(state, e).kind === 'specialEnergy');
    });
    if (!oppHasTarget && !state.stadium) return false;
  }
  // 差異#25 (Q-68/Q-69): プラターヌ博士・ゼイユ — trash the hand and
  // draw, with nothing to trash (the played card itself does not
  // count) and an empty deck, changes nothing (guide B-03).
  if (drawFamilyChangesNothing(state, seat, d.effect, P.hand.length - 1)) return false;
  // a trainer whose only effect is searching the deck cannot be played with an empty deck (Q&A[131])
  if (d.effect && d.effect.length > 0 && d.effect.every(st => st.fx === 'fx:effect.searchDeck') && P.deck.length === 0) return false;
  return true;
}

// ---------- apply ----------
export function applyOption(state, optionId) {
  const options = legalOptions(state);
  const o = options.find(x => x.id === optionId);
  if (!o) throw new Error('illegal option: ' + optionId + ' (legal: ' + options.map(x => x.id).join(', ') + ')');
  if (state.pending) resolvePending(state, o);
  else applyMain(state, o);
  settle(state);
  return state;
}

function resolvePending(state, o) {
  const pd = state.pending;
  const seat = pd.seat;
  const P = state.players[seat];
  switch (pd.kind) {
    case 'bonusDraw': {
      if (o.kind === 'bonusDraw') {
        drawCards(state, seat, 1, 'draw');
        pd.remaining--;
        if (pd.remaining <= 0) { state.pending = null; advanceSetup(state); }
      } else { state.pending = null; advanceSetup(state); }
      return;
    }
    case 'setupActive': {
      emitMove(state, o.card, 'active', { category: 'play' });
      state.setupActivePlaced[seat] = true;
      state.pending = null;
      advanceSetup(state);
      return;
    }
    case 'setupBench': {
      if (o.kind === 'setupBench') { emitMove(state, o.card, 'bench', { category: 'play' }); return; }
      state.setupBenchDone[seat] = true;
      state.pending = null;
      advanceSetup(state);
      return;
    }
    case 'stadiumSide': {
      // The chosen side takes effect when the stadium is placed
      // (handleDone 'stadiumCard'), so the event log order stays
      // move-then-side and the replayer can rebuild it.
      state.pendingStadiumSide = o.kind === 'stadiumSideBlue' ? 'blue' : 'red';
      state.pending = null;
      pushFx(state, seat, [], { trainerCard: pd.trainerCard }, 'stadiumCard');
      return;
    }
    case 'confirmAbility': {
      state.pending = null;
      if (o.kind === 'confirmYes') {
        markAbilityUsed(state, seat, pd.poke, pd.ability);
        pushFx(state, seat, pd.ability.effect || [], { poke: pd.poke }, 'none');
      }
      return;
    }
    case 'selectCards': case 'selectPoke': case 'selectAttachedEnergy': {
      if (o.kind === 'selectPick') {
        pd.chosen.push(o.card || o.poke);
        if (pd.chosen.length >= pd.max) finishSelection(state, pd);
        return;
      }
      finishSelection(state, pd); // finish
      return;
    }
    case 'distribute': {
      const target = o.poke;
      setDamage(state, target, state.pokes[target].damage + 10);
      state.fxCause = 'counter';
      pd.remaining--;
      // A target whose damage has reached its HP is Knocked Out and leaves
      // play (processed in settle), so it can receive no further counters.
      // When no target can receive counters, the distribution ends and the
      // remaining counters are simply not placed.
      const canReceive = pd.targets.some(t => {
        const pk = state.pokes[t];
        return pk && pk.damage < pokeDef(state, pk).hp;
      });
      if (pd.remaining <= 0 || !canReceive) {
        state.pending = null;
      }
      return;
    }
    case 'promote': {
      const P2 = state.players[seat];
      P2.bench.splice(P2.bench.indexOf(o.poke), 1);
      P2.active = o.poke;
      state.pokes[o.poke].activeSeq = nextSeq(state);
      emit(state, 'card.move', { seat, card: o.poke, src: 'bench', dest: 'active', category: 'promote' });
      state.pending = null;
      if (state.betweenResume) { state.betweenResume = false; finishBetweenTurns(state); }
      return;
    }
    case 'trashExcessBench': {
      removePoke(state, o.poke, 'trash', 'trash');
      pd.remaining--;
      if (pd.remaining <= 0) state.pending = null;
      return;
    }
    case 'heavyBallPrize': {
      // Printed text: the chosen Basic is swapped with the Hisuian Heavy Ball
      // card itself (the Ball becomes a Prize), then all Prizes are shuffled.
      // Choosing nothing also shuffles the Prizes back (Q&A[141]).
      if (o.kind === 'heavyPass') { shufflePrizes(state, seat); state.pending = null; return; }
      const prizeCard = P.prizes[o.index];
      P.prizes.splice(o.index, 1);
      P.hand.push(prizeCard);
      emit(state, 'card.move', { seat, card: prizeCard, src: 'prizes', dest: 'hand', category: 'search' });
      const ball = pd.trainerCard;
      state.stack.splice(state.stack.indexOf(ball), 1);
      P.prizes.splice(o.index, 0, ball); // the Ball takes the taken Prize's place
      emit(state, 'card.move', { seat, card: ball, src: 'stack', dest: 'prizes', category: 'put' });
      shufflePrizes(state, seat);
      state.pending = null;
      return;
    }
    case 'payRetreat': {
      const pk = state.pokes[pd.poke];
      const ed = defOf(state, o.card);
      let units = 1;
      if (ed.kind === 'specialEnergy' && ed.provides && pokeDef(state, pk).type === ed.provides.requiresType) units = ed.provides.count;
      emitMove(state, o.card, 'trash', { category: 'retreat' });
      pd.paid.push(o.card);
      pd.paidUnits += units;
      if (pd.paidUnits >= pd.cost) {
        const target = pd.benchTarget;
        state.pending = null;
        swapActiveWithBench(state, seat, target);
        state.players[seat].retreated = true;
      }
      return;
    }
    case 'akamatsuAssign': {
      state.pending = null;
      if (o.kind === 'akamatsuToHand') {
        emitMove(state, o.card, 'hand', { category: 'search' });
        const other = pd.found.find(c => c !== o.card);
        if (other) {
          state.pending = { seat, kind: 'selectPoke', purpose: 'attachTarget', candidates: [P.active, ...P.bench].filter(x => x != null), min: 1, max: 1, chosen: [], attachCard: other, thenShuffle: pd.shuffleAfter };
          return;
        }
      }
      if (pd.shuffleAfter) shuffleDeck(state, seat);
      return;
    }
  }
}

function finishSelection(state, pd) {
  const seat = pd.seat;
  state.pending = null;
  switch (pd.purpose) {
    case 'searchDeck': {
      if (pd.dest === 'attach') {
        // Leafeon V's りょくかさいぼう: the found Energy is attached to a
        // chosen Pokémon of the player's (then the deck is shuffled).
        if (pd.chosen.length) {
          state.pending = {
            seat, kind: 'selectPoke', purpose: 'attachTarget',
            candidates: [state.players[seat].active, ...state.players[seat].bench].filter(x => x != null),
            min: 1, max: 1, chosen: [], attachCard: pd.chosen[0], thenShuffle: pd.shuffleAfter,
          };
        } else if (pd.shuffleAfter) shuffleDeck(state, seat);
        return;
      }
      for (const c of pd.chosen) {
        if (pd.dest === 'bench') emitMove(state, c, 'bench', { category: 'put' });
        else emitMove(state, c, pd.dest, { category: pd.dest === 'trash' ? 'trash' : 'search' });
      }
      if (pd.shuffleAfter) shuffleDeck(state, seat);
      return;
    }
    case 'selectFromZone': {
      for (const c of pd.chosen) emitMove(state, c, pd.dest, { category: 'return' });
      if (pd.shuffleAfter) shuffleDeck(state, seat);
      return;
    }
    case 'lostZoneOne': {
      // ザオボー: the destination is the Lost Zone, NOT the trash — so
      // "when this card is put into the trash" effects never fire for it
      // (official Q&A). A Tool F is the one exception (lostZoneDestFor).
      for (const c of pd.chosen) {
        const dest = lostZoneDestFor(state, c);
        emitMove(state, c, dest, { category: dest === 'lostZone' ? 'lostZone' : 'trash' });
      }
      return;
    }
    case 'damageBench': {
      for (const t of pd.chosen) dealDamage(state, seat, t, pd.amount, { bench: true });
      return;
    }
    case 'damageChosen': {
      // The attacker rides along (差異#40): damage dealt to the chosen
      // Active Pokémon is still this Pokémon's attack damage to the
      // opponent's Active, so attack-side modifiers that scope to the
      // Active (ちからのハチマキ) apply to that portion only — the same
      // treatment the all-Pokémon damage path already gives. Bench
      // portions keep bench: true (no Weakness/Resistance, no bonus).
      for (const t of pd.chosen) {
        const isBench = state.players[pd.oppSeat].bench.includes(t);
        dealDamage(state, seat, t, pd.amount, { bench: isBench, attackerPoke: pd.attacker });
      }
      return;
    }
    case 'switchOpp': {
      if (pd.chosen.length) { swapActiveWithBench(state, pd.oppSeat, pd.chosen[0]); pd.frame.ctx.switchedOpp = true; }
      return;
    }
    case 'switchSelf': {
      if (pd.chosen.length) swapActiveWithBench(state, seat, pd.chosen[0]);
      return;
    }
    case 'heal': {
      for (const t of pd.chosen) setDamage(state, t, 0);
      return;
    }
    case 'attachTarget': {
      if (pd.chosen.length) {
        const cards = pd.attachCards || (pd.attachCard ? [pd.attachCard] : []);
        for (const c of cards) emitMove(state, c, 'attached', { poke: pd.chosen[0], category: 'attach' });
      }
      if (pd.thenShuffle) shuffleDeck(state, seat);
      return;
    }
    case 'trashChosen': {
      // Mega Dragonite ex's リューノグライド: trash chosen Energy from itself
      const pk = state.pokes[pd.poke];
      if (pk) for (const c of pd.chosen) {
        if (pk.energies.includes(c)) emitMove(state, c, 'trash', { category: 'trash' });
      }
      return;
    }
    case 'trashFromHand': {
      // Viridian Forest's cost: the chosen hand cards go to the trash, then
      // the effect frame continues with the search step.
      for (const c of pd.chosen) emitMove(state, c, 'trash', { category: 'trash' });
      return;
    }
    case 'playCost': {
      // the agent chose which hand cards pay the trainer's cost
      for (const c of pd.chosen) emitMove(state, c, 'trash', { category: 'trash' });
      const d = pd.trainerDef;
      if (d.kind === 'stadium') pushFx(state, seat, [], { trainerCard: pd.trainerCard }, 'stadiumCard');
      else pushFx(state, seat, d.effect || [], { trainerCard: pd.trainerCard }, 'trainerCard');
      return;
    }
    case 'attachFromTrash': {
      if (pd.chosen.length) {
        let targets = [state.players[seat].active, ...state.players[seat].bench].filter(x => x != null);
        if (pd.target === 'bench') targets = [...state.players[seat].bench];
        if (!targets.length) return;
        state.pending = { seat, kind: 'selectPoke', purpose: 'attachTarget', candidates: targets, min: 1, max: 1, chosen: [], attachCards: [...pd.chosen] };
      }
      return;
    }
    case 'attachFromHandSelf': {
      if (pd.chosen.length && state.pokes[pd.poke]) {
        emitMove(state, pd.chosen[0], 'attached', { poke: pd.poke, category: 'attach' });
      }
      return;
    }
    case 'moveEnergySource': {
      if (!pd.chosen.length) return; // finished moving (or nothing chosen)
      const src = pd.chosen[0];
      const pk = state.pokes[src];
      if (!pk) return;
      const energies = pk.energies.filter(c => !pd.moveSpec.basicOnly || defOf(state, c).kind === 'basicEnergy');
      if (!energies.length) return;
      state.pending = { seat, kind: 'selectAttachedEnergy', purpose: 'moveEnergyCard', candidates: energies, min: 1, max: 1, chosen: [], sourcePoke: src, moved: pd.moved, moveSpec: pd.moveSpec };
      return;
    }
    case 'moveEnergyCard': {
      if (!pd.chosen.length) return;
      const P2 = state.players[seat];
      let dests = [P2.active, ...P2.bench].filter(x => x != null && x !== pd.sourcePoke);
      if (pd.moveSpec.to === 'active') dests = [P2.active].filter(x => x != null && x !== pd.sourcePoke);
      if (!dests.length) return;
      state.pending = { seat, kind: 'selectPoke', purpose: 'moveEnergyDest', candidates: dests, min: 1, max: 1, chosen: [], card: pd.chosen[0], sourcePoke: pd.sourcePoke, moved: pd.moved, moveSpec: pd.moveSpec };
      return;
    }
    case 'moveEnergyDest': {
      if (!pd.chosen.length) return;
      emitMove(state, pd.card, 'attached', { poke: pd.chosen[0], category: 'attach' });
      // Double Dragon Energy's printed rule: if it is attached to a
      // non-Dragon Pokémon, it is discarded. A move effect (Energy
      // Switch / N's Plan) can put it there; the trash follows at once.
      const cd = defOf(state, pd.card);
      if (cd.attachRestriction && state.pokes[pd.chosen[0]]
        && !cd.attachRestriction.types.includes(pokeDef(state, state.pokes[pd.chosen[0]]).type)) {
        emitMove(state, pd.card, 'trash', { category: 'trash' });
      }
      const moved = pd.moved + 1;
      const spec = pd.moveSpec;
      if (moved < spec.count) {
        const srcs = moveEnergySources(state, seat, spec);
        if (srcs.length) {
          state.pending = { seat, kind: 'selectPoke', purpose: 'moveEnergySource', candidates: srcs, min: moved >= spec.min ? 0 : 1, max: 1, chosen: [], moved, moveSpec: spec };
        }
      }
      return;
    }
    case 'trashInPlay': {
      // フィールドブロアー: chosen Tools / the Stadium go to their
      // owners' trash (emitMove routes by card owner).
      for (const c of pd.chosen) emitMove(state, c, 'trash', { category: 'trash' });
      return;
    }
    case 'attachFromHandTyped': {
      // レシラム「ターボブレイズ」: the chosen Energy goes to a chosen
      // Pokémon of the declared type.
      if (!pd.chosen.length) return;
      const P2 = state.players[seat];
      const targets = [P2.active, ...P2.bench].filter(x => x != null)
        .filter(pi => pokeDef(state, state.pokes[pi]).type === pd.targetType);
      if (!targets.length) return;
      state.pending = { seat, kind: 'selectPoke', purpose: 'attachTarget', candidates: targets, min: 1, max: 1, chosen: [], attachCard: pd.chosen[0] };
      return;
    }
    case 'thortonField': {
      if (!pd.chosen.length) return;
      const candidates = state.players[seat].trash.filter(c => isBasicPokemon(state, c));
      if (!candidates.length) return;
      state.pending = { seat, kind: 'selectCards', purpose: 'thortonTrash', zone: 'trash', candidates, min: 1, max: 1, chosen: [], fieldPoke: pd.chosen[0] };
      return;
    }
    case 'thortonTrash': {
      if (!pd.chosen.length || !state.pokes[pd.fieldPoke]) return;
      swapBasicWithTrash(state, seat, pd.fieldPoke, pd.chosen[0]);
      return;
    }
    case 'akamatsuSearch': {
      if (pd.chosen.length === 0) { if (pd.shuffleAfter) shuffleDeck(state, seat); return; }
      state.pending = { seat, kind: 'akamatsuAssign', found: [...pd.chosen], shuffleAfter: pd.shuffleAfter };
      return;
    }
    case 'shakeTarget': {
      // ぐんぐんシェイク: search the deck for a card that evolves
      // from the chosen Pokémon. Finding none still ends the turn.
      const poke = pd.chosen[0];
      const topName = pokeDef(state, state.pokes[poke]).name;
      const candidates = state.players[seat].deck.filter(c => defOf(state, c).evolvesFrom === topName);
      if (!candidates.length) {
        shuffleDeck(state, seat);
        state.endTurnRequested = true;
        return;
      }
      state.pending = { seat, kind: 'selectCards', purpose: 'shakeEvolve', zone: 'deck', candidates, min: 0, max: 1, chosen: [], poke };
      return;
    }
    case 'shakeEvolve': {
      // The evolution ignores the usual restrictions (first turn /
      // just played), per the printed text. Declining also ends the
      // turn (official Q&A).
      if (pd.chosen.length) evolvePoke(state, pd.poke, pd.chosen[0]);
      shuffleDeck(state, seat);
      state.endTurnRequested = true;
      return;
    }
    case 'hourglassAttach': {
      // 力の砂時計: the optional end-of-turn attach from the trash,
      // then the end of the turn resumes (without re-offering).
      if (pd.chosen.length && state.pokes[pd.poke]) {
        emitMove(state, pd.chosen[0], 'attached', { poke: pd.poke, category: 'attach' });
      }
      doEndTurn(state, true);
      return;
    }
  }
}

// Pokémon that could give up an Energy for an fx:effect.moveEnergy
// step: on the required side of the field, holding an eligible Energy,
// with a legal destination existing.
function moveEnergySources(state, seat, spec) {
  const P = state.players[seat];
  const pokes = spec.from === 'bench' ? [...P.bench] : [P.active, ...P.bench].filter(x => x != null);
  return pokes.filter(pi => {
    const pk = state.pokes[pi];
    if (!pk) return false;
    if (!pk.energies.some(c => !spec.basicOnly || defOf(state, c).kind === 'basicEnergy')) return false;
    if (spec.to === 'active') return P.active != null && P.active !== pi;
    return [P.active, ...P.bench].some(x => x != null && x !== pi);
  });
}

// ネジキ (fx:effect.swapBasicWithTrash): the Basic Pokémon in play and
// the Basic Pokémon in the trash trade places. Everything attached to /
// on the in-play Pokémon — Energies, Tool, damage counters, special
// conditions, effect records, entry stamps — is inherited by the one
// coming in; the one going out is trashed. The incoming Pokémon was not
// played from the hand, so on-play triggered Abilities do not fire.
// A Double Dragon Energy inherited by a non-Dragon Pokémon is trashed
// by its own printed rule. If the inherited damage reaches the new
// Pokémon's HP, the KO is processed by the usual check after the step.
function swapBasicWithTrash(state, seat, fieldInst, trashInst) {
  const P = state.players[seat];
  const pk = state.pokes[fieldInst];
  const spot = P.active === fieldInst ? 'active' : 'bench';
  P.trash.splice(P.trash.indexOf(trashInst), 1);
  for (const c of pk.stack) P.trash.push(c);
  pk.stack = [trashInst];
  pk.inst = trashInst;
  delete state.pokes[fieldInst];
  state.pokes[trashInst] = pk;
  if (spot === 'active') P.active = trashInst;
  else P.bench[P.bench.indexOf(fieldInst)] = trashInst;
  emit(state, 'pokemon.swapWithTrash', { seat, out: fieldInst, into: trashInst, spot });
  const nd = pokeDef(state, pk);
  for (const e of [...pk.energies]) {
    const ed = defOf(state, e);
    if (ed.attachRestriction && !ed.attachRestriction.types.includes(nd.type)) {
      emitMove(state, e, 'trash', { category: 'trash' });
    }
  }
}

function swapActiveWithBench(state, seat, benchPoke) {
  const P = state.players[seat];
  const old = P.active;
  P.bench.splice(P.bench.indexOf(benchPoke), 1);
  P.bench.push(old);
  P.active = benchPoke;
  state.pokes[benchPoke].activeSeq = nextSeq(state);
  // a Pokémon leaving the Active spot loses special conditions and attack effects on it (Q&A[176][178])
  if (state.pokes[old]) {
    if (state.pokes[old].status) setStatus(state, old, null);
    state.pokes[old].cantAttack = null;
    state.pokes[old].shield = null;
  }
  emit(state, 'pokemon.switch', { seat, out: old, into: benchPoke });
}

// Put an evolution card on top of a Pokémon's stack (shared by the
// normal evolve action and ぐんぐんシェイク's deck-search evolution).
function evolvePoke(state, pokeInst, card) {
  const pk = state.pokes[pokeInst];
  emitMove(state, card, 'under', { poke: pokeInst, category: 'evolve' });
  // move evolution card to top of stack: emitMove put it at bottom via 'under'; fix stack order:
  pk.stack.splice(pk.stack.indexOf(card), 1);
  pk.stack.push(card);
  pk.evolvedTurn = state.turnCount;
  pk.evolvedSeq = nextSeq(state);
  statusSet(state, pokeInst, []); // evolution cures all special conditions
  emit(state, 'pokemon.evolve', { poke: pokeInst, card, toDef: defOf(state, card).id });
}

function markAbilityUsed(state, seat, pokeInst, ab) {
  const P = state.players[seat];
  const pk = state.pokes[pokeInst];
  if ((ab.conditions || []).includes('fx:condition.oncePerTurn') && pk) pk.abilityUsedTurn[ab.name] = state.turnCount;
  if ((ab.conditions || []).includes('fx:condition.nameOncePerTurn')) P.abilityNameUsed[ab.name] = state.turnCount;
  if (ab.vstarPower) setMarker(state, seat, 'vstarUsed', true);
}

function applyMain(state, o) {
  const seat = state.current;
  const P = state.players[seat];
  switch (o.kind) {
    case 'playBasic': {
      emitMove(state, o.card, 'bench', { category: 'play' });
      // triggered abilities (on play to bench from hand)
      const d = defOf(state, o.card);
      {
        for (const ab of d.abilities || []) {
          if (ab.kind === 'triggered' && ab.trigger === 'fx:trigger.onPlayToBenchFromHand') {
            if (abilitySuppressed(state, o.card, ab)) continue;
            if (!abilityUsable(state, seat, o.card, ab)) continue;
            if (ab.optional) {
              state.pending = { seat, kind: 'confirmAbility', poke: o.card, ability: ab, abilityName: ab.name };
            } else {
              markAbilityUsed(state, seat, o.card, ab);
              pushFx(state, seat, ab.effect || [], { poke: o.card }, 'none');
            }
          }
        }
      }
      return;
    }
    case 'evolve': {
      evolvePoke(state, o.poke, o.card);
      return;
    }
    case 'attachEnergy': {
      emitMove(state, o.card, 'attached', { poke: o.poke, category: 'attach' });
      P.energyAttached = true;
      return;
    }
    case 'attachTool': {
      emitMove(state, o.card, 'attached', { poke: o.poke, asTool: true, category: 'attach' });
      return;
    }
    case 'playTrainer': {
      const d = defOf(state, o.card);
      emitMove(state, o.card, 'stack', { category: 'play' });
      if (d.kind === 'supporter') P.supporterUsed = true;
      if (d.kind === 'stadium') P.stadiumUsed = true;
      if (d.playCost && d.playCost.fx === 'fx:cost.trashFromHand') {
        // the cost is a decision: the agent picks which hand cards to trash
        state.pending = {
          seat, kind: 'selectCards', purpose: 'playCost', zone: 'hand',
          candidates: [...P.hand], min: d.playCost.count, max: d.playCost.count, chosen: [],
          trainerCard: o.card, trainerDef: d,
        };
        return;
      }
      if (d.kind === 'stadium' && d.sides) {
        // Parallel City: the player chooses which side faces them before
        // the stadium is placed.
        state.pending = { seat, kind: 'stadiumSide', trainerCard: o.card };
        return;
      }
      if (d.kind === 'stadium') pushFx(state, seat, [], { trainerCard: o.card }, 'stadiumCard');
      else pushFx(state, seat, d.effect || [], { trainerCard: o.card }, 'trainerCard');
      return;
    }
    case 'useAbility': {
      const d = pokeDef(state, state.pokes[o.poke]);
      const ab = (d.abilities || []).find(a => a.name === o.ability);
      markAbilityUsed(state, seat, o.poke, ab);
      pushFx(state, seat, ab.effect || [], { poke: o.poke }, 'none');
      // Leafeon V's りょくかさいぼう: using the Ability ends the turn
      // (the flag is consumed by settle once the effect has resolved).
      if (ab.endsTurn) state.endTurnRequested = true;
      return;
    }
    case 'useStadium': {
      const sd = defOf(state, state.stadium);
      P.stadiumUsedTurn = state.turnCount;
      pushFx(state, seat, sd.activated.effect || [], {}, 'none');
      return;
    }
    case 'retreat': {
      const cost = retreatCostOf(state, P.active);
      if (cost > 0) {
        // the payment is a decision: the agent picks which attached
        // energies to trash until the cost is covered
        state.pending = { seat, kind: 'payRetreat', poke: P.active, benchTarget: o.poke, cost, paid: [], paidUnits: 0 };
        return;
      }
      swapActiveWithBench(state, seat, o.poke);
      P.retreated = true;
      return;
    }
    case 'attack': {
      const attacker = P.active;
      const d = pokeDef(state, state.pokes[attacker]);
      let atkDef, label;
      if (o.copyFrom) {
        const sd = defOf(state, o.copyFrom);
        atkDef = sd.attacks[o.attackIndex];
        label = atkDef.name;
        emit(state, 'attack.declare', { seat, poke: attacker, attack: 'りゅうむそう', copied: { from: o.copyFrom, attack: label } });
      } else {
        atkDef = (d.attacks || []).find(a => a.name === o.attackName);
        label = atkDef.name;
        emit(state, 'attack.declare', { seat, poke: attacker, attack: label });
      }
      if (atkDef.gx) setMarker(state, seat, 'gxUsed', true);
      // Confusion: flip a coin when attacking. Tails — the attack fails and
      // the attacker puts 3 damage counters on itself; the turn ends.
      if (hasStatus(state.pokes[attacker], 'confused')) {
        if (coinFlip(state, 'confusion') === 'tails') {
          state.fxCause = 'counter';
          setDamage(state, attacker, state.pokes[attacker].damage + 30);
          state.endTurnRequested = true;
          return;
        }
      }
      const steps = [];
      if (atkDef.damage || atkDef.damageTimes) steps.push({ fx: 'fx:effect.attackDamage', atk: atkDef });
      steps.push(...(atkDef.effect || []));
      state.fxCause = 'attack';
      pushFx(state, seat, steps, { poke: attacker, attack: atkDef }, 'attack');
      return;
    }
    case 'endTurn': {
      state.endTurnRequested = true;
      return;
    }
  }
}
// ---------- effect interpreter ----------
function pushFx(state, seat, steps, ctx, onDone) {
  state.fxStack.push({ seat, steps, i: 0, ctx, onDone });
  pump(state);
}
// True while an attack's steps are still resolving. KO processing is the
// LAST step of an attack (manual A-01, step 7), so checkKOs must not run
// while an attack frame is on the stack: the attack's remaining steps
// (self-damage, bench target choices) apply to the field as it was, and
// Knocked Out Pokémon leave play only once the whole attack has resolved.
function attackInProgress(state) {
  return state.fxStack.some(f => f.onDone === 'attack');
}
function pump(state) {
  while (!state.pending && state.fxStack.length && state.phase !== 'over') {
    const frame = state.fxStack[state.fxStack.length - 1];
    if (frame.i >= frame.steps.length) {
      state.fxStack.pop();
      handleDone(state, frame);
      continue;
    }
    const step = frame.steps[frame.i++];
    execStep(state, frame, step);
    if (!state.pending && !attackInProgress(state)) checkKOs(state);
    // bench excess (みちをふさぐ) interrupts mid-effect, before the next step
    if (!state.pending && state.phase !== 'over') enforceBenchLimit(state);
  }
}
function handleDone(state, frame) {
  if (frame.onDone === 'trainerCard') {
    // A trainer whose card left the stack during its own effect (e.g. Hisuian
    // Heavy Ball becoming a Prize) is not trashed.
    if (state.stack.includes(frame.ctx.trainerCard)) {
      emitMove(state, frame.ctx.trainerCard, 'trash', { category: 'trash' });
    }
  } else if (frame.onDone === 'stadiumCard') {
    if (state.stadium) emitMove(state, state.stadium, 'trash', { category: 'trash' });
    emitMove(state, frame.ctx.trainerCard, 'stadium', { category: 'play' });
    if (state.pendingStadiumSide) {
      state.stadiumSide = state.pendingStadiumSide;
      state.pendingStadiumSide = null;
      emit(state, 'stadium.side', { card: frame.ctx.trainerCard, side: state.stadiumSide });
    }
  } else if (frame.onDone === 'attack') {
    state.endTurnRequested = true;
  }
}

function execStep(state, frame, step) {
  const seat = frame.seat;
  const P = state.players[seat];
  const O = state.players[1 - seat];
  switch (step.fx) {
    case 'fx:effect.draw': drawCards(state, seat, step.count); return;
    case 'fx:effect.drawUntil': drawCards(state, seat, Math.max(0, step.count - P.hand.length)); return;
    case 'fx:effect.trashHandAll':
      for (const c of [...P.hand]) emitMove(state, c, 'trash', { category: 'trash' });
      return;
    case 'fx:effect.mill': {
      const n = Math.min(step.count, P.deck.length);
      for (let i = 0; i < n; i++) emitMove(state, P.deck[0], 'trash', { category: 'trash' });
      return;
    }
    case 'fx:effect.millAttachEnergyToSelf': {
      const n = Math.min(step.count, P.deck.length);
      const milled = [];
      for (let i = 0; i < n; i++) { const c = P.deck[0]; milled.push(c); emitMove(state, c, 'trash', { category: 'trash' }); }
      for (const c of milled) {
        const d = defOf(state, c);
        if ((d.kind === 'basicEnergy' || d.kind === 'specialEnergy') && state.pokes[frame.ctx.poke]) {
          emitMove(state, c, 'attached', { poke: frame.ctx.poke, category: 'attach' });
        }
      }
      return;
    }
    case 'fx:effect.searchDeck': {
      let candidates = P.deck.filter(c => matchFilter(state, c, step.filter));
      let min = step.min || 0;
      let max = step.max || 1;
      if (step.dest === 'bench') {
        // Entry cap: a Pokémon that would exceed the Bench limit never
        // enters play — it is not offered as a pick and stays in the deck
        // (Battle VIP Pass with 4 on the Bench can put out only 1). This
        // is distinct from the trim-down procedure (trashExcessBench),
        // which exists only for when the limit itself shrinks.
        const space = benchLimit(state, seat) - P.bench.length;
        if (space <= 0) candidates = [];
        else { max = Math.min(max, space); min = Math.min(min, max); }
      }
      if (!candidates.length) { if (step.shuffleAfter) shuffleDeck(state, seat); return; }
      state.pending = { seat, kind: 'selectCards', purpose: 'searchDeck', zone: 'deck', candidates, min, max, chosen: [], dest: step.dest, shuffleAfter: step.shuffleAfter };
      return;
    }
    case 'fx:effect.trashFromHandChosen': {
      // Viridian Forest's cost, as an effect step: the player chooses the
      // cards, the frame continues with the search afterwards.
      const n = step.count || 1;
      if (P.hand.length < n) return; // cannot pay; the option gate normally prevents this
      state.pending = { seat, kind: 'selectCards', purpose: 'trashFromHand', zone: 'hand', candidates: [...P.hand], min: n, max: n, chosen: [] };
      return;
    }
    case 'fx:effect.akamatsuSearch': {
      const candidates = P.deck.filter(c => defOf(state, c).kind === 'basicEnergy');
      if (!candidates.length) { shuffleDeck(state, seat); return; }
      state.pending = { seat, kind: 'selectCards', purpose: 'akamatsuSearch', zone: 'deck', candidates, min: 0, max: 2, chosen: [], distinctTypes: true, shuffleAfter: true };
      return;
    }
    case 'fx:effect.selectFromZone': {
      const zone = zoneCards(state, step.owner === 'opponent' ? 1 - seat : seat, step.zone);
      const candidates = zone.filter(c => matchFilter(state, c, step.filter));
      if (!candidates.length) { if (step.shuffleAfter) shuffleDeck(state, seat); return; }
      state.pending = { seat, kind: 'selectCards', purpose: 'selectFromZone', zone: step.zone, candidates, min: step.min || 0, max: step.max || 1, chosen: [], dest: step.dest, shuffleAfter: step.shuffleAfter };
      return;
    }
    case 'fx:effect.damageBenchChosen': {
      if (!O.bench.length) return;
      state.pending = { seat, kind: 'selectPoke', purpose: 'damageBench', candidates: [...O.bench], min: Math.min(step.count, O.bench.length), max: Math.min(step.count, O.bench.length), chosen: [], amount: step.amount, oppSeat: 1 - seat };
      return;
    }
    case 'fx:effect.damageChosenPokemon': {
      const targets = [O.active, ...O.bench].filter(x => x != null);
      if (!targets.length) return;
      const n = Math.min(step.count, targets.length);
      state.pending = { seat, kind: 'selectPoke', purpose: 'damageChosen', candidates: targets, min: n, max: n, chosen: [], amount: step.amount, oppSeat: 1 - seat, attacker: frame.ctx.poke };
      return;
    }
    case 'fx:effect.distributeCounters': {
      if (!O.bench.length) return;
      state.pending = { seat, kind: 'distribute', targets: [...O.bench], remaining: step.count, oppSeat: 1 - seat };
      return;
    }
    case 'fx:effect.trashAllOwnEnergy': {
      const pk = state.pokes[frame.ctx.poke];
      if (pk) for (const e of [...pk.energies]) emitMove(state, e, 'trash', { category: 'trash' });
      return;
    }
    case 'fx:effect.applyStatus': {
      // Alolan Grimer's どくのいき: the condition lands only on heads.
      if (step.coinFlip && coinFlip(state, 'attackCoin') === 'tails') return;
      const t = step.target.owner === 'opponent' ? O.active : P.active;
      if (t != null) {
        setStatus(state, t, step.status);
        // Mega Dragalge ex's デッドリーポイズン: this poison places a
        // custom number of counters at Pokémon Check (official Q&A: a
        // later normal poison overwrites it back to 1).
        if (step.status === 'poisoned' && state.pokes[t]) {
          state.pokes[t].poisonPerCheck = step.poisonCounters || 1;
        }
      }
      return;
    }
    case 'fx:effect.setSelfShield':
      if (state.pokes[frame.ctx.poke]) {
        state.pokes[frame.ctx.poke].shield = { kind: step.shield, amount: step.amount || 0, oppTurnsAtSet: state.players[1 - seat].turnsTaken, erasable: true };
      }
      return;
    case 'fx:effect.trashOwnEnergyChosen': {
      const pk = state.pokes[frame.ctx.poke];
      if (!pk || !pk.energies.length) return;
      // filterEnergyType (レシラム「ぐれんのつばさ」: a Fire Energy):
      // a Special Energy providing every type while attached to a
      // matching Pokémon (Double Dragon Energy) counts as that type.
      const bearerType = pokeDef(state, pk).type;
      const candidates = pk.energies.filter(e => {
        if (!step.filterEnergyType) return true;
        const ed = defOf(state, e);
        if (ed.energyType === step.filterEnergyType) return true;
        return ed.kind === 'specialEnergy' && ed.provides && ed.provides.types === 'any'
          && bearerType === ed.provides.requiresType;
      });
      if (!candidates.length) return;
      const n = Math.min(step.count || 1, candidates.length);
      state.pending = { seat, kind: 'selectAttachedEnergy', purpose: 'trashChosen', poke: frame.ctx.poke, candidates, min: n, max: n, chosen: [] };
      return;
    }
    case 'fx:effect.setSelfAttackLock':
      // A self-imposed attack-use prohibition is NOT an erasable attack
      // effect (official Q&A: がんくつタックル — Pokémon Ranger does not
      // lift it), so the record is stamped erasable: false.
      if (state.pokes[frame.ctx.poke]) state.pokes[frame.ctx.poke].cantAttack = { name: step.attack, ownerTurns: P.turnsTaken, erasable: false };
      return;
    case 'fx:effect.setPlayerLock': {
      const tSeat = step.target === 'opponent' ? 1 - seat : seat;
      state.players[tSeat].locks.push({ kind: step.lock, targetTurnsAtSet: state.players[tSeat].turnsTaken, erasable: true });
      emit(state, 'lock.set', { seat: tSeat, lock: step.lock });
      return;
    }
    case 'fx:effect.switchOpponentActive': {
      if (!O.bench.length) { frame.ctx.switchedOpp = false; return; }
      state.pending = { seat, kind: 'selectPoke', purpose: 'switchOpp', candidates: [...O.bench], min: 1, max: 1, chosen: [], oppSeat: 1 - seat, frame };
      return;
    }
    case 'fx:effect.switchSelfActive': {
      if (step.requiresPreviousSwitch && !frame.ctx.switchedOpp) return;
      if (!P.bench.length) return;
      state.pending = { seat, kind: 'selectPoke', purpose: 'switchSelf', candidates: [...P.bench], min: 1, max: 1, chosen: [], frame };
      return;
    }
    case 'fx:effect.switchSelfWithBench': {
      if (!P.bench.length) return;
      state.pending = { seat, kind: 'selectPoke', purpose: 'switchSelf', candidates: [...P.bench], min: 1, max: 1, chosen: [], frame };
      return;
    }
    case 'fx:effect.healChosen': {
      const targets = step.selfOnly
        ? [frame.ctx.poke].filter(x => x != null && state.pokes[x])
        : (step.zone === 'bench' ? P.bench : [P.active, ...P.bench]).filter(x => x != null);
      if (!targets.length) return;
      state.pending = { seat, kind: 'selectPoke', purpose: 'heal', candidates: targets, min: 0, max: step.count, chosen: [] };
      return;
    }
    case 'fx:effect.returnSelfToHand':
      if (state.pokes[frame.ctx.poke]) removePoke(state, frame.ctx.poke, 'hand', 'return');
      return;
    case 'fx:effect.trashSelfAndAttached':
      if (state.pokes[frame.ctx.poke]) removePoke(state, frame.ctx.poke, 'trash', 'trash');
      return;
    case 'fx:effect.trashStadium':
      if (state.stadium) emitMove(state, state.stadium, 'trash', { category: 'trash' });
      return;
    case 'fx:effect.trashToolsAndSpecialEnergy': {
      const T = state.players[step.owner === 'opponent' ? 1 - seat : seat];
      for (const pi of [T.active, ...T.bench].filter(x => x != null)) {
        const pk = state.pokes[pi];
        if (pk.tool) emitMove(state, pk.tool, 'trash', { category: 'trash' });
        for (const e of [...pk.energies]) if (defOf(state, e).kind === 'specialEnergy') emitMove(state, e, 'trash', { category: 'trash' });
      }
      return;
    }
    case 'fx:effect.lostZoneOneFromCategories': {
      const candidates = lostZoneCandidates(state, seat);
      if (!candidates.length) return;
      state.pending = { seat, kind: 'selectCards', purpose: 'lostZoneOne', candidates, min: 1, max: 1, chosen: [] };
      return;
    }
    case 'fx:effect.clearAttackEffects': clearAttackEffects(state); return;
    case 'fx:effect.extraTurn': state.extraTurnPending = true; return;
    case 'fx:effect.shuffleHandIntoDeckBoth':
      // Default (Nanjamo/Marnie): shuffle your hand and put it on the
      // BOTTOM of your deck; the rest of the deck keeps its order.
      // With returnTo:'shuffle' (N): the hand goes back INTO the deck
      // and the whole deck is shuffled.
      for (const s of [0, 1]) {
        const PP = state.players[s];
        const handCards = [...PP.hand];
        for (const c of handCards) emitMove(state, c, 'deck', { category: 'return' });
        if (step.returnTo === 'shuffle') { shuffleDeck(state, s); continue; }
        const tail = PP.deck.splice(PP.deck.length - handCards.length, handCards.length);
        shuffleInPlace(state.rng, tail);
        PP.deck.push(...tail);
        emit(state, 'deck.shuffle', { seat: s, order: [...PP.deck] });
      }
      return;
    case 'fx:effect.shuffleHandIntoDeckSelf': {
      // Lillie's Determination: only the player's own hand goes back
      // into their deck, which is then shuffled.
      const handCards = [...P.hand];
      for (const c of handCards) emitMove(state, c, 'deck', { category: 'return' });
      shuffleDeck(state, seat);
      return;
    }
    case 'fx:effect.drawBothFixed':
      drawCards(state, seat, step.self || 0);
      drawCards(state, 1 - seat, step.opponent || 0);
      return;
    case 'fx:effect.drawFixedConditional': {
      const n = (step.ifOwnPrizesEqual != null && P.prizes.length === step.ifOwnPrizesEqual)
        ? step.thenCount : step.count;
      drawCards(state, seat, n);
      return;
    }
    case 'fx:effect.damageAllOpponentPokemon': {
      // Noivern GX's ばくおんぱGX: every opposing Pokémon takes the
      // damage (Bench: no Weakness/Resistance, per the printed note).
      const targets = [O.active, ...O.bench].filter(x => x != null);
      for (const t of targets) {
        dealDamage(state, seat, t, step.amount, { bench: t !== O.active, attackerPoke: frame.ctx.poke });
      }
      return;
    }
    case 'fx:effect.damageAllOpponentBench': {
      // Salamence ex's ワイドブラスト: every Benched opposing Pokémon
      // takes the damage (Bench: no Weakness/Resistance).
      for (const t of [...O.bench]) {
        dealDamage(state, seat, t, step.amount, { bench: true, attackerPoke: frame.ctx.poke });
      }
      return;
    }
    case 'fx:effect.trashOpponentEnergyChosen': {
      // Alolan Muk's かみくだく: on heads, trash 1 Energy from the
      // opponent's Active Pokémon (the attacking player chooses).
      if (step.coinFlip && coinFlip(state, 'attackCoin') === 'tails') return;
      const t = O.active;
      if (t == null || !state.pokes[t] || !state.pokes[t].energies.length) return;
      const n = Math.min(step.count || 1, state.pokes[t].energies.length);
      state.pending = { seat, kind: 'selectAttachedEnergy', purpose: 'trashChosen', poke: t, candidates: [...state.pokes[t].energies], min: n, max: n, chosen: [] };
      return;
    }
    case 'fx:effect.evolveFromDeck': {
      // ぐんぐんシェイク: choose 1 of your Pokémon, then search your
      // deck for a card that evolves from it. The turn ends whether or
      // not an evolution happens (official Q&A), so every exit from
      // this flow sets endTurnRequested.
      const targets = [P.active, ...P.bench].filter(x => x != null);
      if (!targets.length) { state.endTurnRequested = true; return; }
      state.pending = { seat, kind: 'selectPoke', purpose: 'shakeTarget', candidates: targets, min: 1, max: 1, chosen: [] };
      return;
    }
    case 'fx:effect.moveEnergy': {
      const spec = {
        count: step.count || 1,
        min: step.min != null ? step.min : (step.count || 1),
        basicOnly: !!step.basicOnly, from: step.from || 'any', to: step.to || 'anyOther',
      };
      const srcs = moveEnergySources(state, seat, spec);
      if (!srcs.length) return;
      state.pending = { seat, kind: 'selectPoke', purpose: 'moveEnergySource', candidates: srcs, min: spec.min > 0 ? 1 : 0, max: 1, chosen: [], moved: 0, moveSpec: spec };
      return;
    }
    case 'fx:effect.attachEnergyFromHandToSelf': {
      const candidates = P.hand.filter(c => matchFilter(state, c, step.filter));
      if (!candidates.length) return;
      state.pending = { seat, kind: 'selectCards', purpose: 'attachFromHandSelf', zone: 'hand', candidates, min: 1, max: 1, chosen: [], poke: frame.ctx.poke };
      return;
    }
    case 'fx:effect.drawEqualToOwnPrizesBoth':
      for (const s of [0, 1]) drawCards(state, s, state.players[s].prizes.length);
      return;
    case 'fx:effect.attachFromTrashBasicEnergy': {
      const candidates = P.trash.filter(c => defOf(state, c).kind === 'basicEnergy');
      if (!candidates.length) return;
      const max = Math.min(step.count || 1, candidates.length);
      const min = step.min != null ? Math.min(step.min, max) : max;
      state.pending = { seat, kind: 'selectCards', purpose: 'attachFromTrash', zone: 'trash', candidates, min, max, chosen: [], target: step.target || null };
      return;
    }
    case 'fx:effect.prizePeekSwapBasic': {
      if (!P.prizes.some(c => isBasicPokemon(state, c))) { shufflePrizes(state, seat); return; }
      state.pending = { seat, kind: 'heavyBallPrize', trainerCard: frame.ctx.trainerCard };
      return;
    }
    case 'fx:effect.trashToolsOrStadiumChosen': {
      const candidates = toolsAndStadiumInPlay(state);
      if (!candidates.length) return;
      state.pending = { seat, kind: 'selectCards', purpose: 'trashInPlay', candidates, min: 0, max: Math.min(step.max || 2, candidates.length), chosen: [] };
      return;
    }
    case 'fx:effect.millItemsToHand': {
      // ポケストップ: mill the top cards; Items among them go to the
      // hand, everything else stays in the trash.
      const n = Math.min(step.count || 3, P.deck.length);
      const milled = [];
      for (let i = 0; i < n; i++) { const c = P.deck[0]; milled.push(c); emitMove(state, c, 'trash', { category: 'trash' }); }
      for (const c of milled) {
        if (defOf(state, c).kind === 'item') emitMove(state, c, 'hand', { category: 'search' });
      }
      return;
    }
    case 'fx:effect.attachEnergyFromHandToType': {
      const candidates = P.hand.filter(c => matchFilter(state, c, step.filter));
      if (!candidates.length) return;
      state.pending = { seat, kind: 'selectCards', purpose: 'attachFromHandTyped', zone: 'hand', candidates, min: 1, max: 1, chosen: [], targetType: step.targetType };
      return;
    }
    case 'fx:effect.swapBasicWithTrash': {
      const mine = [P.active, ...P.bench].filter(x => x != null)
        .filter(pi => pokeDef(state, state.pokes[pi]).stage === 'basic');
      if (!mine.length) return;
      state.pending = { seat, kind: 'selectPoke', purpose: 'thortonField', candidates: mine, min: 1, max: 1, chosen: [] };
      return;
    }
    case 'fx:effect.attackDamage': {
      const atk = step.atk;
      const target = O.active;
      if (target == null) return;
      let dmg = atk.damage || 0;
      if (atk.damageTimes && atk.damageTimes.fx === 'fx:value.energyOnBothActives') {
        let n = 0;
        if (P.active) n += energyUnits(state, P.active).length;
        if (O.active) n += energyUnits(state, O.active).length;
        dmg = atk.damageTimes.per * n;
      }
      if (atk.damagePlus && atk.damagePlus.fx === 'fx:value.damageCountersOnSelf') {
        const selfPk = state.pokes[frame.ctx.poke];
        const counters = selfPk ? Math.floor(selfPk.damage / 10) : 0;
        dmg += atk.damagePlus.per * counters;
      }
      if (atk.damagePlus && atk.damagePlus.fx === 'fx:value.damageCountersOnOpponentActive') {
        // Wobbuffet's サイコダメージ: +10 for each damage counter on
        // the opponent's Active Pokémon.
        const oppPk = target != null ? state.pokes[target] : null;
        const counters = oppPk ? Math.floor(oppPk.damage / 10) : 0;
        dmg += atk.damagePlus.per * counters;
      }
      if (atk.damagePlus && atk.damagePlus.fx === 'fx:value.energyOnBothActives') {
        // Ogerpon ex's まんようしぐれ: +30 for each Energy attached to
        // both Active Pokémon (counted in provided units, as with
        // Tapu Lele GX's damageTimes use of the same value).
        let n = 0;
        if (P.active) n += energyUnits(state, P.active).length;
        if (O.active) n += energyUnits(state, O.active).length;
        dmg += atk.damagePlus.per * n;
      }
      if (atk.bonus && evalCondition(state, seat, atk.bonus.condition)) dmg += atk.bonus.add;
      if (atk.coinBonus && atk.coinBonus.fx === 'fx:value.coinBonus') {
        for (let i = 0; i < atk.coinBonus.flips; i++) {
          if (coinFlip(state, 'attackCoin') === 'heads') dmg += atk.coinBonus.per;
        }
      }
      if (atk.coinUntilTails && atk.coinUntilTails.fx === 'fx:value.coinUntilTails') {
        while (coinFlip(state, 'attackCoin') === 'heads') dmg += atk.coinUntilTails.per;
      }
      dealDamage(state, seat, target, dmg, {
        ignoreWR: !!atk.ignoreWeaknessResistance,
        ignoreEffects: !!atk.ignoreDefenderEffects,
        attackerPoke: frame.ctx.poke,
      });
      return;
    }
    case 'fx:effect.damageSelf': {
      // 「このポケモンにも○ダメージ」: damage the attacking Pokémon itself
      // takes as attack damage. When an attack is copied (りゅうむそう),
      // frame.ctx.poke is the borrower, so the borrower takes it.
      if (state.pokes[frame.ctx.poke]) {
        dealDamage(state, seat, frame.ctx.poke, step.amount, { attackerPoke: frame.ctx.poke });
      }
      return;
    }
  }
  throw new Error('unimplemented effect step: ' + step.fx);
}

// ---------- damage / KO ----------
function dealDamage(state, srcSeat, targetInst, amount, opts = {}) {
  const pk = state.pokes[targetInst];
  if (!pk || amount <= 0) return 0;
  const td = pokeDef(state, pk);
  const owner = state.cards[targetInst].owner;
  let dmg = amount;
  // Pokémon Tool damage bonus (ちからのハチマキ): +20 vs opponent's Active, before W/R.
  if (opts.attackerPoke && state.pokes[opts.attackerPoke]) {
    const atkPk = state.pokes[opts.attackerPoke];
    if (atkPk.tool && owner !== srcSeat && targetInst === state.players[owner].active) {
      const toolDef = defOf(state, atkPk.tool);
      if (toolDef.passive && toolDef.passive.fx === 'fx:mechanism.attackDamageBonus') {
        // Choice Band: the bonus applies only when the Defending Pokémon
        // is a Pokémon GX or EX (printed 「ポケモンGX・EX」; modern
        // lowercase-ex and V are NOT included).
        const only = toolDef.passive.onlyVsDefRuleIn;
        if (!only || only.includes(td.rule)) dmg += toolDef.passive.amount;
      }
    }
  }
  const atkType = opts.attackerPoke && state.pokes[opts.attackerPoke]
    ? pokeDef(state, state.pokes[opts.attackerPoke]).type : null;
  // Parallel City (red side facing the attacker's owner): damage dealt by
  // that player's Grass/Fire/Water Pokémon is reduced by 20, applied
  // BEFORE weakness/resistance (official Q&A). Attack sub-effect steps
  // that pass no explicit attacker are still attacks by the Active
  // Pokémon, so its type is used for THIS check only (the weakness/
  // resistance behaviour of those steps is unchanged).
  const red = stadiumRedFaces(state, srcSeat);
  if (red) {
    const redAtkType = atkType
      || (state.players[srcSeat].active && state.pokes[state.players[srcSeat].active]
        ? pokeDef(state, state.pokes[state.players[srcSeat].active]).type : null);
    if (redAtkType && red.types.includes(redAtkType)) {
      dmg = Math.max(0, dmg - red.amount);
      if (dmg <= 0) return 0;
    }
  }
  if (!opts.bench && !opts.ignoreWR) {
    if (td.weakness && atkType === td.weakness.type) dmg *= td.weakness.mult;
    if (td.resistance && atkType === td.resistance.type) dmg = Math.max(0, dmg - td.resistance.amount);
  }
  if (dmg <= 0) return 0;
  if (!opts.ignoreEffects) {
    if (td.tera && opts.bench) return 0; // Tera: no attack damage while Benched
    // shield (おんみつひこう): covers exactly the opponent's next turn,
    // counted in the opponent's own turns (extra turns do not extend it).
    // The counter alone stays at +1 through the owner's following turn,
    // so the window must also require that the opponent is the turn
    // player — otherwise the shield leaks into the owner's own turn
    // (e.g. it would eat the recoil of the owner's own copied attack,
    // 差異#41).
    const shieldWindow = !!pk.shield && state.current === 1 - owner
      && state.players[1 - owner].turnsTaken === pk.shield.oppTurnsAtSet + 1;
    if (pk.shield && pk.shield.kind === 'noDamageFromBasics'
      && shieldWindow) {
      const ad = opts.attackerPoke && state.pokes[opts.attackerPoke] ? pokeDef(state, state.pokes[opts.attackerPoke]) : null;
      if (ad && ad.stage === 'basic') return 0;
    }
    // Hisuian Goodra VSTAR's アイアンローリング: damage this Pokémon
    // takes from attacks during the opponent's next turn is reduced by
    // 80 (applied after Weakness/Resistance, per the printed timing).
    if (pk.shield && pk.shield.kind === 'damageReduction'
      && shieldWindow) {
      dmg = Math.max(0, dmg - pk.shield.amount);
      if (dmg <= 0) return 0;
    }
  }
  state.fxCause = 'attack';
  setDamage(state, targetInst, pk.damage + dmg);
  return dmg;
}

function endGame(state, winner, reason) {
  state.phase = 'over';
  state.winner = winner;
  state.winReason = reason;
  state.pending = null;
  emit(state, 'game.end', { winner, reason });
}

function checkKOs(state) {
  if (state.phase === 'over') return;
  const kos = Object.values(state.pokes).filter(pk => pk.damage >= pokeDef(state, pk).hp);
  if (kos.length) {
    // Simultaneous processing: every KO'd Pokémon leaves play first, then
    // each player takes all the Prizes they are owed, then the win check
    // runs once. If both players meet win conditions at the same time,
    // the player meeting MORE conditions wins; equal counts are a draw.
    const prizeOwed = [0, 0]; // per taker seat
    for (const pk of kos) {
      if (!state.pokes[pk.inst]) continue;
      const owner = state.cards[pk.inst].owner;
      if (state.current !== owner) {
        state.players[owner].koFlagTurn = state.turnCount;
        if (state.fxCause === 'attack') state.players[owner].koByAttackFlagTurn = state.turnCount;
      }
      prizeOwed[1 - owner] += pokeDef(state, pk).prizes;
      emit(state, 'pokemon.knockedOut', { poke: pk.inst, seat: owner });
      removePoke(state, pk.inst, 'trash', 'knockout');
    }
    for (const taker of [0, 1]) {
      const tp = state.players[taker];
      for (let i = 0; i < prizeOwed[taker] && tp.prizes.length; i++) {
        emitMove(state, tp.prizes[0], 'hand', { category: 'prize' });
      }
    }
    const tookAll = [0, 1].map(s => state.players[s].prizes.length === 0);
    const noPoke = [0, 1].map(s => !state.players[s].active && state.players[s].bench.length === 0);
    const score = [0, 1].map(s => (tookAll[s] ? 1 : 0) + (noPoke[1 - s] ? 1 : 0));
    if (score[0] !== score[1]) {
      const w = score[0] > score[1] ? 0 : 1;
      endGame(state, w, tookAll[w] ? 'prizes' : 'noPokemon');
      return;
    }
    if (score[0] > 0) { endGame(state, null, 'draw'); return; }
  }
  if (!state.pending && state.phase === 'main' && enforceBenchLimit(state)) {
    // Bench trim precedes promotion: when a KO also drops a bench limit
    // (e.g. ゼロの大空洞 losing its only Tera Pokémon), the official Q&A
    // orders the trim first — the new Active is chosen from the survivors.
    return;
  }
  if (!state.pending && state.phase === 'main') {
    // When both Actives are Knocked Out at the same time, the player who
    // will take the next turn promotes first (manual D, step 5). With an
    // extra turn pending, the current player is also the next player.
    const nextSeat = state.extraTurnPending ? state.current : 1 - state.current;
    for (const s of [nextSeat, 1 - nextSeat]) {
      const P = state.players[s];
      if (!P.active && P.bench.length > 0) { state.pending = { seat: s, kind: 'promote' }; break; }
    }
  }
}

// ---------- turn flow ----------
function startTurn(state, seat) {
  state.turnCount++;
  state.turnOwners[state.turnCount] = seat;
  state.current = seat;
  const P = state.players[seat];
  P.turnsTaken++;
  P.supporterUsed = false;
  P.stadiumUsed = false;
  P.energyAttached = false;
  P.retreated = false;
  emit(state, 'turn.start', { seat, turn: state.turnCount });
  if (P.deck.length === 0) { endGame(state, 1 - seat, 'deckout'); return; }
  drawCards(state, seat, 1, 'draw');
}

// Power Hourglass （力の砂時計）: at the end of your turn, if the
// Pokémon holding it is in the Active spot, you may attach a Basic
// Energy card from your trash to it. Returns the pending spec when
// the choice must be offered, else null.
function hourglassOffer(state) {
  const seat = state.current;
  const P = state.players[seat];
  if (!P.active || !state.pokes[P.active]) return null;
  const pk = state.pokes[P.active];
  if (!pk.tool) return null;
  const td = defOf(state, pk.tool);
  if (!td.passive || td.passive.fx !== 'fx:mechanism.endOfTurnAttachFromTrash') return null;
  const candidates = P.trash.filter(c => defOf(state, c).kind === 'basicEnergy');
  if (!candidates.length) return null;
  return { seat, kind: 'selectCards', purpose: 'hourglassAttach', zone: 'trash', candidates, min: 0, max: 1, chosen: [], poke: P.active };
}

function doEndTurn(state, hourglassDone = false) {
  state.endTurnRequested = false;
  // End-of-turn tool trigger is offered before Pokémon Check; its
  // resolution calls back with hourglassDone so it fires exactly once.
  if (!hourglassDone) {
    const offer = hourglassOffer(state);
    if (offer) { state.pending = offer; return; }
  }
  const skipBetween = state.extraTurnPending;
  state.extraTurnPending = false;
  state.nextSeat = skipBetween ? state.current : 1 - state.current;
  if (!skipBetween) {
    // Pokémon check (turn player's Pokémon first): poison, then burn
    // (damage, then a coin flip to recover), then asleep (coin flip to wake).
    state.fxCause = 'poison';
    for (const s of [state.current, 1 - state.current]) {
      const P = state.players[s];
      for (const pi of [P.active, ...P.bench].filter(x => x != null)) {
        const pk = state.pokes[pi];
        if (!pk) continue;
        if (hasStatus(pk, 'poisoned')) setDamage(state, pi, pk.damage + 10 * (pk.poisonPerCheck || 1));
        if (hasStatus(pk, 'burned')) {
          setDamage(state, pi, pk.damage + 20);
          if (pk.damage < pokeDef(state, pk).hp && coinFlip(state, 'burn') === 'heads') removeStatus(state, pi, 'burned');
        }
        if (hasStatus(pk, 'asleep') && pk.damage < pokeDef(state, pk).hp) {
          if (coinFlip(state, 'asleep') === 'heads') removeStatus(state, pi, 'asleep');
        }
      }
    }
    checkKOs(state);
    if (state.phase === 'over') return;
    if (state.pending) { state.betweenResume = true; return; }
  }
  finishBetweenTurns(state);
}

function finishBetweenTurns(state) {
  const seat = state.current;
  const P = state.players[seat];
  // paralysis recovers at the end of its owner's turn
  for (const pi of [P.active, ...P.bench].filter(x => x != null)) {
    const pk = state.pokes[pi];
    if (pk && hasStatus(pk, 'paralyzed')) removeStatus(state, pi, 'paralyzed');
  }
  // locks expire once the turn they covered has fully passed
  P.locks = P.locks.filter(l => P.turnsTaken <= l.targetTurnsAtSet + 1);
  // shields expire once the covered opponent turn has fully passed
  for (const pk of Object.values(state.pokes)) {
    if (!pk.shield) continue;
    const owner = state.cards[pk.inst].owner;
    if (state.players[1 - owner].turnsTaken > pk.shield.oppTurnsAtSet + 1) pk.shield = null;
  }
  emit(state, 'turn.end', { seat });
  startTurn(state, state.nextSeat);
}

// If either bench exceeds its current limit (みちをふさぐ), force the owner
// to trash down immediately. Returns true when a trim is now pending.
function enforceBenchLimit(state) {
  // Sky Field's printed text: when it leaves play, the trim starts with
  // the stadium owner's side.
  const order = state.lastStadiumOwner != null
    ? [state.lastStadiumOwner, 1 - state.lastStadiumOwner] : [0, 1];
  state.lastStadiumOwner = null;
  for (const s of order) {
    const P = state.players[s];
    const lim = benchLimit(state, s);
    if (P.bench.length > lim) {
      state.pending = { seat: s, kind: 'trashExcessBench', remaining: P.bench.length - lim };
      return true;
    }
  }
  return false;
}

// Settle: run pending consequences until the game waits for a decision.
function settle(state) {
  let guard = 0;
  while (guard++ < 100) {
    if (state.phase === 'over') return;
    if (!attackInProgress(state)) checkKOs(state);
    if (state.phase === 'over') return;
    if (state.pending) return;
    if (state.fxStack.length) { pump(state); continue; }
    // bench excess from みちをふさぐ
    if (enforceBenchLimit(state)) return;
    if (state.phase === 'main' && state.turnCount > 0) {
      for (const s of [0, 1]) {
        const P = state.players[s];
        if (!P.active && P.bench.length === 0) { endGame(state, 1 - s, 'noPokemon'); return; }
      }
    }
    if (state.endTurnRequested) { doEndTurn(state); continue; }
    return;
  }
  throw new Error('settle did not converge');
}

// ---------- observation / projection ----------
function pokeView(state, inst) {
  if (inst == null) return null;
  const pk = state.pokes[inst];
  const d = pokeDef(state, pk);
  return {
    inst, def: d.id, name: d.name, hp: d.hp, damage: pk.damage,
    energies: pk.energies.map(e => defOf(state, e).id),
    tool: pk.tool ? defOf(state, pk.tool).id : null,
    status: pk.status == null ? [] : [...pk.status],
    abilitiesUsed: Object.keys(pk.abilityUsedTurn).filter(n => pk.abilityUsedTurn[n] === state.turnCount),
    // When this Pokémon entered play / last evolved (state.turnCount
    // units): public facts — both players watched them happen — and
    // the raw material a UI needs to say WHY an evolution is not yet
    // legal instead of silently offering nothing.
    enteredTurn: pk.enteredTurn, evolvedTurn: pk.evolvedTurn,
  };
}
function playerView(state, seat, isSelf) {
  const P = state.players[seat];
  return {
    hand: isSelf ? P.hand.map(c => ({ inst: c, def: defOf(state, c).id, name: defOf(state, c).name })) : P.hand.length,
    deckCount: P.deck.length,
    prizesCount: P.prizes.length,
    trash: P.trash.map(c => ({ inst: c, def: defOf(state, c).id, name: defOf(state, c).name })),
    lostZone: P.lostZone.map(c => ({ inst: c, def: defOf(state, c).id, name: defOf(state, c).name })),
    active: pokeView(state, P.active),
    bench: P.bench.map(b => pokeView(state, b)),
    vstarUsed: P.vstarUsed, gxUsed: P.gxUsed,
    // This turn's rights as used-flags (the same style as
    // vstarUsed/gxUsed): a player knows whether they have
    // already attached from hand / played a Supporter /
    // retreated / played a Stadium this turn, and all four
    // are public actions for the opponent too. They describe
    // the CURRENT turn only while it is that seat's turn;
    // startTurn resets them.
    energyAttached: P.energyAttached, supporterUsed: P.supporterUsed,
    retreated: P.retreated, stadiumUsed: P.stadiumUsed,
    // Locks in force on this seat (set by an attack, covering
    // the seat's next turn): public — the attack announces
    // them, and both players know the next turn is constrained.
    locks: P.locks.map(l => l.kind),
  };
}
export function observe(state, seat) {
  const opponent = playerView(state, 1 - seat, false);
  if (state.phase === 'setup') {
    // setup placements are face-down until both players are done
    opponent.active = null;
    opponent.bench = [];
  }
  return {
    you: seat, current: state.current, turn: state.turnCount, phase: state.phase,
    winner: state.winner, winReason: state.winReason,
    // An extra turn granted by an attack (Timeless GX): public —
    // the attack text announces it, and the turn flow shows it.
    extraTurnPending: state.extraTurnPending,
    self: playerView(state, seat, true),
    opponent,
    stadium: state.stadium ? { inst: state.stadium, def: defOf(state, state.stadium).id, name: defOf(state, state.stadium).name } : null,
    pending: state.pending ? { seat: state.pending.seat, kind: state.pending.kind } : null,
  };
}
// Per-seat projection of the event log (that seat's 戯譜): what the seat
// could have known at each point. The full state.log stays internal and
// omniscient (it is the verification artifact); projectLog is the view a
// player/spectator of that seat may see. Masking rules:
//  - deck.shuffle / prizes.shuffle: the resulting order is dropped.
//  - game.setup: the opponent's instance->def mapping is masked.
//  - card.move: an opponent card whose identity has never been public is
//    masked (card: null). A card becomes public when it enters a public
//    zone (in play, attached, under, trash, stadium, the stack, or the
//    Lost Zone).
const PUBLIC_DESTS = ['active', 'bench', 'attached', 'under', 'stadium', 'trash', 'stack', 'lostZone'];
export function projectLog(state, seat) {
  const known = new Set();
  const ownerOf = {};
  const out = [];
  for (const ev of state.log) {
    if (ev.type === 'game.setup') {
      const instances = ev.instances.map(i => {
        ownerOf[i.id] = i.owner;
        if (i.owner === seat) { known.add(i.id); return i; }
        return { id: i.id, def: null, owner: i.owner };
      });
      out.push({ ...ev, instances });
      continue;
    }
    if (ev.type === 'deck.shuffle' || ev.type === 'prizes.shuffle') {
      const { order, ...rest } = ev;
      out.push({ ...rest, count: order.length });
      continue;
    }
    if (ev.type === 'card.move') {
      if (PUBLIC_DESTS.includes(ev.dest)) known.add(ev.card);
      const masked = ownerOf[ev.card] !== seat && !known.has(ev.card);
      out.push(masked ? { ...ev, card: null } : ev);
      continue;
    }
    out.push(ev);
  }
  return out;
}
export function projectState(state) {
  const pokes = {};
  for (const inst of Object.keys(state.pokes).sort()) {
    const pk = state.pokes[inst];
    pokes[inst] = {
      def: pokeDef(state, pk).id, stack: [...pk.stack], damage: pk.damage,
      energies: [...pk.energies], tool: pk.tool, status: pk.status == null ? [] : [...pk.status],
    };
  }
  return {
    players: [0, 1].map(s => {
      const P = state.players[s];
      return {
        deck: [...P.deck], hand: [...P.hand], prizes: [...P.prizes], trash: [...P.trash], lostZone: [...P.lostZone],
        active: P.active, bench: [...P.bench], vstarUsed: P.vstarUsed, gxUsed: P.gxUsed,
      };
    }),
    pokes, stadium: state.stadium, stadiumSide: state.stadiumSide,
    turn: state.turnCount, current: state.current, winner: state.winner,
  };
}
