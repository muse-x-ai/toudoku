// Arena: drives games using ONLY the declared protocol
// (createGame / legalOptions / applyOption / observe / state.log).
import { createGame, legalOptions, applyOption, observe, projectState, matchCostUnits, unitsFromEnergyDefs, evalCondition } from './engine.mjs';
import { CARD_DEFS } from './cards.mjs';
import { checkInvariants } from './invariants.mjs';
import { replayLog, diffProjections } from './replay.mjs';
import { rngNext, shuffleInPlace } from './rng.mjs';
import { traceEnergyScore, OPENING_SHAPE, GAME_SHAPE, OPPONENT_READING, ITEM_LOCK, traceDeclaredPlace, traceDeclaredPlaces, ATTACKER_STANDING, SETUP_LEAD, DASH_PRESENCE, STADIUM_FACING, RANGER_USE, LEAFEON_ABILITY_USE, SEARCHER_PICK_USE, ROUTE_CHAIN_USE, ROUTE_PLAN_USE, ACTIVE_GUARD_USE } from './relations.mjs';
import { traceChain, deckTotalsFor, readZones, declareHandUses, declareCandidateUse } from './chain-prototype.mjs';
import { traceRouteChain } from './route-chains.mjs';
import { tracePlan } from './cross-turn-chains.mjs';
const deckJson = {"cards":{"akamatsu":1,"basic-fire-energy":2,"basic-grass-energy":3,"battle-compressor":1,"budew":1,"carmine":1,"counter-catcher":2,"crobat-v":1,"dedenne-gx":2,"dialga-gx":1,"double-dragon-energy":4,"dragapult-ex":1,"guzma":2,"hisuian-heavy-ball":1,"iono":1,"koraidon-ex":1,"kyurem":1,"latias-ex":1,"marshadow":1,"megaton-blower":1,"muscle-band":2,"mysterious-treasure":4,"noivern-ex":1,"oricorio-gx":1,"path-to-the-peak":1,"professor-sycamore":2,"quick-ball":4,"raihan":2,"regidrago-v":4,"regidrago-vstar":3,"stormy-mountains":1,"sudowoodo":1,"tapu-lele-gx":1,"ultra-ball":1,"vs-seeker":3},"name":"レジドラゴVSTAR(ツワブキ杯2025-10 TOP4 / コライドンex型・仮確定リスト)"};

export function randomAgent(rng) {
  return (state, options) => options[Math.floor(rngNext(rng) * options.length)];
}

// Minimal heuristic agent: prefers (roughly) attacking > evolving > setting up
// basics > attaching energy > draw/search supporters > other trainers >
// abilities > retreat > ending the turn. Selections pick the first candidate.
const KIND_SCORE = {
  attack: 90, evolve: 95, playBasic: 70, attachEnergy: 60, playTrainer: 40,
  useAbility: 35, useStadium: 30, attachTool: 25, retreat: 10, endTurn: -100,
};
// Cost-payment choices (playCost trashes / retreat payment) used to be made
// by the engine with a fixed preference. They are agent decisions now; both
// agents below score them with the OLD preference so A/B comparisons with
// earlier measurements stay meaningful:
//   playCost: evolved Dragon (ワザマシン fodder) > Dragon > energy > other
//   retreat:  basic energy first, Double Dragon Energy last
const PLAYCOST_LABEL_PREF = [
  ['ドラパルトex', 3], ['オンバーンex', 3], ['レジドラゴVSTAR', 3],
  ['レジドラゴV', 2], ['ディアルガGX', 2], ['キュレム', 2], ['ラティアスex', 2],
  ['基本草エネルギー', 1], ['基本炎エネルギー', 1], ['ダブルドラゴンエネルギー', 1],
];
function playCostLabelPref(label) {
  for (const [name, v] of PLAYCOST_LABEL_PREF) if (label === name) return v;
  return 0;
}

export function heuristicAgent() {
  return (state, options, seat) => {
    const obs = observe(state, seat);
    let best = null, bestScore = -Infinity;
    for (const o of options) {
      let s = KIND_SCORE[o.kind] ?? 0;
      if (o.kind === 'playTrainer') {
        const name = o.label;
        if (['プラターヌ博士', 'ゼイユ', 'ナンジャモ', 'キバナ'].includes(name)) {
          s += obs.self.hand.length <= 4 ? 25 : -30; // draw supporters only when low on cards
        }
        if (name === 'グズマ') s += 15;
      }
      if (o.kind === 'attachEnergy' && obs.self.active && o.poke === obs.self.active.inst) s += 15; // charge the attacker
      if (o.kind === 'attack') s += Math.min(o.damage || 0, 200) / 10; // prefer the hardest-hitting attack
      if (o.kind === 'selectPick') {
        // a selection among my own hand cards is a playCost payment
        s = o.card && obs.self.hand.some(c => c.inst === o.card) ? 40 + playCostLabelPref(o.label) * 10 : 50;
      }
      if (o.kind === 'payPick') {
        s = o.label.includes('ダブルドラゴン') ? 20 : o.label.includes('基本') ? 60 : 40; // old auto-payment order
      }
      if (o.kind === 'confirmYes') s = 50;
      if (o.kind === 'bonusDraw') s = 50;
      if (o.kind === 'distributeAdd') {
        // hit the lowest-HP bench target first
        s = 50;
      }
      void obs;
      if (s > bestScore) { bestScore = s; best = o; }
    }
    return best || options[0];
  };
}

// ---------- 回し方の原則ポリシー (guide-principles policy) ----------
// A second frozen ruler, of a deliberately different shape from both
// the tuned policy and the frozen heuristic: ONLY the principles
// written in the two deck-guide score-sheet drafts —
//   Poyonight「レジドラゴの回し方」 (draft rows P#n):
//     goals/.../files/regidrago-scoresheet-draft-poyonight.md
//   よいち「エクストラの草の根メモ 第二葉」 (draft rows Y#n):
//     goals/.../files/regidrago-scoresheet-draft-yoichi.md
// No row or number comes from guidedAgent (the tuned score sheet):
// that separation is the point of this ruler — it answers "what do
// the guides' principles alone play like?", so M-series policies can
// be measured against an opponent that is not a mirror of themselves.
// FROZEN on creation (2026-11-30): never tuned afterwards, exactly
// like heuristicAgent. If a row plays badly, record it; do not fix
// the ruler.
//
// Base kind scale = the scale the drafts themselves state
// (進化 95 / 攻撃 90 / たね出し 70 / エネルギー付け 60 /
// トレーナーズ 40), plus the one base behaviour the drafts name as
// the pre-existing attach row (バトル場優先 +15). Everything the
// drafts do not decide is filled with the minimal naive defaults
// marked NAIVE below:
//   - attack: prefer more damage (damage/10) — NAIVE
//   - selections the drafts are silent on: fixed role tables, or
//     the first candidate where the drafts defer the row itself
//   - レガシースターのタイミング: both drafts leave it 未定, so it
//     falls to the flat ability base (NAIVE 30)
//   - P5 / Y7 (トラッシュのタイミング): the drafts defer the row
//     (対面条件つき・要判断; the mirror has no キリンリキ), so
//     deck->trash picks stay first-candidate (NAIVE)
//   - Y3 / Y4 (2ターンにまたがる計画): only the single-choice
//     shadow is implemented (ハチマキはレジドラゴへ付ける,
//     ドミネートエコーを借りる); the plans themselves span two
//     turns and are NOT expressible in one choice
//   - Y5 (捲り): "自分のバトル場が倒された直後" is read as the
//     observable proxy サイドで負けている (NAIVE proxy)
//   - Y6 (基本エネだけで育てる1体): read as "裏のレジドラゴの
//     育成は基本エネルギーから" — on a bench Regidrago with no
//     basic energy yet, basics come before ダブルドラゴン
//     (NAIVE proxy)
const GUIDE_SUPPORTER_DEFS = new Set(['professor-sycamore', 'carmine', 'iono', 'guzma', 'raihan', 'akamatsu']);
const GUIDE_REGI_DEFS = new Set(['regidrago-v', 'regidrago-vstar']);
const GUIDE_NAME_TO_DEF = new Map([...CARD_DEFS.values()].map(d => [d.name, d.id]));
// P10's fetch order (NAIVE): the supporter I would want next turn —
// draw first, then the switch, then the comeback card.
const GUIDE_FETCH_SUPPORTER = { 'プラターヌ博士': 60, 'グズマ': 58, 'キバナ': 56, 'ゼイユ': 54, 'ナンジャモ': 52, 'アカマツ': 50 };

function guideSelectPick(o, pd, ctx) {
  const { obs, handDef, field, oppField, regiInPlay } = ctx;
  if (!pd) return 50;
  if (pd.kind === 'selectPoke') {
    const mine = field.get(o.poke), opp = oppField.get(o.poke);
    switch (pd.purpose) {
      case 'switchOpp': { // NAIVE: drag the most KO-able (lowest remaining HP)
        const remain = opp ? opp.hp - opp.damage : 999;
        return 100 - remain / 10;
      }
      case 'switchSelf': { // NAIVE: switch in the Regidrago line, charged first
        if (!mine) return 30;
        const base = mine.def === 'regidrago-vstar' ? 60 : mine.def === 'regidrago-v' ? 50 : 30;
        return base + mine.energies.length * 2;
      }
      case 'attachTarget': { // P7's spirit: charge the back Regidrago (NAIVE)
        if (!mine) return 30;
        if (GUIDE_REGI_DEFS.has(mine.def)) return obs.self.active && mine.inst === obs.self.active.inst ? 50 : 60;
        return 30;
      }
      case 'damageBench': case 'damageChosen': { // NAIVE: take the KO when the damage reaches
        const remain = opp ? opp.hp - opp.damage : 999;
        return remain <= (pd.amount || 0) ? 60 : 50 - remain / 10;
      }
      case 'heal': return mine ? 40 + mine.damage / 10 : 40; // NAIVE: heal the most damaged
      default: return 50;
    }
  }
  if (pd.kind === 'selectCards') {
    if (pd.purpose === 'akamatsuSearch' || pd.purpose === 'attachFromTrash') {
      // NAIVE: grass first (the deck's main colour; Y1's 理想は基本草)
      if (o.label === '基本草エネルギー') return 60;
      if (o.label === '基本炎エネルギー') return 55;
      return 50;
    }
    if (pd.zone === 'hand') {
      // playCost (a trash from hand): NAIVE order — energy and
      // goods are spent before Pokémon and supporters.
      const def = CARD_DEFS.get(handDef.get(o.card));
      if (!def) return 40;
      if (def.kind === 'basicEnergy' || def.kind === 'specialEnergy') return 55;
      if (def.kind === 'item' || def.kind === 'stadium') return 40;
      if (def.kind === 'tool') return 35;
      if (def.kind === 'supporter') return 25;
      return 20; // pokemon
    }
    const d = GUIDE_NAME_TO_DEF.get(o.label);
    const def = d ? CARD_DEFS.get(d) : null;
    if (pd.dest === 'trash') return 50; // P5 / Y7 deferred by the drafts: first candidate
    if (pd.dest === 'bench') { // NAIVE: the Regidrago line first
      if (d === 'regidrago-v') return 65;
      if (d === 'latias-ex') return 60;
      return def && def.kind === 'pokemon' ? 45 : 10;
    }
    if (pd.dest === 'hand' && pd.zone === 'deck') { // NAIVE search table: what the board lacks, by role
      if (d === 'regidrago-vstar') return regiInPlay > 0 ? 70 : 30;
      if (d === 'regidrago-v') return 65;
      if (d === 'latias-ex') return 55;
      if (def && def.kind === 'pokemon') return 45;
      if (def && def.kind === 'supporter') return 40;
      if (def && (def.kind === 'item' || def.kind === 'stadium' || def.kind === 'tool')) return 35;
      if (d === 'double-dragon-energy') return 32;
      return 30; // basic energy
    }
    if (pd.dest === 'hand' && pd.zone === 'trash') { // VS Seeker fetch / Legacy Star recovery
      if (d === 'regidrago-vstar') return 70;
      if (d === 'regidrago-v') return 65;
      if (o.label in GUIDE_FETCH_SUPPORTER) return GUIDE_FETCH_SUPPORTER[o.label];
      if (def && def.kind === 'pokemon') return 45;
      if (def && (def.kind === 'item' || def.kind === 'stadium' || def.kind === 'tool')) return 40;
      return 35; // energy
    }
  }
  return 50;
}

export function guideAgent() {
  return (state, options, seat) => {
    const obs = observe(state, seat);
    const myTurn = state.log.reduce((n, e) => n + (e.type === 'turn.start' && e.seat === seat ? 1 : 0), 0);
    const behind = obs.self.prizesCount > obs.opponent.prizesCount;
    const pd = state.pending;
    const handDef = new Map(obs.self.hand.map(c => [c.inst, c.def]));
    const field = new Map(), oppField = new Map();
    for (const pv of [obs.self.active, ...obs.self.bench]) if (pv) field.set(pv.inst, pv);
    for (const pv of [obs.opponent.active, ...obs.opponent.bench]) if (pv) oppField.set(pv.inst, pv);
    const regiInPlay = [obs.self.active, ...obs.self.bench].filter(pv => pv && pv.def === 'regidrago-v').length;

    let best = null, bestScore = -Infinity;
    for (const o of options) {
      let s = 0;
      switch (o.kind) {
        case 'setupActive': case 'setupBench': {
          // the drafts' turn-1 priority (P1/P2) reads the opening placement too
          s = 70;
          const d = handDef.get(o.card);
          if (d === 'regidrago-v') s += 40;
          else if (d === 'latias-ex') s += 30;
          break;
        }
        case 'setupBenchDone': s = 0; break;
        case 'playBasic': {
          s = 70;
          if (myTurn === 1) {
            const d = handDef.get(o.card);
            if (d === 'regidrago-v') s += regiInPlay === 0 ? 40 : 20; // P1 / P3 (Y1 agrees: 2体展開)
            else if (d === 'latias-ex') s += 30;                      // P2
          }
          break;
        }
        case 'evolve': s = 95; break;
        case 'attachEnergy': {
          s = 60;
          const eDef = handDef.get(o.card);
          const tgt = field.get(o.poke);
          const isRegi = !!tgt && GUIDE_REGI_DEFS.has(tgt.def);
          const isActive = !!tgt && !!obs.self.active && tgt.inst === obs.self.active.inst;
          const isBench = !!tgt && !isActive;
          if (isActive) s += 15; // the base the drafts name: バトル場優先 +15
          if (isRegi && isBench && myTurn >= 3) s += 25; // P7: 裏のレジドラゴに毎ターン付ける
          // energy-card choice: P8 prefers ダブルドラゴン; Y6 keeps the
          // bench Regidrago being raised on basics first (NAIVE proxy)
          const benchRegiNoBasic = isRegi && isBench && !tgt.energies.some(e => e === 'basic-grass-energy' || e === 'basic-fire-energy');
          if (benchRegiNoBasic) {
            if (eDef === 'basic-grass-energy' || eDef === 'basic-fire-energy') s += 10;
          } else if (eDef === 'double-dragon-energy') s += 10; // P8
          if (myTurn === 1 && tgt && tgt.def === 'regidrago-v') { // Y1: 1ターン目にレジドラゴVへ、理想は基本草
            s += 20;
            if (eDef === 'basic-grass-energy') s += 10;
          }
          break;
        }
        case 'attachTool': {
          s = 25;
          const tgt = field.get(o.poke);
          if (handDef.get(o.card) === 'muscle-band' && tgt && GUIDE_REGI_DEFS.has(tgt.def)) s += 15; // Y3's expressible shadow
          break;
        }
        case 'playTrainer': {
          s = 40;
          if (o.label === 'バトルサーチャー' && obs.self.trash.some(c => GUIDE_SUPPORTER_DEFS.has(c.def))) s += 20; // P10
          if (behind && (o.label === 'キバナ' || o.label === 'カウンターキャッチャー')) s += 30;                        // Y5 (捲り; NAIVE proxy)
          break;
        }
        case 'useAbility': s = 30; break; // NAIVE flat (レガシースターのタイミングは両草案とも未定)
        case 'useStadium': s = 20; break; // NAIVE
        case 'attack': {
          s = 90 + Math.min(o.damage || 0, 300) / 10; // NAIVE: prefer more damage
          const isTimeless = o.attackName === 'タイムレスGX' || (o.label || '').includes('タイムレスGX');
          if (isTimeless && myTurn === 2) s += 50;    // P6 / Y2: 2ターン目のタイムレスGXを最優先
          if (o.copyFrom !== undefined && (o.label || '').includes('ドミネートエコー')) s += 15; // P9 / Y4 (unnumbered "prefer" → small bonus)
          break;
        }
        case 'retreat': s = 10; break;   // NAIVE
        case 'endTurn': s = -100; break;
        case 'confirmYes': s = 50; break; // NAIVE: use what is offered
        case 'confirmNo': s = 0; break;
        case 'bonusDraw': s = 50; break;  // NAIVE: draw
        case 'bonusDone': s = 0; break;
        case 'heavyTake': // NAIVE: take the free basic (Regidrago V first)
          s = 50 + ((o.label || '').includes('レジドラゴV') && !(o.label || '').includes('VSTAR') ? 10 : 0);
          break;
        case 'heavyPass': s = 0; break;
        case 'akamatsuToHand': s = 50; break;
        case 'payPick': // NAIVE: pay basics first, keep ダブルドラゴン
          s = (o.label || '').includes('ダブルドラゴン') ? 20 : (o.label || '').includes('基本') ? 60 : 40;
          break;
        case 'promote': { // NAIVE: promote the Regidrago line
          const pv = field.get(o.poke);
          s = pv && pv.def === 'regidrago-vstar' ? 60 : pv && pv.def === 'regidrago-v' ? 55 : 40;
          break;
        }
        case 'distributeAdd': { // NAIVE: finish what the counters can KO
          const pv = oppField.get(o.poke);
          const remain = pv ? pv.hp - pv.damage : 999;
          const pool = pd && pd.remaining ? pd.remaining * 10 : 0;
          s = remain <= pool ? 60 : 40 - remain / 10;
          break;
        }
        case 'selectFinish': s = 40; break;
        case 'selectPick': s = guideSelectPick(o, pd, { obs, handDef, field, oppField, regiInPlay }); break;
        default: s = 0;
      }
      if (s > bestScore) { bestScore = s; best = o; }
    }
    return best || options[0];
  };
}

// ---------- Guided agent ----------
// Score-sheet policy translated from two deck-guide articles
// (Poyonight draft = P#n, Yoichi draft = Y#n; see
// goals/.../files/regidrago-scoresheet-draft-{poyonight,yoichi}.md).
// Uses ONLY the declared protocol: observe() + state.log + the options
// themselves. heuristicAgent above stays frozen as the A/B baseline.
// Interpolations beyond the articles (flagged for review):
//  - Timeless GX keeps a smaller bonus after turn 2 (+20) if GX is unused.
//  - ワザマシン basics (Dialga GX / Kyurem) are penalised as bench plays,
//    and draw abilities get a small early bonus (articles treat both as
//    setup machinery, never as bench bodies / late plays).
const REGI_DEFS = new Set(['regidrago-v', 'regidrago-vstar']);
const SUPPORTER_DEFS = new Set(['professor-sycamore', 'carmine', 'iono', 'guzma', 'raihan', 'akamatsu']);
const BASIC_ENERGY_DEFS = new Set(['basic-grass-energy', 'basic-fire-energy']);
const DRAW_ABILITIES = new Set(['デデチェンジ', 'ナイトアセット', 'ワンダータッチ']);
const WAZAMASHIN_DEFS = { 'dialga-gx': 40, 'dragapult-ex': 38, 'koraidon-ex': 38, 'kyurem': 30, 'noivern-ex': 30 };
const SUPPORT_POKEMON_DEFS = new Set(['dedenne-gx', 'crobat-v', 'tapu-lele-gx', 'oricorio-gx', 'marshadow', 'budew', 'sudowoodo']);
const POKEMON_DEFS = new Set(['regidrago-v', 'regidrago-vstar', 'dialga-gx', 'dragapult-ex', 'kyurem', 'noivern-ex', 'koraidon-ex', 'dedenne-gx', 'oricorio-gx', 'crobat-v', 'tapu-lele-gx', 'latias-ex', 'marshadow', 'budew', 'sudowoodo']);

// ---------- Prize tracker (サイド落ち推論) ----------
// A real player learns their own Prize cards only at specific moments:
// when they search the deck (the candidates shown are a census of the
// matching part of the deck), when Hisuian Heavy Ball reveals the Basic
// Pokémon among the Prizes, and when a Prize is actually taken (it enters
// the hand face-up). This tracker mirrors exactly those moments and
// nothing else: it never reads the engine's hidden zones. Knowledge is
// kept per card def as an EXACT prized count, or "unknown" (null) when no
// legitimate observation has pinned it down yet.
//
// Census rule: at a deck-source selection, prized(d) = total(d) -
// known-zones(d) - in-deck(d). in-deck(d) is exact for every def the
// search filter provably covers (the filter is taken from the resolving
// card's printed definition and verified against the candidates shown),
// and for ALL defs when the candidate list is the whole deck.
const DECK_TOTALS = new Map(Object.entries(deckJson.cards));
const BASIC_POKEMON_DEFS = [...CARD_DEFS.values()].filter(d => d.kind === 'pokemon' && d.stage === 'basic').map(d => d.id);
const NAME_TO_DEF = new Map([...CARD_DEFS.values()].map(d => [d.name, d.id]));

function defMatchesFilter(defId, filter) {
  // Mirror the engine's own matchFilter (src/engine.mjs) exactly:
  // every field the card definitions use must be honoured, or a
  // filter narrower than the tracker claims (e.g. Grass-only
  // energy) silently widens and the census invents prized cards.
  // Found by the prize-map probe: リーフィアV's りょくかさいぼう
  // (energyType grass) was read as "any basic Energy", so a
  // basic-fire-energy sitting in the deck was counted as prized.
  const d = CARD_DEFS.get(defId);
  if (!d || !filter) return false;
  if (filter.kind && d.kind !== filter.kind) return false;
  if (filter.kinds && !filter.kinds.includes(d.kind)) return false;
  if (filter.types && !filter.types.includes(d.type)) return false;
  if (filter.energyType && d.energyType !== filter.energyType) return false;
  if (filter.stage && d.stage !== filter.stage) return false;
  return true;
}

export function createPrizeTracker(totals = DECK_TOTALS) {
  // totals: the seat's own deck list (def -> count). guidedAgent
  // passes nothing and gets deck.json (the training deck); the
  // base policy passes the seat's jar deck, built from the setup
  // event's own-owner instances — the list the player themself
  // built, so no hidden information is involved.
  const exact = new Map(); // def -> exact prized count (proven only)
  let logCursor = null;
  let censusPending = null, peekPending = null;
  const stats = { censuses: 0, fullCensuses: 0, peeks: 0, prizeTakes: 0 };
  return {
    exact, stats, lastCensus: null,
    prized(def) { return exact.has(def) ? exact.get(def) : null; },
    update(state, options, seat, obs, defOf, ownerOf) {
      const log = state.log;
      if (logCursor === null) logCursor = log.length; // skip setup history
      // (a) my own Prize cards leaving / entering the Prize pile. emitMove
      // stamps seat = card owner, so my events are exactly what I saw.
      for (let i = logCursor; i < log.length; i++) {
        const e = log[i];
        if (e.type !== 'card.move' || e.seat !== seat || !e.card) continue;
        const def = defOf(e.card);
        if (!def) continue;
        if (e.src === 'prizes') {
          stats.prizeTakes++;
          if (exact.has(def)) {
            const v = exact.get(def) - 1;
            if (v < 0) exact.delete(def); else exact.set(def, v);
          }
        } else if (e.dest === 'prizes' && e.category === 'put') {
          // Hisuian Heavy Ball itself swaps into the Prizes (was in hand,
          // a known zone, so the DELTA is exactly +1). But the absolute
          // value is exact only when the base is already known: when
          // the base is unknown (a copy may already have been prized
          // from the start), claiming "exactly 1" from 0 invents a
          // count. Found by the prize-map probe: 3 mismatches where
          // the tracker said 1 (or 0 after a take) and the truth was
          // 2 (or 1). So: increment only a known base, else stay
          // unknown until a census pins the def down.
          if (exact.has(def)) exact.set(def, exact.get(def) + 1);
        }
      }
      logCursor = log.length;
      const pd = state.pending;
      if (!pd || pd.seat !== seat) return;
      // (b) deck census at a deck-source selection
      if (pd.kind === 'selectCards' && pd.zone === 'deck' && censusPending !== pd) {
        censusPending = pd;
        const candCounts = new Map();
        for (const c of pd.candidates) {
          const d = defOf(c);
          if (d) candCounts.set(d, (candCounts.get(d) || 0) + 1);
        }
        // known zones from observe(): hand + trash + in play (def,
        // attached energies, tool; a VSTAR in play sits on exactly one V)
        // + my stadium + the card currently resolving on the stack.
        const known = new Map();
        const addK = (d) => { if (d) known.set(d, (known.get(d) || 0) + 1); };
        for (const c of obs.self.hand) addK(c.def);
        for (const c of obs.self.trash) addK(c.def);
        for (const pv of [obs.self.active, ...obs.self.bench]) {
          if (!pv) continue;
          addK(pv.def);
          for (const e of pv.energies) addK(e);
          if (pv.tool) addK(pv.tool);
          if (pv.def === 'regidrago-vstar') addK('regidrago-v'); // the card underneath
        }
        if (obs.stadium && ownerOf(obs.stadium.inst) === seat) addK(obs.stadium.def);
        // Resolve which search this is and its printed filter. Sources:
        // the card played THIS turn (searches resolve the turn they are
        // played) and the stadium in play. A source is accepted only when
        // its step dest matches the pending dest and every candidate shown
        // matches its filter; among accepted sources the NARROWEST filter
        // (fewest covered defs) wins — claiming a filter narrower than the
        // real one is safe (every covered def is fully in the candidates),
        // claiming a broader one is not.
        let lastPlayDef = null, lastPlayIdx = -1, lastTurnStartIdx = -1;
        for (let i = log.length - 1; i >= 0; i--) {
          const e = log[i];
          if (e.type === 'turn.start' && lastTurnStartIdx < 0) lastTurnStartIdx = i;
          if (lastPlayIdx < 0 && e.type === 'card.move' && e.category === 'play' && e.seat === seat) { lastPlayDef = defOf(e.card); lastPlayIdx = i; }
          if (lastPlayIdx >= 0 && lastTurnStartIdx >= 0) break;
        }
        let filter = null;
        if (pd.purpose === 'akamatsuSearch') {
          filter = { kind: 'basicEnergy' };
          if (lastPlayDef) addK(lastPlayDef); // the supporter is on the stack
        } else {
          const sources = [];
          const collectSteps = (def, onStack) => {
            if (!def) return;
            const steps = [];
            const walk = (v) => {
              if (v == null) return;
              if (Array.isArray(v)) { v.forEach(walk); return; }
              if (typeof v === 'object') {
                if (v.fx === 'fx:effect.searchDeck') { steps.push(v); return; }
                Object.values(v).forEach(walk);
              }
            };
            walk(def.effect); walk(def.activated); walk(def.abilities);
            for (const s of steps) sources.push({ filter: s.filter || {}, dest: s.dest, onStack });
          };
          if (lastPlayIdx > lastTurnStartIdx) collectSteps(CARD_DEFS.get(lastPlayDef), true);
          if (obs.stadium) collectSteps(CARD_DEFS.get(obs.stadium.def), false);
          const consistent = sources.filter(s =>
            (s.dest === undefined || s.dest === pd.dest) &&
            [...candCounts.keys()].every(d => defMatchesFilter(d, s.filter)));
          consistent.sort((a, b) =>
            [...totals.keys()].filter(d => defMatchesFilter(d, a.filter)).length -
            [...totals.keys()].filter(d => defMatchesFilter(d, b.filter)).length);
          if (consistent.length) {
            filter = consistent[0].filter;
            if (consistent[0].onStack && lastPlayDef) addK(lastPlayDef); // resolving card is on the stack, not in a visible zone
          }
        }
        const full = pd.candidates.length === obs.self.deckCount;
        let targets = null;
        if (full) targets = [...totals.keys()];
        else if (filter) targets = [...totals.keys()].filter(d => defMatchesFilter(d, filter));
        if (targets) {
          const computed = new Map();
          let ok = true;
          for (const d of targets) {
            const v = (totals.get(d) || 0) - (known.get(d) || 0) - (candCounts.get(d) || 0);
            if (v < 0 || v > (totals.get(d) || 0)) { ok = false; break; }
            computed.set(d, v);
          }
          if (ok && full) {
            let sum = 0;
            for (const v of computed.values()) sum += v;
            if (sum !== obs.self.prizesCount) ok = false;
          }
          if (ok) {
            for (const [d, v] of computed) exact.set(d, v);
            stats.censuses++;
            if (full) stats.fullCensuses++;
            // Probe introspection (shadow/probe mode only): the
            // breakdown behind each census, so a wrong inference
            // can be traced to its arithmetic instead of guessed.
            this.lastCensus = {
              full, lastPlayDef, dest: pd.dest, pdKind: pd.kind,
              rows: [...computed.entries()].map(([d, v]) => ({
                def: d, prized: v, total: totals.get(d) || 0,
                known: known.get(d) || 0, inDeck: candCounts.get(d) || 0,
              })),
            };
          }
        }
      }
      // (c) Hisuian Heavy Ball peek: the options enumerate every Basic
      // Pokémon among my Prizes by name — an exact census of basic defs.
      if (pd.kind === 'heavyBallPrize' && peekPending !== pd) {
        peekPending = pd;
        const counts = new Map();
        for (const o of options) {
          if (o.kind !== 'heavyTake') continue;
          const name = (o.label || '').split(': ').pop();
          const d = NAME_TO_DEF.get(name);
          if (d) counts.set(d, (counts.get(d) || 0) + 1);
        }
        for (const d of BASIC_POKEMON_DEFS) {
          if (totals.has(d)) exact.set(d, counts.get(d) || 0);
        }
        stats.peeks++;
      }
    },
  };
}

export function guidedAgent(variant = {}) {
  // Variant flags (A/B measurement). Adopted config is the default:
  // pass { prizeTracker: false, legacyNeeds: false } for the pre-tracker
  // policy. Adoption record: tracker rows alone screened at exactly
  // 50.0% (200 pairs vs old policy); the Legacy Star needs rework on
  // top screened at 51.5% vs tracker-only, and the package confirmed
  // at 54.3% over 800 games vs the old policy (95%CI 50.8-57.7).
  //  - prizeTracker: サイド落ちトラッカー + the three tracker score rows
  //  - legacyNeeds:  Legacy Star picks driven by current need (incl.
  //    tracker knowledge) instead of the fixed priority table alone
  //  - pseudoSearch: Pair 対1 (Battle Compressor × VS Seeker) — dropping
  //    a Supporter with the Compressor stocks the trash so a later VS
  //    Seeker can fetch it, a route to a Supporter neither card reaches
  //    alone. OFF by default; measured 2026-11-29 (see RESULTS.md).
  const prizeTrackerOn = variant.prizeTracker !== false;
  const legacyNeedsOn = variant.legacyNeeds !== false;
  const pseudoSearchOn = variant.pseudoSearch === true;
  // Deepened-questions round (2026-11-29, from regidrago-questions-deepened.md):
  //  - guzmaSplit (Q-52, 置き場所層/B12): the own-Pokémon selectPick row
  //    is shared between self-switch picks (Guzma / ひるがえすGX) and
  //    energy-attach target picks (Kibana). The attach row's "units>=3
  //    -10" is backwards for a switch-in, which wants the Pokémon that
  //    can attack NOW. Split the row by selection context.
  //    ADOPTED as M9 (2026-11-29, Ken's decision): 3 batches combined
  //    52.1% (1250/2400, CI 50.1-54.1) vs M8 — borderline, adopted by the
  //    user's judgment rather than the clear-positive rule. Default ON;
  //    variant.guzmaSplit === false reproduces the M8 policy.
  const guzmaSplitOn = variant.guzmaSplit !== false;
  //  - raihanNeeds (Q-41, 目的層): Kibana's deck search fetches ANY card,
  //    yet its pick rows are the generic search table — the sharpest
  //    case of "not linked to what is missing". Extend the Legacy Star
  //    needs mechanism (legacyNeeds) to Kibana's fetch: same board /
  //    hand / tracker-derived adjustments, scoped to selections whose
  //    source card is Raihan.
  const raihanNeedsOn = variant.raihanNeeds === true;
  //  - bandKO (Q-59, 置き場所層/B1): Muscle Band's +20 is applied by
  //    the engine at resolution and is NOT part of o.damage, so attack
  //    pricing (printed damage only) cannot see KO-range flips such
  //    as 200 -> 220. Price exactly the flip: bonus only when printed
  //    damage falls short of the opposing Active's remaining HP but
  //    damage+20 reaches it.
  const bandKOOn = variant.bandKO === true;
  //  - routeUnify (Q-30/Q-40, 置き場所層/B2): a Supporter's price
  //    depends on the route it is taken by. VS Seeker fetches use the
  //    situational table (vsSeekerPickValue); Wonder Touch fetches use
  //    the generic deck-search table (Guzma flat 14, Kibana flat 10),
  //    with no declared reason for the difference. Unify: Wonder Touch
  //    fetches are priced from the same supporter table.
  const routeUnifyOn = variant.routeUnify === true;
  //  - leleNeeds (Q-29, 目的層/B7): Wonder Touch is the deck's most
  //    flexible supporter access, yet neither benching Lele nor
  //    confirming the touch looks at whether a supporter is what is
  //    missing. Link both to the simplest need signal: no supporter
  //    in hand.
  const leleNeedsOn = variant.leleNeeds === true;
  // Seed-45 loop round (2026-11-29, from the 違和感 review of the M9
  // exhibition game, seed 45 vs frozen heuristic):
  //  - catcherOnce: Counter Catcher was played twice on turn 13 of
  //    seed 45, and the second play dragged back the Pokémon the first
  //    play had just benched — net zero for two cards. The play row is
  //    a flat +30 with no memory of this turn. Price the repeat: a
  //    second Catcher in the same turn is heavily discounted (the
  //    first play's value is unchanged).
  const catcherOnceOn = variant.catcherOnce === true;
  //  - vstarSwitch: seed 45, turns 11-13 — the bench Regidrago VSTAR
  //    was fully charged (grass + Double Dragon, Ryuumusou live) yet
  //    stayed benched while the active Regidrago V swung Ten no
  //    Sakebi (0 damage) twice; the switch-in only happened via a KO
  //    promotion. The retreat row is the bare base (10) with no case
  //    at all. Price the route in: retreat scores high only when a
  //    bench VSTAR is attack-ready, the active is a plain V whose own
  //    attacks cannot KO the opposing Active (remain > 130, Dragon
  //    Laser's damage), and a borrowed attack in the trash CAN KO.
  const vstarSwitchOn = variant.vstarSwitch === true;
  //  - blowerTarget: seed 45, turn 1 — Megaton Blower was played
  //    while the opponent had no tool and no special energy attached
  //    and no stadium was in play: a pure whiff of the deck's ACE
  //    SPEC. The play row has no case for Blower at all (bare base
  //    40). Link the price to target existence: with nothing the
  //    Blower can actually remove, the play is heavily discounted.
  //    ADOPTED as M10 (2026-11-29, Ken's decision): the win-rate
  //    mirror A/B was neutral (50.1%, 401/800), but the mirror-metrics
  //    count ruler moved clearly — Blower whiffs 0.100 -> 0.060 per
  //    seat-game (paired diff -0.040, CI [-0.060, -0.020]) with no
  //    other metric degraded. Adopted on the count evidence by the
  //    user's judgment. Default ON; variant.blowerTarget === false
  //    reproduces the M9 policy.
  const blowerTargetOn = variant.blowerTarget !== false;
  //  - deckGuard: seed 45 again — the winning policy still drove its
  //    own deck to 4 cards, partly through Ten no Sakebi energy
  //    searches (deck -3 each) and refresh plays that the restraint
  //    tiers only mildly priced. When the deck is at <= 10, deepen
  //    the restraint exactly where the move does not complete an
  //    attack-ready state: Sakebi while the attacker already has
  //    >= 3 energy units, draw-ability confirms with a non-small
  //    hand, and full hand-refresh supporters with a non-small hand.
  const deckGuardOn = variant.deckGuard === true;
  // Strengthening round (2026-11-29, Ken: 「明日までにもう少し強く」).
  // Diagnosis first (tests/diagnose.mjs, 200 mirror games, M10):
  // りゅうむそう never fired in 49.8% of seat-games. Blockers:
  // noEnergyOnVstar 69 (half of them stalled at exactly 2 units),
  // vstarNoAccess 40 (copies mostly still in the deck: 67/120),
  // vstarInHandNoEvolve 31, engineCostMatch 19 (see below),
  // the rest <= 14 each. Deck-out losses were 59% stall games
  // (never fired), so the fire-rate fixes are also the deck-out fix.
  //  - ddeFinish: an attach that flips a Regidrago's りゅうむそう
  //    cost [草草炎] from unpayable to payable — judged by the
  //    engine's own cost matcher (shared with the policy since
  //    M14; before that the policy replicated the engine's pre-fix
  //    greedy matcher, which failed {DDE + basic-grass} although
  //    the cost is payable under the official DDE semantics — the
  //    engine side was fixed as 差異#23) — is the completion the
  //    board is waiting for.
  //    ADOPTED as M11 (2026-11-29): win-rate gate 61.8% (494/800,
  //    CI 58.4-65.1) vs M10; mirror counts — first-りゅうむそう
  //    0.72 turns earlier, dead turns -1.32/seat-game, deck-out rate
  //    -4.3pt, prizes taken +0.27 (all CIs exclude 0). Default ON;
  //    variant.ddeFinish === false reproduces the M10 policy.
  const ddeFinishOn = variant.ddeFinish !== false;
  //  - ddeShared: ddeFinish's completion test used to replicate the
  //    engine's OLD greedy matcher (see the pricing function below),
  //    so after the engine's 差異#23 fix the policy and the engine
  //    disagreed on {Double Dragon + basic-grass}: the engine
  //    already offered the attack while the policy kept paying the
  //    +55 completion bonus for finishing it. With ddeShared the
  //    policy prices with the engine's own exported matcher
  //    (matchCostUnits / unitsFromEnergyDefs) — one definition,
  //    shared, so the two cannot drift again.
  //    ADOPTED as M14 (2026-11-30): win-rate gate vs M13 over two
  //    batches 50.4% (807/1600, CI 48.0-52.9 — lower bound above
  //    the 47 line); mirror counts — dead turns -0.177/seat-game
  //    [-0.277, -0.078] and deck cards left +0.71 [+0.27, +1.15],
  //    no metric clearly degraded. Default ON; variant.ddeShared
  //    === false restores the greedy replica and reproduces M13.
  const ddeSharedOn = variant.ddeShared !== false;
  //  - evolveFirst: with the VSTAR in hand and a V in play, the
  //    evolution (bare base 95) loses to the active plain V's own
  //    attack (90 + damage/10 = 103 for Dragon Laser). Unless that
  //    attack KOs the opposing Active now, evolving comes first.
  //    ADOPTED as M12 (2026-11-29): win-rate gate 51.2% (410/800,
  //    CI 47.8-54.7) vs M11 — not a clear positive, but the targeted
  //    count moved clearly (fire rate +8.3pt, CI [5.0, 11.5];
  //    first-fire -0.30 turns) with no metric clearly degraded and
  //    the win-rate CI lower bound at 47.8 (>= 47). Default ON;
  //    variant.evolveFirst === false reproduces the M11 policy.
  const evolveFirstOn = variant.evolveFirst !== false;
  //  - vstarHunt: in vstarNoAccess seats the missing VSTAR copies
  //    sat in the deck (67 of 120 copies). The search table already
  //    values the VSTAR at 42 with a V in play; as THE missing piece
  //    (V in play, no VSTAR in play) it tops the table at 58.
  const vstarHuntOn = variant.vstarHunt === true;
  //  - legacyFuelCheck: Legacy Star's +80 early-fire bonus exists to
  //    stock the trash with borrow sources. When the trash
  //    already holds >= 2 supply Dragons, the mill is mostly deck
  //    burn (Legacy was 11.9% of deck shrink in deck-out losses);
  //    fall back to the restraint tiers.
  const legacyFuelOn = variant.legacyFuelCheck === true;
  //  - wallBreak: the seed203 wall — スボミー active poking for 10
  //    while a charged VSTAR waits on the bench (69 wall turns in 11
  //    of 400 seat-games). vstarSwitch only covers an active plain
  //    V; this covers a non-Regidrago active: retreat into the ready
  //    bench Regidrago when a borrow source is in the trash.
  //    ADOPTED as M13 (2026-11-29): win-rate gate 52.5% (420/800,
  //    CI 49.0-56.0) vs M12; mirror counts — dead turns -0.68
  //    [-0.87, -0.49], deck-out rate -3.7pt, completion +3.5pt
  //    (CIs exclude 0); wall turns on the diagnosis seeds fell
  //    72 -> 14. Default ON; variant.wallBreak === false reproduces
  //    the M12 policy.
  const wallBreakOn = variant.wallBreak !== false;
  // Loop-3 round (2026-11-29, from the 違和感 review of the M13
  // transcripts, check-sheet record id 178):
  //  - lethalGuard: game3 (seed 110006) turn 26 — Guzma dragged the
  //    opposing Dedenne GX (30 HP left) in, the active plain V's
  //    Dragon Laser (130) took the last prize(s) for the win, yet the
  //    policy retreated into its own energy-less Dedenne GX and
  //    ended the turn, losing 9 turns later. When an attack option
  //    THIS decision KOs the opposing Active and takes the last
  //    remaining prize(s), the game is already won: retreat and the
  //    switch plays (Guzma / Counter Catcher) are heavily
  //    discounted and the lethal attack itself is lifted.
  //    First measured in the loop-4 round on the pre-fix engine
  //    (misses 0.098 -> 0.000 but win-rate lower bound 46.3 < 47:
  //    not adopted). Re-measured 2026-11-30 on the fixed engine vs
  //    M14 with a larger sample: win rate 49.9% (1197/2400, CI
  //    47.9-51.9), misses 0.116 -> 0.000 (paired diff -0.116
  //    [-0.141, -0.091]), no metric degraded. ADOPTED as M15.
  //    Default ON; variant.lethalGuard === false reproduces M14.
  const lethalGuardOn = variant.lethalGuard !== false;
  //  - vstarLineage: game3 overall — the VSTAR evolved on turn 4
  //    and sat at 1 grass while the plain V ate every Double Dragon
  //    and swung Dragon Laser 8 times; in 35 turns the VSTAR never
  //    fired Ryuumusou once. ddeFinish pays the same +55 for
  //    completing ANY Regidrago, blind to which V is the win line.
  //    Weight the completion by lineage: the VSTAR itself first,
  //    then a V holding its evolution, and discount completing a
  //    plain V while a VSTAR in play is still incomplete.
  const vstarLineageOn = variant.vstarLineage === true;
  //  - retreatGuard: game2 (seed 110002) turn 13 — the completed
  //    VSTAR paid 3 energies to retreat into a Koraidon ex that
  //    could not attack; Koraidon took the same class of hit and
  //    would give the same 2 prizes, and the VSTAR lost its charge.
  //    A retreat that does not reduce the damage/prize exposure is
  //    not protection: discount it when the active is a charged
  //    main attacker (Regidrago, >= 3 units), the switch-in gives
  //    at least as many prizes, and the switch-in cannot attack
  //    (0 energy attached).
  //    First measured in the loop-4 round on the pre-fix engine
  //    (pattern 0.055 -> 0.000 but win-rate lower bound 46.9 < 47:
  //    not adopted). Re-measured 2026-11-30 on the fixed engine vs
  //    M15 with a larger sample: win rate 49.9% (1197/2400, CI
  //    47.9-51.9), pattern 0.021 -> 0.000 (paired diff -0.021
  //    [-0.031, -0.011]), no metric degraded. ADOPTED as M16.
  //    Default ON; variant.retreatGuard === false reproduces M15.
  const retreatGuardOn = variant.retreatGuard !== false;
  //  - guzmaYield: game2 turn 3 — a Guzma that produced nothing:
  //    the dragged Kyurem could not be KO'd (the active Koraidon
  //    had no energy and no attack at all), and the own switch did
  //    not enable an attack either. Link the play price to yield:
  //    discount Guzma when no bench target is KO-able by my best
  //    attack this turn AND my own switch does not enable an
  //    attack (active cannot attack, a bench Regidrago can).
  const guzmaYieldOn = variant.guzmaYield === true;
  //  - guzmaKeepAttacker (loop-7): Guzma's own switch is forced.
  //    When the ACTIVE is the attack line itself — a Regidrago
  //    VSTAR that can already pay りゅうむそう, or is one attach
  //    short of it (a plain V: can pay Dragon Laser, or one grass-
  //    capable unit short) — and no bench Pokémon can attack
  //    after the switch, playing Guzma strands my own attacker on
  //    the bench (loop-6 game1 T4: the 2-unit VSTAR was switched
  //    out and never came back for 20 turns; loop-6 game2 T14:
  //    the same switch handed the opposing 20-HP VSTAR the
  //    active spot it won from). Discount the play in exactly
  //    that state.
  //    ADOPTED as M24 (2026-11-30): win-rate gate vs M23 over
  //    two batches 49.8% (796/1600, CI 47.3-52.2 — batch 1
  //    alone sat at 49.4% with lower bound 45.9, so a second
  //    batch was run to settle it); mirror counts — the pattern
  //    itself 0.130 -> 0.000 per seat-game (paired diff -0.130
  //    [-0.170, -0.090]), no metric clearly degraded. The
  //    discount is -200, not a nudge: in the game2 T14 scene
  //    the only alternative was ending the turn. Default ON;
  //    variant.guzmaKeepAttacker === false reproduces M23.
  const guzmaKeepAttackerOn = variant.guzmaKeepAttacker !== false;
  // Questions round (2026-11-30, from the open-questions inventory):
  //  - tamukeRestraint (Q-35): たむけのまい draws 3 cards but sits
  //    outside DRAW_ABILITIES, so the deck restraint (burn 'draw')
  //    never applies to it — at deck <= 5 it still gets C5's flat
  //    +25 while every other draw is at -170. Apply the same
  //    restraint tiers to it (both the useAbility and the
  //    confirmYes path).
  //    MEASURED 2026-11-30 vs M16, NOT adopted: low-deck uses fell
  //    (0.075 -> 0.045/seat-game) and the deck-out rate improved
  //    clearly (-1.0pt [-1.7, -0.3]), but the win rate stayed just
  //    under the line over 1600 games (49.4%, CI 46.9-51.8) with a
  //    slightly negative point estimate in both batches — the
  //    recovery-turn draw converts to wins about as often as it
  //    decks out. Default OFF.
  const tamukeRestraintOn = variant.tamukeRestraint === true;
  //  - vstarProgress (Q-63): ddeFinish pays only for the attach that
  //    COMPLETES the cost, and the lineage weights (loop-4 round)
  //    only re-weighted that completion — game3's problem attaches
  //    were the 1st/2nd ones, which earn only the generic rows.
  //    Pay for progress on the VSTAR itself: an attach that leaves
  //    the VSTAR still unpayable but one step closer (+20).
  //    ADOPTED as M17 (2026-11-30): win-rate gate vs M16 51.4%
  //    (411/800, CI 47.9-54.8); mirror counts — fire rate +4.3pt
  //    [+2.5, +6.0], first-fire -0.174 turns, dead turns -0.324,
  //    deck-out rate -1.4pt (all CIs exclude 0), no metric
  //    degraded. Default ON; variant.vstarProgress === false
  //    reproduces M16.
  const vstarProgressOn = variant.vstarProgress !== false;
  //  - resetHoleTarget (Q-25): Reset Hole (Marshadow) is priced at
  //    the bare ability base and fires whenever offered, trashing
  //    whichever stadium is in play — including MY OWN, at the
  //    extra cost of trashing Marshadow itself. Tell the targets
  //    apart: never trash my own stadium; press it against the
  //    opponent's Path to the Peak (it suppresses my GX abilities);
  //    discount it against the opponent's Stormy Mountains (their
  //    Mountains serve my Regidrago too).
  //    MEASURED 2026-11-30 vs M17, NOT adopted: own-stadium
  //    trashing was erased (0.096 -> 0.000/seat-game) but dead
  //    turns rose clearly (+0.146 [+0.042, +0.250]) and the win
  //    rate was 49.6% (CI 46.2-53.1). Firing Reset Hole at my own
  //    stadium was apparently also doing bench work (Marshadow
  //    leaves, the slot frees) — the premise was only half right.
  //    Default OFF.
  const resetHoleTargetOn = variant.resetHoleTarget === true;
  //  - blowerOwnStadium (Q-38, residual): playing Megaton Blower
  //    also trashes the stadium in play. blowerTarget (M10) prices
  //    the no-target case; the cost of trashing MY OWN stadium
  //    alongside a real target is still unpriced. Discount the
  //    play while my own stadium is in play.
  //    ADOPTED as M18 (2026-11-30): win-rate gate vs M17 over two
  //    batches 49.9% (798/1600, CI 47.4-52.3 — lower bound above
  //    the 47 line); mirror counts — Blower plays trashing my own
  //    stadium 0.070 -> 0.046 per seat-game (paired diff -0.024
  //    [-0.034, -0.013]), no metric degraded. Default ON;
  //    variant.blowerOwnStadium === false reproduces M17.
  const blowerOwnStadiumOn = variant.blowerOwnStadium !== false;
  //  - blowerOwnNotTarget (loop-7): blowerTarget's hasTarget
  //    counts ANY stadium in play — including my own — so with
  //    my own stadium up and no opponent tool / special energy,
  //    the whiff discount never fires and only M18's -60
  //    applies. Loop-6 game2 (seed 610015) T2: the Blower was
  //    played with nothing opponent-side to remove and trashed
  //    my own 嵐の山脈. A stadium of mine is not a target: when
  //    it is the only "target", the no-target case applies.
  //    ADOPTED as M25 (2026-11-30): win-rate gate vs M24 over
  //    two batches 49.9% (798/1600, CI 47.4-52.3 — batch 1
  //    alone sat at 50.2% with lower bound 46.8, so a second
  //    batch was run to settle it); mirror counts — the pattern
  //    itself 0.022 -> 0.000 per seat-game (paired diff -0.022
  //    [-0.037, -0.008]), own-stadium trashing overall 0.070 ->
  //    0.052, no metric clearly degraded (dead turns +0.048
  //    with CI [-0.004, +0.099] — noted, not clear). Default
  //    ON; variant.blowerOwnNotTarget === false reproduces M24.
  const blowerOwnNotTargetOn = variant.blowerOwnNotTarget !== false;
  //  - pathWaitsLegacy (Q-37a / Q-21): my own Path to the Peak
  //    switches off my own GX abilities, Legacy Star included.
  //    Playing it while Legacy Star is still unused and a Regidrago
  //    VSTAR is in play can lock the deck's recovery engine away
  //    for the rest of the game. Discount the play in that state.
  //    MEASURED 2026-11-30 vs M17, NOT adopted: the scene itself
  //    barely occurs under the current policy (0.006/seat-game —
  //    Legacy Star fires early, Path usually lands before the
  //    VSTAR is up), the candidate erased it (0.006 -> 0.000) with
  //    no side effects, but there is no measurable stake and the
  //    win rate was 49.8% (CI 46.3-53.2). Default OFF.
  const pathWaitsLegacyOn = variant.pathWaitsLegacy === true;
  // Loop-6 round (2026-11-30, from the 違和感 review of the M18
  // transcripts, loop 5):
  //  - wallFuel (壁役ににげるための1枚): loop-5 game2 (seed
  //    510002), seat1 (M18), turns 6/8/16 — Marshadow active with
  //    0 energy while a bench Regidrago V already had its cost
  //    paid, yet the attach kept going to the bench V; the first
  //    りゅうむそう slipped to turn 22. The wall can only step
  //    aside (wallBreak) once it can retreat at all: one energy
  //    on the wall itself is the missing step. Price the attach
  //    that lets the wall retreat when a bench Regidrago is
  //    already attack-ready.
  //    ADOPTED as M19 (2026-11-30): win-rate gate vs M18 over
  //    two batches 50.1% (801/1600, CI 47.6-52.5 — the first
  //    batch alone sat at 50.2% with lower bound 46.8, just under
  //    the line, so a second batch was run to settle it);
  //    mirror counts — the pattern itself 0.242 -> 0.090 per
  //    seat-game (paired diff -0.152 [-0.203, -0.102]), first
  //    りゅうむそう -0.115 turns, dead turns -0.23, no metric
  //    clearly degraded. Default ON; variant.wallFuel === false
  //    reproduces M18.
  const wallFuelOn = variant.wallFuel !== false;
  //  - retreatFuel (loop-7): wallFuel pays only a NON-Regidrago
  //    wall, and only for the single attach that completes its
  //    retreat cost. Loop-6 game1 (seed 610012) showed the other
  //    half: the active was a plain Regidrago V with 0 energy
  //    (retreat cost 2) in front of a bench VSTAR holding
  //    [DDE, DDE] with Kaiser Tackle waiting in the trash —
  //    the attach kept going to the bench Vs (and a third DDE
  //    onto the full VSTAR), the V absorbed 20 damage a turn,
  //    and the first attack came at turn 26. Pay for the route
  //    out: an attach to the ACTIVE that moves it toward its
  //    retreat cost (+25 progress) or completes it (+40, the
  //    Regidrago case wallFuel excludes), while a bench
  //    Regidrago can already pay りゅうむそう and the active
  //    itself cannot.
  //    ADOPTED as M23 (2026-11-30): win-rate gate vs M22 over
  //    two batches 49.6% (794/1600, CI 47.2-52.1 — the first
  //    batch alone sat at 49.8% with lower bound 46.3, so a
  //    second batch was run to settle it); mirror counts — the
  //    pattern itself 0.168 -> 0.100 per seat-game (paired diff
  //    -0.068 [-0.098, -0.037]), no metric clearly degraded.
  //    In the example scene the fueled active became an
  //    attacker itself (Sakebi at T6, Dragon Laser at T10) and
  //    the game closed at turn 16 instead of 32. Default ON;
  //    variant.retreatFuel === false reproduces M22.
  const retreatFuelOn = variant.retreatFuel !== false;
  //  - retreatNowFirst (下がれる1枚は、2体目の準備より先):
  //    loop-14 candidate (Q-63 remainder). The retreatFuel
  //    residual under M31 (counter 17: 0.100 misses/seat-game)
  //    was anatomised in loop 14: 23 of 40 misses were phantom
  //    (no attach->active option existed at all), 11 could not
  //    complete the retreat cost with one attach, and only 6
  //    (0.015/seat-game) were actionable — one attach completes
  //    the active's retreat cost and a bench Regidrago can
  //    already attack, yet the energy went to progressing a
  //    second Regidrago (110-115) over the retreat fuel (100).
  //    This row adds +30 to exactly that attach, pricing it
  //    above progress (<=115) and below a completion attach
  //    (150). Counter 27 (mirror-metrics2) counts the slice.
  //    ADOPTED as M32 (2026-11-30, Plan B fixed budget, judged
  //    once): mirror counts (400 games, seeds 1706001-1706400)
  //    counter 27 0.019 -> 0.003 (paired diff -0.016
  //    [-0.027, -0.005]), no metric degraded (dead turns
  //    -0.036 [-0.071, -0.001]); win-rate gate vs M31 49.5%
  //    (792/1600, CI 47.1-52.0 — no clear harm, lower bound
  //    just above the 47 line). Default ON;
  //    variant.retreatNowFirst === false reproduces M31.
  const retreatNowFirstOn = variant.retreatNowFirst !== false;
  //  - dragKO (引き出すなら倒せる方を引く): loop-5 game2 (seed
  //    510002) turn 30 — Guzma dragged an unhurt Dedenne GX (160
  //    HP left); the attack that followed (borrowed Dragon Laser,
  //    130) left it at 30 HP with no prizes, while the benched
  //    Dedenne GX at 30 HP would have been KO'd for 2 prizes.
  //    At the drag pick, prefer a target this turn's attack can
  //    actually KO. The threshold is the best payable attack
  //    damage: for a Guzma drag the attacker is the switch-in, so
  //    it is the best over all my fielded Pokémon; for a Counter
  //    Catcher drag it is the active's alone. A bench-damage pick
  //    after Dragon Laser / Tri Frost is NOT a drag (it follows
  //    the attack declaration, not the trainer play) and gets no
  //    bonus.
  //    ADOPTED as M20 (2026-11-30): win-rate gate vs M19 over two
  //    batches 49.5% (792/1600, CI 47.1-51.9 — the first batch
  //    alone sat at 49.3% with lower bound 45.8, so a second
  //    batch was run to settle it); mirror counts — the pattern
  //    itself 0.050 -> 0.003 per seat-game (paired diff -0.048
  //    [-0.068, -0.027]), no metric clearly degraded. Default ON;
  //    variant.dragKO === false reproduces M19.
  const dragKOOn = variant.dragKO !== false;
  //  - heavyTakeAll (サイドのたねは、ただで取れるなら取る):
  //    loop-5 game1 (seed 510009) turn 4 — Heavy Ball passed
  //    with Budew and Odoridori GX sitting in the Prizes. The
  //    printed text swaps the Ball itself into the Prizes, so
  //    taking a Basic costs nothing; the pass used to beat every
  //    take but Regidrago V / Latias ex (62 < 70). Every take now
  //    clears the pass, keeping the existing order (V 90 >
  //    Latias 76 > the rest 75).
  //    ADOPTED as M21 (2026-11-30): win-rate gate vs M20 over three
  //    batches 49.3% (1184/2400, CI 47.3-51.3 — the batches were
  //    remarkably steady at 49.5/49.3/49.3%; the first two batches
  //    combined sat at 49.4% with lower bound 46.9, 0.1pt under
  //    the line, so a third batch was run to settle it); mirror
  //    counts — the pattern itself 0.113 -> 0.000 per seat-game
  //    (paired diff -0.113 [-0.144, -0.081]), dead turns -0.083,
  //    no metric clearly degraded. Default ON;
  //    variant.heavyTakeAll === false reproduces M20.
  const heavyTakeAllOn = variant.heavyTakeAll !== false;
  //  - blowerCost (使い道のあるブロアーを、サーチのコストで
  //    捨てない): loop-5 game3 (seed 510026) turn 6 — Mystery
  //    Treasure's trash cost threw away the Megaton Blower
  //    while the opposing Dialga GX wore a Double Dragon Energy
  //    the Blower could have removed; the VSTAR later fell to
  //    ひきさく. The Blower is the deck's only ACE SPEC and the
  //    cost table priced it at 0 (unlisted). Discount trashing
  //    it exactly when it is usable right now (same target test
  //    as the play row).
  //    ADOPTED as M22 (2026-11-30): win-rate gate vs M21 over two
  //    batches 49.8% (796/1600, CI 47.3-52.2 — the first batch
  //    alone sat at 49.8% with lower bound 46.3, so a second
  //    batch was run to settle it); mirror counts — the pattern
  //    itself 0.028 -> 0.000 per seat-game (paired diff -0.028
  //    [-0.044, -0.011]), Blower plays 0.297 -> 0.323 (the kept
  //    copies do get used), no metric degraded. Default ON;
  //    variant.blowerCost === false reproduces M21.
  const blowerCostOn = variant.blowerCost !== false;
  // Loop-11 round (2026-11-30, from Q-67's frequency measurement):
  //  - evoPieceCost (進化先が場にいる進化カードを、コストで
  //    捨てない): the playCost table prices Regidrago VSTAR at
  //    +30 — the C2 fuel bonus, because a trashed Dragon's
  //    attacks join the borrow pool. The bonus does not ask
  //    whether the copy is still needed as an evolution piece.
  //    Seed 1400017 (verified at the decision): the VSTAR that
  //    Mysterious Treasure had just searched was paid as Quick
  //    Ball's cost while the player's own unevolved Regidrago V
  //    sat active — the hand's other card was Guzma (-20), so
  //    the fuel bonus won. Frequency of the refined pattern
  //    (VSTAR paid as a play cost while an unevolved V is on my
  //    field): 0.25 per seat-game (100/400, seeds 1402001-).
  //    Rule: while the unevolved V on my field still outnumber
  //    or match the VSTAR copies in hand, the copy is a needed
  //    piece, not fuel — price it -30. Surplus copies (more
  //    VSTAR in hand than V on the field) keep the fuel price.
  //    ADOPTED as M30 (2026-11-30, loop 11, Plan B fixed budget
  //    judged once): mirror counts (200 games, seeds 1404001-)
  //    — the pattern itself 0.328 -> 0.052 per seat-game (paired
  //    diff -0.275 [-0.330, -0.220]; the residue is by-design
  //    surplus spends and forced pays), fire rate +0.033
  //    [+0.002, +0.063], no metric clearly degraded; win-rate
  //    gate vs M29 51.2% (819/1600, CI 48.7-53.6, seeds
  //    1403001-1403800), gate green (rulings 111/111, fuzz
  //    clean). Default ON; variant.evoPieceCost === false
  //    reproduces M29.
  const evoPieceCostOn = variant.evoPieceCost !== false;
  // Loop-8 round (2026-11-30, from the 違和感 review of the M25
  // transcripts, loop 7):
  //  - akamatsuFinish (アカマツで最後の1つを揃える): loop-7
  //    game2 (seed 810036), turns 7 and 9. The VSTAR was one
  //    basic energy short of りゅうむそう with Akamatsu in
  //    hand — the supporter that attaches exactly that basic —
  //    yet the supporter slot went to Guzma both times and the
  //    turn ended without an attack, while a 70-HP Dialga GX
  //    (2 prizes) sat in Tri Frost range. Akamatsu's play row
  //    carried no completion value at all (only the deck-
  //    restraint burn), and the turn attach that sets the
  //    completion up was priced as a bench progress step.
  //    Two coupled rows: (a) playing Akamatsu pays ddeFinish's
  //    +55 when its attached basic completes an attack this
  //    turn — the active VSTAR one basic short, or a bench
  //    VSTAR one basic short behind a Basic active that can
  //    retreat for free under Latias ex's Skyline; (b) an
  //    attach to the ACTIVE VSTAR that does not complete by
  //    itself but completes together with the Akamatsu still
  //    in hand (supporter unplayed) is priced as the first
  //    half of that completion (+55). A borrow source must be
  //    waiting in the trash — completing a cost with
  //    nothing to copy buys no attack.
  //    MEASURED (2026-11-30, loop-8 round): A/B vs M25 over
  //    1600 paired games 49.9% (799/1600, CI 47.5-52.4; two
  //    800-game batches 50.1 / 49.8). The targeted count
  //    (mirror counter 20, judged at the attach and supporter
  //    decisions with executability required — the first
  //    endTurn-judged version counted mostly scenes that were
  //    never actionable: the supporter already spent, the
  //    Akamatsu itself drawn by that refresh, or no completing
  //    basic left in the deck): completion misses 13 -> 0 per
  //    800 seat-games (51 -> 64 scenes; the rows create more
  //    completable states and convert all of them), paired
  //    batch diffs -0.010 [-0.020, 0.000] and -0.022 [-0.037,
  //    -0.008]; no side metric clearly degraded (dead turns
  //    +0.025 with CIs including 0 in both batches). The
  //    example replay flips exactly as designed (T7 line:
  //    DDE to the active, Akamatsu, Tri Frost; the 26-turn
  //    loss becomes a 13-turn win). ADOPTED as M26 (count
  //    rule: target clearly improved, no clear win-rate
  //    harm). Default ON; variant.akamatsuFinish === false
  //    reproduces M25.
  const akamatsuFinishOn = variant.akamatsuFinish !== false;
  // Loop-9 round (2026-11-30, from the 違和感 review of the M26
  // transcripts, loop 8):
  //  - bandAttacker (ちからのハチマキは、ダメージを出せる攻撃手に
  //    付ける): the band adds +20 to damage-dealing attacks only,
  //    yet the attachTool row was a flat base with no look at the
  //    target. Loop-8 game3 turn 2 put it on the starting Kyurem
  //    (its only attack deals 0 damage — damage counters), game2
  //    turn 23 on a benched Dedenne GX that can never pay its
  //    attack in this deck. A 200-game mirror scan found 116 of
  //    199 band attaches (0.29 per seat-game) landing on targets
  //    that are neither the Regidrago line nor able to pay a
  //    damage-dealing attack at attach time (Dedenne GX 23,
  //    Latias ex 21, Sudowoodo 15, Oricorio GX 12, ...). Price
  //    exactly that target below ending the turn, so the band
  //    stays in hand for the attack line; Regidrago targets and
  //    targets that can already pay a damage attack are untouched.
  //    MEASURED (2026-11-30, loop-9 round): A/B vs M26 over 1600
  //    paired games 50.2% (803/1600, CI 47.7-52.6; two 800-game
  //    batches 50.2 / 50.1). The targeted count (mirror counter
  //    21): off-line attaches 0.320 -> 0.000 and 0.325 -> 0.000
  //    per seat-game in two 200-game batches (paired diffs
  //    -0.320 [-0.373, -0.267] / -0.325 [-0.376, -0.274]); total
  //    band attaches barely move (0.51 -> 0.47 / 0.49) — the
  //    copies land on the attack line instead. No side metric
  //    clearly degraded (a first-batch dead-turn uptick of
  //    +0.205 [0.026, 0.384] did not replicate in the second
  //    batch: -0.04 [-0.08, 0.000]; deck-out, prizes, completion
  //    and fire rate all include 0 in both batches). The example
  //    replays flip as designed (loop-8 game3 T2: the band goes
  //    to the Regidrago V, not the Kyurem; game2 T23: no band
  //    on the benched Dedenne GX). ADOPTED as M27 (count rule:
  //    target clearly improved, no clear win-rate harm).
  //    Default ON; variant.bandAttacker === false reproduces M26.
  const bandAttackerOn = variant.bandAttacker !== false;
  // Loop-10 round (2026-11-30, from the 違和感 review of the M27
  // transcripts, loop 9):
  //  - developFirst (ベンチが空なら、攻撃より展開を先に):
  //    loop-9 game1 (seed 850002). The policy started a lone
  //    Koraidon ex, attached a Double Dragon Energy on turn 2 —
  //    and then attacked with ほうふくてっつい (20 damage, no
  //    counters on Koraidon yet) as the FIRST action of every
  //    own turn for the whole game, with Professor, Quick Ball,
  //    Guzma and benchable Basics (Dialga GX, Crobat V) sitting
  //    in hand the entire time. Attack base 90 + damage/10
  //    outranks every development row, and attacking ends the
  //    decision sequence, so with an empty bench the board is
  //    never built. Discount a non-KO attack while the bench is
  //    empty, so development goes first and the attack stays
  //    available afterwards. Development attacks (てんのさけび
  //    searches, クロックアップ draws) and Timeless GX are
  //    exempt — they ARE development.
  //    MEASURED (2026-11-30, loop-10 round): A/B vs M27 over
  //    1600 paired games 50.2% (803/1600, CI 47.7-52.6), and
  //    vs M28 over 1600 paired games 49.9% (798/1600, CI
  //    47.4-52.3). The targeted count (mirror counter 22):
  //    empty-bench non-KO attacks 0.385 -> 0.233 and 0.235 ->
  //    0.175 per seat-game in two 200-game batches (paired
  //    diffs -0.152 [-0.313, +0.008] / -0.060 [-0.130, +0.010]
  //    — same direction both batches, pooled below 0; the
  //    residual is scenes with no development in hand, where
  //    attacking is correct). Bench-out endings fell in both
  //    batches (29 -> 22, 30 -> 28 of 200 games); fire rate
  //    and prizes taken rose in batch 1, flat in batch 2.
  //    Caveat on record: dead turns +0.152 [0.029, 0.276] in
  //    batch 2 against +0.025 in batch 1 (pooled CI includes
  //    0). The example replay flips exactly as designed (the
  //    lone Koraidon develops first, then attacks). ADOPTED
  //    as M29 (count rule: target improved in both batches,
  //    no clear win-rate harm on the combined gates).
  //    Default ON; variant.developFirst === false reproduces
  //    M28.
  const developFirstOn = variant.developFirst !== false;
  //  - noCloseWithDev (展開の手が残っているうちは、攻撃で閉じない):
  //    developFirst's remainder, found in loop 12. The flat -45
  //    leaves a ping attack at ~45-48, still above the search /
  //    draw rows (~40), so with an empty bench the policy closes
  //    the turn with the attack although a development option is
  //    still on the table. Verified scenes: seed 1503161 P2 —
  //    a lone Tapu Lele GX attacked with エナジードライブ as the
  //    first action of five straight own turns while Quick Ball,
  //    Ultra Ball and a benchable Noivern ex sat in hand, and
  //    lost by bench-out; seed 1503172 P2 — a lone Budew cashed
  //    むずむずかふん instead of playing Professor. Developing
  //    first costs the attack nothing (it stays available), so
  //    when a bench-filling or hand-refreshing option remains,
  //    deepen the discount until development goes first.
  //    MEASURED (2026-11-30, loop-12 round, Plan B fixed budget,
  //    judged once): mirror counter 25 (new) 0.080 -> 0.000 per
  //    seat-game (paired diff -0.080 [-0.135, -0.025], 200 games,
  //    seeds 1506001-1506200); no guard metric clearly moved
  //    (fire rate +0.007, dead turns +0.037, deckout +0.003, all
  //    CIs include 0). Win-rate gate vs M30: 50.0% (800/1600, CI
  //    47.5-52.4, seeds 1507001-1507800) — no clear harm. Gate:
  //    rulings 111/111, fuzz 200 clean. ADOPTED as M31 (count
  //    rule). Side finding: mirror counter 22's headline number
  //    (0.263) mostly counts exempt development attacks
  //    (てんのさけび etc.); the actionable remainder was 0.087.
  //    Default ON; variant.noCloseWithDev === false reproduces
  //    M30.
  const noCloseWithDevOn = variant.noCloseWithDev !== false;
  //  - energyDrive (エナジードライブは、実ダメージで値付けする):
  //    Q-73, found in the loop-12 review. Tapu Lele GX's
  //    エナジードライブ deals 20 x the Energy attached to BOTH
  //    Actives — a board-dependent number the engine computes
  //    only at resolution, so the legal option carries damage 0
  //    and every row that reads damage (the attack base price,
  //    lethalOption, activeMaxDamage, the KO checks inside
  //    developFirst / noCloseWithDev, the Muscle Band flip, and
  //    the drag thresholds via payableBestDamage) priced it as
  //    a 0-damage attack. Verified scene: seed 1503161 — a real
  //    40 (confirmed in the log's damage) was treated as
  //    "cannot KO". Price it by the real count instead: the
  //    engine's own unit count (Double Dragon Energy counts 2;
  //    Q&A [103]). This is the deck's only dynamic-damage
  //    attack; borrowed attacks print fixed damage.
  //    MEASURED (2026-11-30, loop-13 round, Plan B fixed budget,
  //    judged once): the distortion is real but rare — the
  //    drive is a legal attack in only 0.013-0.025 of seat-games
  //    (Lele is a bench engine, almost never the attacker), and
  //    the unseen-KO pattern (mirror counter 26, new) went
  //    0.001 -> 0.000 per seat-game over 400 paired games (diff
  //    -0.001 [-0.004, +0.001], CI includes 0; a shadow probe on
  //    a second seed set saw 3 misses per 400 seat-games, both
  //    divergences in one game). Win-rate gate vs M31: 49.6%
  //    (793/1600, CI 47.1-52.0) — no clear harm, no positive
  //    signal. NOT ADOPTED (Plan B: borderline is a pass; the
  //    target count did not clearly improve). The mispricing
  //    fact stands and the code stays behind this flag, OFF by
  //    default; revisit if a context ever makes Lele attack
  //    often. Default OFF; variant.energyDrive === true enables.
  const energyDriveOn = variant.energyDrive === true;
  //  - nanjamoMutual (ナンジャモは、相手の手札も見て値付けする):
  //    Q-36, on the table since the questions round and the
  //    subject of the loop-13 / loop-14 hesitation scenes (a
  //    flat 10 points, tied with every retreat option — the
  //    sheet does not see this decision). The refresh bonus
  //    reads only MY hand against MY prizes; the opponent's
  //    side of the trade is unpriced, so the policy sometimes
  //    shuffles away a big hand for a small draw while handing
  //    the opponent the reverse (probe, loop 15, 200 mirror
  //    games: 68 plays; worst cases drew 2 for 9 shuffled
  //    against the opponent's 6 for 1, a -11 net swing).
  //    Price the mutuality: when my net swing (my draws minus
  //    my shuffled cards, minus the opponent's same figure;
  //    draws equal remaining Prizes, and my shuffled count
  //    excludes the ナンジャモ itself) is <= -3 and my deck is
  //    not under pressure (>= 15 — below that, shuffling the
  //    hand back is a deck-out lifeline, not a blunder),
  //    discount the play by 40. MEASURED (2026-11-30, loop-15
  //    round, Plan B fixed budget, judged once): mirror
  //    counter 28 (new) 0.010 -> 0.004 per seat-game over 400
  //    paired games (diff -0.006 [-0.012, -0.001]); no metric
  //    clearly degraded. Win-rate gate vs M32: 49.5%
  //    (792/1600, CI 47.1-52.0) — lower bound just above the
  //    no-clear-harm line, no positive signal; the adoption
  //    rests on the count side, the same profile as M32.
  //    ADOPTED as M33. Default ON;
  //    variant.nanjamoMutual === false reproduces M32.
  const nanjamoMutualOn = variant.nanjamoMutual !== false;
  //  - legacyHold (レガシースターは、困った時か勝ちに行く時まで
  //    温存する): Q-74 (new in loop 16, from the materials
  //    survey's verdicts on the hesitation boards). The sheet
  //    prices only the use side: while the deck is deep,
  //    legacyBonus pays +80 to fire Legacy Star as soon as it
  //    is offered, so it outbids the attack by a uniform 5
  //    points (115 vs 110 — the loop-14 margin capture found
  //    the same family 16 times in 300 games). The holding
  //    side has no price. Three independent sources in the
  //    survey agree on the use conditions: ひど (domestic
  //    Extra) "use it when truly stuck, or to go for the
  //    win"; きなこ (domestic Extra) "if your hand is set,
  //    keep it"; TCGplayer (Expanded) "holding it is
  //    insurance against the opponent's Iono". Verdict 7
  //    (seed 1705081 step 49) failed all three conditions —
  //    hand of 9, nothing missing, the attack could not KO,
  //    the holder undamaged — and the policy fired anyway.
  //    Price the hold: in a hold scene (an attack option
  //    exists this turn, my hand is stocked >= 5, I am not
  //    in the closing stretch — my remaining Prizes >= 3 —
  //    and the holder VSTAR is not about to be KO'd,
  //    remaining HP >= 100), discount the use by 40. The
  //    scene definition is shared verbatim with mirror
  //    counter 29 (legacyHoldFire). Probe (loop 16, 400
  //    mirror games under M33): hold-scene uses 0.034 per
  //    seat-game against 0.741 Legacy Star uses overall;
  //    the definition replays verdict 7's board as a hold
  //    scene and the same game's dying-holder use (remain
  //    80, no attack) as not one. MEASURED (2026-11-30,
  //    loop-16 round, Plan B fixed budget, judged once):
  //    mirror counter 29 (new) 0.033 -> 0.003 per seat-game
  //    over 400 paired games (diff -0.030 [-0.042, -0.018]);
  //    no metric clearly degraded. Win-rate gate vs M33:
  //    49.3% (789/1600, CI 46.9-51.8) — no positive signal
  //    and no clear harm; the lower bound sits a hair below
  //    M32/M33's 47.1, and the adoption rests on the count
  //    side, the same profile as M32/M33. ADOPTED as M34.
  //    Default ON; variant.legacyHold === false reproduces
  //    M33.
  const legacyHoldOn = variant.legacyHold !== false;
  //  - nanjamoKeep (ナンジャモの自制：手札に残したいカードが
  //    あるときは打たない): Q-36's remainder, from the
  //    materials survey's verdicts 4 and 8 (2026-11-30). M33
  //    priced the trade's net swing; what it does not see is
  //    WHAT the shuffled hand held. In both verdict scenes the
  //    hand held キバナ — the supporter kept for the next
  //    turn's comeback (build an attacker from the trash
  //    and switch it in) — and the reset threw it away with
  //    the rest: verdict 4 (seed 1605009 step 111, deck 10,
  //    net swing +2, untouched by M33) and verdict 8 (seed
  //    1805054 step 128, deck 7, net swing -2). ひど's
  //    endgame-ナンジャモ scepticism points the same way,
  //    and the second survey pass added the role limit
  //    (どらん: ナンジャモ is the prize-race loser's
  //    counter-plan, paired with サイレントラボ) — no source
  //    supports it while a comeback card sits in hand.
  //    Price the kept card — but only when the card's job
  //    is actually set up (the anatomy below is why). The
  //    scene: my deck is outside the deck-out emergency
  //    zone (>= 3), and either my hand holds キバナ with a
  //    basic energy in my trash (the card's own printed
  //    requirement — without it, キバナ cannot attach
  //    anything), or my hand holds アカマツ (the other
  //    supporter held for a specific turn) with a Regidrago
  //    VSTAR exactly one basic short of りゅうむそう (the
  //    akamatsuFinish completion scene). The deck guard is
  //    load-bearing: both loop-15 lifeline plays (deck 1
  //    and 2) held アカマツ, and there the shuffle-back is
  //    survival, not a blunder. Anatomy (loop 17, probes):
  //    the loose form (any keep card in hand, deck >= 3)
  //    fired 0.072 per seat-game on the first count set,
  //    but 36 of its 58 fires were phantoms — opening churn
  //    (deck 36-45, Prizes 6) where the keep card's job was
  //    not set up at all (no basic in the trash, no
  //    one-short VSTAR); only 22 were live. Both verdict
  //    scenes replay as live (verdict 4: bench Regidrago V
  //    waiting, basics in the trash; verdict 8: full
  //    bench, 4 basics in the trash). The loose count
  //    (0.072 -> 0.037, deck-out +0.005 with CI touching 0)
  //    was superseded by this tightening before the win
  //    gate ran; the tightened form is the judged candidate.
  //    Scene definition shared verbatim with mirror
  //    counter 30 (nanjamoKeepFire). MEASURED (2026-11-30,
  //    loop-17 round, Plan B fixed budget, judged once):
  //    mirror counter 30 0.028 -> 0.021 per seat-game over
  //    400 paired games (diff -0.006 [-0.013, 0.000] — the
  //    CI touches 0); no metric clearly degraded. Win-rate
  //    gate vs M34: 49.3% (788/1600, CI 46.8-51.7) — no
  //    positive signal, and the lower bound sits below the
  //    recent adoptions' line. NOT ADOPTED (Plan B:
  //    borderline is a pass; the count side, the primary
  //    basis, did not clearly improve). The residual says
  //    why: the -40 discount flips only about a quarter of
  //    live scenes — the refresh bonus (hand <= Prizes)
  //    often outbids it. The distortion itself is
  //    verdict-backed (two scenes) and the code stays
  //    behind this flag, OFF by default; revisit if the
  //    discount's size is redeclared as its own candidate
  //    or the context changes. Default OFF;
  //    variant.nanjamoKeep === true enables.
  const nanjamoKeepOn = variant.nanjamoKeep === true;
  //  - kafunSetup (後攻の初手は、スボミーをバトル場に置く):
  //    Q-26's remainder. The lock itself is already taken at
  //    the attack decision — loop-18 probe 1 (200 mirror
  //    games, M34): 176 scene turns where the Active was
  //    スボミー with かふん offered, 163 used it, and all 13
  //    skips were retreats into a real follow-up attack
  //    (9 of them KOs). What the sheet never prices is
  //    PUTTING スボミー in front: setupActive is a flat 0,
  //    so the opening Active is option-order luck. Probe 2
  //    (same games): スボミー sat in 23 second-seat opening
  //    hands and was made Active only 7 times — and all 7
  //    fired かふん on turn 1. The materials' line is
  //    explicit (どらん, survey pass 2): the second player's
  //    basic first turn is "energy to the bench Regidrago V
  //    + むずむずかふん", which needs スボミー Active.
  //    Price exactly that placement: second seat, スボミー
  //    offered -> prefer it as the Active. The first seat
  //    is untouched (it cannot attack on turn 1 anyway, and
  //    シゲル's 先攻 line wants the V line in front).
  //    MEASURED (2026-11-30, loop-18 round, Plan B fixed
  //    budget, judged once): the row does exactly what it
  //    says — mirror counter 31 (new) 0.041 -> 0.000 per
  //    seat-game over 400 paired games (diff -0.041
  //    [-0.055, -0.027]) — and the lock demonstrably bites
  //    (probe 3: in scene games the opponent's second-turn
  //    item plays fall 0.415 -> 0.000). But the cost is
  //    real and measured too: dead turns rise +0.115
  //    [+0.017, +0.213] overall, and +1.566 per scene game
  //    even EXCLUDING the かふん turn itself; the second
  //    seat's win rate inside scene games drops -0.189
  //    [-0.329, -0.048]; the win-rate gate vs M34 is 48.9%
  //    (782/1600, CI 46.4-51.3), lower bound below the
  //    recent adoption line. The opponent's turn-2
  //    development does not run on items (supporters /
  //    abilities / attaches replace them), while the
  //    30-HP wall in front delays the attack line — in
  //    the mirror, the human line's price does not
  //    transfer. REJECTED; the code stays behind this
  //    flag, OFF by default. Q-26 stays open: the live
  //    remainder is the mid-game form (promote / keep
  //    スボミー in front for a lock turn — the ツワブキ杯
  //    final rebuild, the dragged-heavy-retreat finisher),
  //    which this row did not price.
  //    Default OFF; variant.kafunSetup === true enables.
  const kafunSetupOn = variant.kafunSetup === true;
  //  - clockUpZero (クロックアップは、引けないときは割り引く):
  //    Q-05's reverse side, surfaced by loop 18's margin
  //    capture (the largest close-call family: 84 scenes on
  //    top in 300 mirror games, 83 of them at hand >= 7).
  //    クロックアップ draws until the hand holds 6 cards;
  //    at hand >= 6 the draw is exactly zero, and the attack
  //    deals no damage — yet it takes the flat attack base
  //    (90) and outbids benching a Regidrago V (85) and
  //    plain attaches (75). Loop-19 probe (200 mirror
  //    games, M34): 45 Clock Up uses per 400 seat-games,
  //    33 of them (0.083/seat-game) at hand >= 6 — pure
  //    passes priced as a real attack. The discount (-40)
  //    puts the zero-draw form below the development rows
  //    while keeping it above retreat (10) and endTurn
  //    (-100), so it can still close a turn when nothing
  //    else is on the table. The hand <= 5 form (a real
  //    draw) is untouched. Judged by mirror counter 32
  //    (clockUpZero).
  //    MEASURED (2026-11-30, loop-19 round, Plan B fixed
  //    budget, judged once): counter 32 0.125 -> 0.028 per
  //    seat-game over 400 paired games (diff -0.098
  //    [-0.173, -0.022]); the residual 0.028 is scenes where
  //    even 50 points still tops the table (nothing below
  //    it but retreat / endTurn / unrowed plays — the pass
  //    closing the turn is the intent there). No metric
  //    worsened: dead turns -0.101 [-0.180, -0.022],
  //    deck-out rate -0.003 [-0.006, +0.001], fire rate
  //    +0.001, prizes +0.029. Win-rate gate vs M34: 50.1%
  //    (801/1600, CI 47.6-52.5) — no positive signal;
  //    adoption rests on the count side (the M32-M34
  //    pattern). ADOPTED as M35.
  //    Default ON; variant.clockUpZero === false reproduces
  //    M34 exactly (determinism-checked, 100 games, 0 diffs).
  const clockUpZeroOn = variant.clockUpZero !== false;
  //  - ryumuRecursion (りゅうむそうの再帰コピーは、空の宣言として
  //    値付けする): Q-79, the price side of the recursion
  //    (Q-06 closed the rules side by Kenさん's ruling: the
  //    option is legal and stays). When the trash's Dragon
  //    is a Regidrago VSTAR, one of the copy options copies
  //    りゅうむそう itself — a declaration with 0 damage and
  //    no effect. It took the flat attack base (90) and
  //    outbid real content: exact ties at 90 against a
  //    トライフロスト copy (a real-effect attack whose
  //    printed damage is 0) and the 5-point margin over
  //    benching a Regidrago V (85) in the loop-19 scene.
  //    Loop-20 probe (200 mirror games, M35): 67 plays
  //    (0.168/seat-game) concentrated in 12 seat-games
  //    (peak 22 in one seat-game — the near-every-turn
  //    pass); the affected seats won 2/12 (the one heavy
  //    win was the deck-out clock win of seed 2305082's
  //    family). The empty pass is not banned — it burns no
  //    cards, so on the deck clock it can be the plan; the
  //    row prices it as what it is: -40 puts it below the
  //    development rows and the real copy attacks, above
  //    retreat (10) and endTurn (-100), so it still closes
  //    a turn when the table is otherwise bare. Scope is
  //    the recursion only (the copied attack carries the
  //    copy mechanism); borrowed attacks in general are
  //    untouched. Judged by mirror counter 33
  //    (recursionPlays).
  //    MEASURED (2026-11-30, loop-20 round, Plan B fixed
  //    budget, judged once): counter 33 0.168 -> 0.117 per
  //    seat-game over 400 paired games (diff -0.050
  //    [-0.092, -0.008]); scenes unchanged (1.186 -> 1.155,
  //    CI includes 0 — the row moves the choice, not the
  //    scene). No metric worsened: dead turns -0.052
  //    [-0.105, 0.000], deck-out rate -0.003, fire rate
  //    +0.001, prizes +0.003, completion +0.005. Win-rate
  //    gate vs M35: 49.1% (786/1600, CI 46.7-51.6) — no
  //    positive signal, and the lower bound sits slightly
  //    below the recent adoption line (47.1), the M34
  //    caveat pattern; adoption rests on the count side.
  //    The residual 0.117 is the bare-table pass (nothing
  //    above it but trainers / retreat / endTurn), the
  //    intent. One honest boundary: in the loop-20
  //    hesitation scene A (seed 2405056) the clock made
  //    the empty pass the winning play and this row flips
  //    that scene to a near-meaningless attach — the
  //    deck-out rate shows no clear harm in aggregate,
  //    but the sheet still cannot see the clock (Q-75).
  //    ADOPTED as M36.
  //    Default ON; variant.ryumuRecursion === false
  //    reproduces M35 exactly (determinism-checked,
  //    100 games, 0 diffs).
  const ryumuRecursionOn = variant.ryumuRecursion !== false;
  const DEV_TRAINER_DEFS = new Set(['quick-ball', 'ultra-ball', 'mysterious-treasure', 'hisuian-heavy-ball',
    'battle-compressor', 'vs-seeker', 'professor-sycamore', 'carmine', 'iono', 'raihan', 'akamatsu']);
  //  - counterCap (ダメカンは、倒せる分だけ置く): loop-9 game3
  //    (seed 850003) turn 10 put all 6 Phantom Dive counters on
  //    a 30-HP Budew: 3 KO it, the other 3 bought nothing. The
  //    distributeAdd row pays for low remaining HP without a
  //    floor — at remain 0 the term maxes out, so a doomed
  //    target keeps winning every remaining counter. Price a
  //    target that already carries enough counters to be KO'd
  //    below every live target.
  //    MEASURED (2026-11-30, loop-10 round): A/B vs M27 over
  //    1600 paired games 50.0% (800/1600, CI 47.6-52.4; two
  //    800-game batches 50.0 / 50.0). The targeted count (mirror
  //    counter 23): wasted counters 0.535 -> 0.000 per seat-game
  //    (paired diff -0.535 [-0.669, -0.401]); every side metric
  //    flat (dead turns, fire rate, deck-out, prizes, completion
  //    all ~0). The example replay flips exactly as designed
  //    (3 counters on the Budew, the surplus 3 move to Kyurem).
  //    ADOPTED as M28 (count rule: target clearly improved, no
  //    clear win-rate harm). Default ON; variant.counterCap
  //    === false reproduces M27.
  const counterCapOn = variant.counterCap !== false;
  const tracker = prizeTrackerOn || legacyNeedsOn ? createPrizeTracker() : null;
  let defMap = null, ownerMap = null, defMapFor = null;
  let legacyPendingObj = null, legacyPicks = [];
  let touchTurn = -1, touchLogIdx = -1; // Q-30: my Wonder Touch use, for route detection
  const agentFn = (state, options, seat) => {
    try {
      const setupEv = state.log.find(e => e.type === 'game.setup');
      if (setupEv && defMapFor !== setupEv) {
        defMap = new Map(setupEv.instances.map(i => [i.id, i.def]));
        ownerMap = new Map(setupEv.instances.map(i => [i.id, i.owner]));
        defMapFor = setupEv;
      }
      const defOf = (inst) => (defMap ? defMap.get(inst) : undefined);
      const ownerOf = (inst) => (ownerMap ? ownerMap.get(inst) : undefined);
      const obs = observe(state, seat);
      if (tracker) tracker.update(state, options, seat, obs, defOf, ownerOf);
      const pz = (def) => (tracker ? tracker.prized(def) : null);
      // Legacy Star pick memory: what this selection has already taken
      // (the picks leave the candidate list but are not in hand yet).
      if (state.pending !== legacyPendingObj) { legacyPendingObj = state.pending; legacyPicks = []; }
      const myTurn = state.log.reduce((n, e) => n + (e.type === 'turn.start' && e.seat === seat ? 1 : 0), 0);
      const selfPokes = [obs.self.active, ...obs.self.bench].filter(Boolean);
      const oppPokes = [obs.opponent.active, ...obs.opponent.bench].filter(Boolean);
      const units = (pv) => (pv ? pv.energies.reduce((a, e) => a + (e === 'double-dragon-energy' ? 2 : 1), 0) : 0);
      // energyDrive: rewrite the エナジードライブ option's damage
      // with the real board count, so every damage-reading row
      // below sees the attack the engine will actually resolve.
      // A shallow copy suffices — application is by option id,
      // and identity comparisons stay inside this one array.
      if (energyDriveOn && options.some(o => o.kind === 'attack' && o.attackName === 'エナジードライブ')) {
        const driveDmg = 20 * (units(obs.self.active) + units(obs.opponent.active));
        options = options.map(o => (o.kind === 'attack' && o.attackName === 'エナジードライブ') ? { ...o, damage: driveDmg } : o);
      }
      // Is りゅうむそう's cost [草草炎] payable on a Regidrago with
      // these attached energies? ddeFinish prices an attach by
      // whether it flips this judgement. Two implementations:
      //  - the default (ddeShared, M14): the ENGINE's own matcher,
      //    shared via its exports (unitsFromEnergyDefs +
      //    matchCostUnits — the exact functions canPayCost judges
      //    with, 差異#23 exact-first). Policy and engine can no
      //    longer disagree.
      //  - variant.ddeShared === false: a replica of the engine's
      //    PRE-#23 greedy matcher — basic energies are literal
      //    units, Double Dragon Energy is two wildcards, and the
      //    match is GREEDY in cost order [grass, grass, fire], which
      //    fails some officially-payable sets (e.g. {DDE,
      //    basic-grass} attached in that order). Kept only so the
      //    M11–M13 measurements stay reproducible; do not price
      //    anything new with it.
      const RYUMU_COST = ['grass', 'grass', 'fire'];
      const greedyPayableRyumu = (energies) => {
        const us = [];
        for (const e of energies) {
          if (e === 'double-dragon-energy') us.push('*', '*');
          else if (e === 'basic-grass-energy') us.push('grass');
          else if (e === 'basic-fire-energy') us.push('fire');
          else us.push('colorless');
        }
        const used = new Array(us.length).fill(false);
        for (const c of RYUMU_COST) {
          const idx = us.findIndex((u, i) => !used[i] && (u === c || u === '*'));
          if (idx < 0) return false;
          used[idx] = true;
        }
        return true;
      };
      const enginePayableRyumu = (energies, targetDef) => {
        if (!ddeSharedOn) return greedyPayableRyumu(energies);
        const units = unitsFromEnergyDefs(energies.map(d => CARD_DEFS.get(d)), targetDef ? CARD_DEFS.get(targetDef)?.type : undefined);
        return matchCostUnits(units, RYUMU_COST);
      };
      const regiCount = selfPokes.filter(p => REGI_DEFS.has(p.def)).length;
      // Tracker-derived: how many Regidrago VSTAR copies can still ever
      // be fielded (3 total minus the ones proven to sit in my Prizes).
      const vstarPrizedN = pz('regidrago-vstar');
      const maxLines = vstarPrizedN != null ? 3 - vstarPrizedN : null;
      const handDef = new Map(obs.self.hand.map(c => [c.inst, c.def]));
      // How many copies of a def I have PLAYED since my current turn
      // began (log scan back to my last turn.start). Used by rows that
      // must not repeat an action whose value was already collected.
      const playedThisTurnCount = (def) => {
        let n = 0;
        for (let i = state.log.length - 1; i >= 0; i--) {
          const e = state.log[i];
          if (e.type === 'turn.start' && e.seat === seat) break;
          if (e.type === 'card.move' && e.category === 'play' && e.seat === seat && defOf(e.card) === def) n++;
        }
        return n;
      };
      const supporterPlayedThisTurn = [...SUPPORTER_DEFS].some(d => playedThisTurnCount(d) > 0);

      // ---- deck restraint (tuning iteration A) ----
      // The mirror is mostly a deck-out race, so moves that shrink my own
      // deck are penalised in tiers as the deck runs low. One tier stricter
      // when ahead on prizes, one tier looser when behind.
      const deckLeft = obs.self.deckCount;
      let rTier = deckLeft <= 5 ? 3 : deckLeft <= 10 ? 2 : deckLeft <= 15 ? 1 : 0;
      if (rTier > 0) {
        if (obs.self.prizesCount < obs.opponent.prizesCount) rTier = Math.min(3, rTier + 1);
        else if (obs.self.prizesCount > obs.opponent.prizesCount) rTier = Math.max(0, rTier - 1);
      }
      // P4b (deck-race relation, converse of the dead P4): when the
      // opponent's deck is much deeper than mine, the deck-out race is
      // being lost, so the restraint starts one tier earlier than the
      // absolute thresholds alone would dictate.
      if (obs.opponent.deckCount - deckLeft >= 10) rTier = Math.min(3, rTier + 1);
      const BURN = {
        draw: [0, -20, -50, -170],    // draw abilities (Dedechange / Night Asset / Wonder Touch)
        refresh: [0, -15, -40, -170], // hand-refresh supporters (Sycamore / Carmine / Iono)
        search: [0, -15, -25, -110],  // deck-search goods / supporters (deck -1..2)
        mill3: [0, -15, -30, -130],   // Battle Compressor, Ten no Sakebi (deck -3)
        legacy: [0, -20, -60, -170],  // Legacy Star (deck -7)
      };
      const burn = (cat) => BURN[cat][rTier];

      // ---- Legacy Star: fire it early (tuning iteration G) ----
      // The 7-card mill is not just deck burn: it stocks the trash with
      // Dragons, which is the fuel Ryuumusou copies attacks from. While the
      // deck is still deep (>= 25 cards), firing Legacy Star as soon as it
      // is offered outranks everything else (+80, restraint penalty waived);
      // once the deck runs low, the restraint tiers above apply unchanged.
      const legacyBonus = () => {
        if (deckLeft < 25) return burn('legacy');
        // legacyFuelCheck: the +80 is for stocking the trash. With
        // >= 2 supply Dragons already there, the mill's remaining
        // value is the recovery — price it by the restraint tiers.
        if (legacyFuelOn && obs.self.trash.filter(d => d.def in WAZAMASHIN_DEFS).length >= 2) return burn('legacy');
        return 80;
      };
      // legacyHold (Q-74): the hold scene, shared verbatim
      // with mirror counter 29. The holder is the option's
      // own Pokémon on the useAbility path; the confirmYes
      // path carries no poke, so fall back to my (unused)
      // Regidrago VSTAR.
      const legacyHoldScene = (o) => {
        if (!options.some(x => x.kind === 'attack')) return false;
        if (obs.self.hand.length < 5) return false;
        if (obs.self.prizesCount < 3) return false;
        const holder = o && o.poke
          ? selfPokes.find(p => p.inst === o.poke)
          : selfPokes.find(p => p.def === 'regidrago-vstar');
        return !!holder && (holder.hp - holder.damage) >= 100;
      };
      // nanjamoKeep (Q-36 remainder): the keep scene, shared
      // verbatim with mirror counter 30. The keep card's job
      // must be set up: キバナ needs its printed requirement
      // (a basic energy in my trash); アカマツ needs the
      // akamatsuFinish completion scene (a VSTAR exactly one
      // basic short). Deck >= 3 keeps the deck-out lifeline
      // plays (deck 1-2) out.
      const nanjamoKeepScene = () => {
        if (deckLeft < 3) return false;
        if (obs.self.hand.some(c => c.def === 'raihan')
          && obs.self.trash.some(d => BASIC_ENERGY_DEFS.has(d.def))) return true;
        if (!obs.self.hand.some(c => c.def === 'akamatsu')) return false;
        return selfPokes.some(p => p.def === 'regidrago-vstar'
          && !enginePayableRyumu(p.energies, p.def)
          && (enginePayableRyumu([...p.energies, 'basic-grass-energy'], p.def)
            || enginePayableRyumu([...p.energies, 'basic-fire-energy'], p.def)));
      };

      // ---- selection context (pending resolutions) ----
      const pendingKind = obs.pending ? obs.pending.kind : null;
      let finishScore = 50, selMode = null, selSourceDef = null, selFromTouch = false;
      if (pendingKind === 'selectCards') {
        const picks = options.filter(o => o.kind === 'selectPick' && o.card);
        const candDefs = picks.map(o => defOf(o.card));
        const trashInsts = new Set(obs.self.trash.map(d => d.inst));
        if (picks.length && picks.every(o => obs.self.hand.some(c => c.inst === o.card))) {
          selMode = 'playCost'; finishScore = 50; // paying a trainer's trash cost
        } else if (picks.length && picks.every(o => trashInsts.has(o.card))) {
          if (candDefs.every(d => SUPPORTER_DEFS.has(d))) { selMode = 'vsseeker'; finishScore = 50; }
          else if (candDefs.every(d => BASIC_ENERGY_DEFS.has(d))) { selMode = 'raihanEnergy'; finishScore = 50; }
          else { selMode = 'legacystar'; finishScore = 58; }
        } else {
          // deck-source: compressor iff the latest card I played was Battle Compressor
          let lastPlayDef = null, lastPlayIdx = -1;
          for (let i = state.log.length - 1; i >= 0; i--) {
            const e = state.log[i];
            if (e.type === 'card.move' && e.category === 'play' && e.seat === seat) { lastPlayDef = defOf(e.card); lastPlayIdx = i; break; }
          }
          // Q-30: this search is Wonder Touch's iff I used the touch
          // this turn and played no card after using it.
          selFromTouch = routeUnifyOn && touchTurn === myTurn && lastPlayIdx < touchLogIdx;
          // Compressor candidates come from the whole deck (trainers/energies
          // included); filtered searches (e.g. Stormy Mountains) do not.
          const looksCompressor = candDefs.some(d => d && !POKEMON_DEFS.has(d));
          selMode = (lastPlayDef === 'battle-compressor' && looksCompressor) ? 'compressor' : 'search';
          selSourceDef = lastPlayDef;
          finishScore = selMode === 'compressor' ? 65 : 52;
        }
      }
      // Q-52 context detection: a self-switch selection (Guzma's own
      // switch, ひるがえすGX) offers exactly-one picks among my BENCH
      // Pokémon only, with no finish option. Attach-target selections
      // include the active; heal selections offer a finish. Derived
      // from the option list alone (observe() exposes no purpose).
      const pokePickOpts = options.filter(o => o.kind === 'selectPick' && o.poke);
      const selfSwitchCtx = guzmaSplitOn && pokePickOpts.length > 0
        && !options.some(o => o.kind === 'selectFinish')
        && pokePickOpts.every(o => obs.self.bench.some(b => b.inst === o.poke));
      // What a Supporter is worth when VS Seeker fetches it from the
      // trash, given the current board. Shared by the vsseeker pick
      // rows and the pseudo-search drop rows (対1), so the two sides of
      // the pair are priced from one table.
      const vsSeekerPickValue = (def) => {
        if (def === 'professor-sycamore') return obs.self.hand.length <= 4 ? 45 : 25;
        if (def === 'guzma') return obs.opponent.bench.length ? 35 : 10;
        if (def === 'raihan') return units(obs.self.active) <= 1 ? 35 : 12;
        if (def === 'iono' || def === 'carmine') return 18;
        if (def === 'akamatsu') return 10;
        return 8;
      };
      const pickValue = (def) => {
        if (selMode === 'playCost') {
          // C2: a trash cost doubles as fueling when the trashed card is
          // a supply Dragon (its attacks become Ryuumusou targets), so those
          // get a bonus; key supporters and energies are penalised instead.
          // (The frozen heuristic keeps the old fixed preference, so the A/B
          // comparison stays clean.)
          let v = ({
            'dragapult-ex': 35, 'noivern-ex': 35, 'dialga-gx': 35, 'kyurem': 35, 'koraidon-ex': 35,
            'regidrago-vstar': 30, 'regidrago-v': 20, 'latias-ex': 20,
            'raihan': -20, 'guzma': -20, 'akamatsu': -20,
            'professor-sycamore': -10, 'carmine': -10, 'iono': -10,
            'double-dragon-energy': -10, 'basic-grass-energy': -10, 'basic-fire-energy': -10,
          })[def] ?? 0;
          // Tracker row: Double Dragon Energy proven to be in the Prizes
          // is scarcer than the table assumes — the copies in hand are
          // the deck's real fuel, so trashing one costs more.
          if (prizeTrackerOn && def === 'double-dragon-energy') {
            const pd = pz('double-dragon-energy');
            if (pd != null && pd >= 2) v = -35;
            else if (pd === 1) v = -20;
          }
          // blowerCost: a Blower that is usable right now is the
          // deck's only ACE SPEC — trashing it as a search cost
          // burns the one copy. Discount it exactly then (the
          // same target test as the play row).
          if (blowerCostOn && def === 'megaton-blower') {
            const hasTarget = oppPokes.some(p => p.tool || (p.energies || []).includes('double-dragon-energy')) || obs.stadium != null;
            if (hasTarget) v -= 25;
          }
          // evoPieceCost: a VSTAR copy that an unevolved V on my
          // field still needs is not fuel (see the flag comment).
          if (evoPieceCostOn && def === 'regidrago-vstar') {
            const vOnField = selfPokes.filter(p => p.def === 'regidrago-v').length;
            const vstarInHand = obs.self.hand.filter(c => c.def === 'regidrago-vstar').length;
            if (vOnField > 0 && vOnField >= vstarInHand) v = -30;
          }
          return v;
        }
        if (selMode === 'vsseeker') return vsSeekerPickValue(def);
        if (selMode === 'raihanEnergy') return def === 'basic-grass-energy' ? 22 : 20;
        if (selMode === 'legacystar') {
          let v = ({ 'regidrago-vstar': 42, 'vs-seeker': 36, 'double-dragon-energy': 32, 'regidrago-v': 30, 'professor-sycamore': 26, 'mysterious-treasure': 25, 'quick-ball': 24, 'ultra-ball': 18, 'counter-catcher': 18, 'muscle-band': 20, 'basic-grass-energy': 16, 'basic-fire-energy': 16, 'battle-compressor': 6 })[def] ?? 8;
          if (legacyNeedsOn) {
            // Ken's principle: Legacy Star takes what is missing right
            // now, or a card that accesses what is missing. The fixed
            // table above stays as the base; the adjustments below are
            // computed from the current board, hand, this selection's
            // earlier picks, and the prize tracker's proven knowledge.
            // A card proven to be in the Prizes is not counted as
            // "missing and findable" — it cannot be searched for.
            const effHand = (d) => obs.self.hand.some(c => c.def === d) || legacyPicks.includes(d);
            const vInPlay = selfPokes.some(p => p.def === 'regidrago-v');
            const vstarInPlay = selfPokes.some(p => p.def === 'regidrago-vstar');
            const attackReady = selfPokes.some(p => REGI_DEFS.has(p.def) && units(p) >= 3);
            const remainingDefs = new Set(options.filter(o => o.kind === 'selectPick' && o.card).map(o => defOf(o.card)));
            if (def === 'regidrago-vstar') {
              const pairable = vInPlay || effHand('regidrago-v') || remainingDefs.has('regidrago-v');
              if (pairable && !effHand('regidrago-vstar') && !vstarInPlay) {
                v += 22; // the missing piece itself: a VSTAR to evolve into
                if ((pz('regidrago-vstar') ?? 0) >= 1) v += 8; // the trash copy is the only reachable one
              }
              if (!pairable) v -= 28; // no V anywhere to evolve — a dead pick
              if (effHand('regidrago-vstar')) v -= 18; // already taking one
            }
            if (def === 'regidrago-v') {
              if (regiCount === 0 && !effHand('regidrago-v')) v += 18; // no body at all: the missing piece
              if (maxLines != null && regiCount >= maxLines) v -= 15; // no VSTAR left to evolve into
              if (effHand('regidrago-v') || regiCount >= 2) v -= 8;
            }
            if (def === 'double-dragon-energy' || def === 'basic-grass-energy' || def === 'basic-fire-energy') {
              if (regiCount > 0 && !attackReady) v += 14; // energy is what blocks the attack
              else if (attackReady) v -= 6;
            }
            if (def === 'vs-seeker' && !obs.self.hand.some(c => SUPPORTER_DEFS.has(c.def)) && !legacyPicks.some(d => SUPPORTER_DEFS.has(d))) v += 10; // access to a supporter
            if (def === 'professor-sycamore' && obs.self.hand.length <= 3) v += 10; // the missing piece is cards
            if (def === 'quick-ball' || def === 'mysterious-treasure' || def === 'ultra-ball') {
              // access cards: worth it when they can actually find the
              // missing body. If every Regidrago V copy is accounted for
              // outside the deck (tracker), searching finds nothing.
              if (regiCount === 0 && !effHand('regidrago-v')) {
                const vPz = pz('regidrago-v');
                const vKnownOutsideDeck = selfPokes.filter(p => p.def === 'regidrago-v').length
                  + selfPokes.filter(p => p.def === 'regidrago-vstar').length // each VSTAR sits on a V
                  + obs.self.hand.filter(c => c.def === 'regidrago-v').length
                  + obs.self.trash.filter(c => c.def === 'regidrago-v').length + (vPz ?? 0);
                if (vPz != null && vKnownOutsideDeck >= 4) v -= 15;
                else v += 6;
              }
            }
          }
          return v;
        }
        if (selMode === 'compressor') {
          if (def in WAZAMASHIN_DEFS) return def === 'dialga-gx' && myTurn > 2 ? 25 : WAZAMASHIN_DEFS[def];
          if (def === 'regidrago-v') return -20;
          if (def === 'regidrago-vstar') return -10;
          if (pseudoSearchOn && SUPPORTER_DEFS.has(def)) {
            // Pair 対1: Battle Compressor × VS Seeker = pseudo-search
            // for a Supporter. A dropped Supporter becomes fetchable,
            // so the drop is priced from the SAME table as the fetch
            // (vsSeekerPickValue on the current board), minus a detour
            // discount of 10 for the future Seeker play it consumes.
            // Conditions, all required:
            //  - the fetch is worth having in this situation at all
            //    (table value >= 30: low-hand Professor, bench Guzma,
            //    undercharged Kibana — the refresh pair and Akamatsu
            //    never qualify);
            //  - the stock is not redundant: the Supporter is neither
            //    in hand (already accessible) nor already in the
            //    trash (already fetchable);
            //  - a retrieval route is real: a VS Seeker is in hand, or
            //    the prize tracker PROVES one is still in the deck
            //    (3 copies - hand - trash - proven Prizes >= 1).
            //    Unknown Prize contents do not count as a route.
            const vv = vsSeekerPickValue(def);
            const inHand = obs.self.hand.some(c => c.def === def);
            const inTrash = obs.self.trash.some(c => c.def === def);
            if (vv >= 30 && !inHand && !inTrash) {
              const seekerInHand = obs.self.hand.some(c => c.def === 'vs-seeker');
              const seekerPz = pz('vs-seeker');
              const seekerInDeck = seekerPz != null
                ? 3 - obs.self.hand.filter(c => c.def === 'vs-seeker').length
                    - obs.self.trash.filter(c => c.def === 'vs-seeker').length - seekerPz
                : 0;
              if (seekerInHand || seekerInDeck >= 1) return vv - 10;
            }
          }
          return -5;
        }
        // search (deck -> hand)
        if (selFromTouch && SUPPORTER_DEFS.has(def)) return vsSeekerPickValue(def); // Q-30: one supporter table for every route
        const searchBase = (() => { switch (def) {
          case 'regidrago-v': {
            let v = regiCount === 0 ? 45 : regiCount === 1 ? (myTurn === 1 ? 32 : 22) : 10;
            // Tracker row: once every reachable VSTAR is already
            // fielded, another V has no evolution future — don't fetch it.
            if (prizeTrackerOn && maxLines != null && regiCount >= maxLines && regiCount > 0) v = 4;
            return v;
          }
          case 'regidrago-vstar': {
            if (!selfPokes.some(p => p.def === 'regidrago-v')) return -10;
            // vstarHunt: a V waits in play and no VSTAR is fielded —
            // the searched copy is the missing piece itself.
            if (vstarHuntOn && !selfPokes.some(p => p.def === 'regidrago-vstar')) return 58;
            return 42;
          }
          case 'latias-ex': return selfPokes.some(p => p.def === 'latias-ex') ? -5 : myTurn === 1 ? 32 : 15;
          case 'dedenne-gx': case 'crobat-v': return obs.self.hand.length <= 3 && selfPokes.length < 6 ? 20 : 2;
          case 'tapu-lele-gx': return 10;
          case 'double-dragon-energy': return selfPokes.some(p => REGI_DEFS.has(p.def) && units(p) < 3) ? 28 : 6;
          case 'basic-grass-energy': case 'basic-fire-energy': return selfPokes.some(p => REGI_DEFS.has(p.def) && units(p) < 3) ? 24 : 8;
          case 'vs-seeker': return obs.self.trash.some(d => SUPPORTER_DEFS.has(d.def)) ? 22 : 4;
          case 'mysterious-treasure': case 'quick-ball': case 'ultra-ball': return myTurn <= 2 ? 18 : 8;
          case 'professor-sycamore': return obs.self.hand.length <= 4 ? 18 : 4;
          case 'muscle-band': return (obs.self.active && REGI_DEFS.has(obs.self.active.def) && !obs.self.active.tool) ? 16 : 4;
          case 'counter-catcher': return obs.self.prizesCount > obs.opponent.prizesCount ? 14 : 2;
          case 'guzma': return 14;
          case 'raihan': return 10;
          default: return 5;
        } })();
        if (raihanNeedsOn && selSourceDef === 'raihan') {
          // Q-41: Kibana fetches any card, so its pick is priced by what
          // is missing right now — the legacyNeeds adjustments, applied
          // to the generic search table as the base. (Single pick: no
          // picks-memory needed; "in hand" is the plain hand.)
          const effHand = (d) => obs.self.hand.some(c => c.def === d);
          const vInPlay = selfPokes.some(p => p.def === 'regidrago-v');
          const vstarInPlay = selfPokes.some(p => p.def === 'regidrago-vstar');
          const attackReady = selfPokes.some(p => REGI_DEFS.has(p.def) && units(p) >= 3);
          let v = searchBase;
          if (def === 'regidrago-vstar') {
            // the generic table says -10 unless a V is already in play;
            // a V in hand is the same missing piece, one step earlier.
            const pairable = vInPlay || effHand('regidrago-v');
            if (pairable && !effHand('regidrago-vstar') && !vstarInPlay) v = Math.max(v, 42);
          }
          if (def === 'double-dragon-energy' || def === 'basic-grass-energy' || def === 'basic-fire-energy') {
            if (regiCount > 0 && !attackReady) v += 8; // energy is what blocks the attack
            else if (attackReady) v -= 6;
          }
          if (def === 'vs-seeker' && !obs.self.hand.some(c => SUPPORTER_DEFS.has(c.def))) v += 10; // access to a supporter
          if (def === 'professor-sycamore' && obs.self.hand.length <= 3) v += 8; // the missing piece is cards
          if (def === 'quick-ball' || def === 'mysterious-treasure' || def === 'ultra-ball') {
            if (regiCount === 0 && !effHand('regidrago-v')) {
              const vPz = pz('regidrago-v');
              const vKnownOutsideDeck = selfPokes.filter(p => p.def === 'regidrago-v').length
                + selfPokes.filter(p => p.def === 'regidrago-vstar').length
                + obs.self.hand.filter(c => c.def === 'regidrago-v').length
                + obs.self.trash.filter(c => c.def === 'regidrago-v').length + (vPz ?? 0);
              if (vPz != null && vKnownOutsideDeck >= 4) v -= 15; // searching finds nothing
              else v += 6;
            }
          }
          return v;
        }
        return searchBase;
      };

      // The active Pokémon's hardest attack this turn (for the
      // evolveFirst comparison: evolve now vs swing with the plain V).
      const activeMaxDamage = Math.max(0, ...options.filter(o => o.kind === 'attack').map(o => o.damage || 0));

      // Lethal (lethalGuard): an attack option at THIS decision that
      // KOs the opposing Active and takes my last remaining prize(s)
      // — the game ends on that attack. Printed damage only (the
      // Muscle Band's +20 is the bandKO row's business).
      const prizesOf = (pv) => (pv ? (CARD_DEFS.get(pv.def)?.prizes ?? 1) : 0);
      const oppActiveNow = obs.opponent.active;
      const oppRemainNow = oppActiveNow ? oppActiveNow.hp - oppActiveNow.damage : Infinity;
      const lethalOption = (oppActiveNow && oppRemainNow > 0)
        ? options.find(o => o.kind === 'attack' && (o.damage || 0) >= oppRemainNow && prizesOf(oppActiveNow) >= obs.self.prizesCount)
        : undefined;
      const lethalNow = !!lethalOption;

      // dragKO: best attack damage I could deal this turn from one
      // of my fielded Pokémon (printed values, payable costs only):
      // its own attacks, plus a VSTAR's borrowed Dragon attacks
      // when りゅうむそう is payable.
      const payableBestDamage = (pv) => {
        if (!pv) return 0;
        const d = CARD_DEFS.get(pv.def);
        const us = unitsFromEnergyDefs((pv.energies || []).map(e => CARD_DEFS.get(e)), d?.type);
        let best = 0;
        for (const a of d?.attacks || []) {
          if (a.gx && obs.self.gxUsed) continue;
          if (!matchCostUnits(us, a.cost || [])) continue;
          // energyDrive: a dynamic-damage attack prices by the
          // Energy on both Actives (the attacker's own units are
          // us; the defender's side is the current opposing
          // Active — after a drag the dragged Pokémon's count
          // would apply, which this helper cannot know).
          const ad = (energyDriveOn && a.damageTimes?.fx === 'fx:value.energyOnBothActives')
            ? a.damageTimes.per * (us.length + units(obs.opponent.active))
            : (a.damage || 0);
          best = Math.max(best, ad);
        }
        if (d?.id === 'regidrago-vstar' && matchCostUnits(us, RYUMU_COST)) {
          for (const c of obs.self.trash) {
            const dd = CARD_DEFS.get(c.def);
            if (dd?.kind === 'pokemon' && dd.type === 'dragon') {
              for (const a of dd.attacks || []) {
                if (a.gx && obs.self.gxUsed) continue;
                best = Math.max(best, a.damage || 0);
              }
            }
          }
        }
        return best;
      };
      // Is this poke pick a Guzma / Counter Catcher drag? The pick
      // follows the trainer play; a bench-damage pick follows the
      // attack declaration instead — the more recent of the two
      // within my turn decides. (observe() exposes no purpose, so
      // the log is the only signal.)
      let dragThreshold = null;
      if (dragKOOn && pendingKind === 'selectPoke' && options.some(o => o.kind === 'selectPick' && o.poke
          && oppPokes.some(p => p.inst === o.poke))) {
        let playIdx = -1, playDef = null, atkIdx = -1;
        for (let i = state.log.length - 1; i >= 0; i--) {
          const e = state.log[i];
          if (e.type === 'turn.start' && e.seat === seat) break;
          if (playIdx < 0 && e.type === 'card.move' && e.category === 'play' && e.seat === seat) {
            const d = defOf(e.card);
            if (d === 'guzma' || d === 'counter-catcher') { playIdx = i; playDef = d; }
          }
          if (atkIdx < 0 && e.type === 'attack.declare' && e.seat === seat) atkIdx = i;
          if (playIdx >= 0 && atkIdx >= 0) break;
        }
        if (playIdx >= 0 && (atkIdx < 0 || playIdx > atkIdx)) {
          dragThreshold = playDef === 'guzma'
            ? Math.max(0, ...selfPokes.map(payableBestDamage))
            : payableBestDamage(obs.self.active);
        }
      }

      const score = (o) => {
        const base = KIND_SCORE[o.kind] ?? 0;
        switch (o.kind) {
          case 'evolve': {
            // evolveFirst: evolving the ACTIVE plain V into the
            // VSTAR outbids its own attack — unless that attack takes
            // a KO right now, which stays the priority.
            if (evolveFirstOn && defOf(o.card) === 'regidrago-vstar' && obs.self.active && o.poke === obs.self.active.inst) {
              const oppRemain = obs.opponent.active ? obs.opponent.active.hp - obs.opponent.active.damage : 0;
              if (oppRemain > activeMaxDamage) return base + 25;
            }
            return base;
          }
          case 'playBasic': {
            const def = handDef.get(o.card);
            if (def === 'regidrago-v') {
              let s = base + (myTurn === 1 ? (regiCount === 0 ? 40 : 20) : 15); // P#1/#3, Y#1
              // Tracker row: with every reachable VSTAR already on the
              // field, an extra V body can never evolve — benching it is
              // over-investment in a line that cannot be completed.
              if (prizeTrackerOn && maxLines != null && regiCount >= maxLines && regiCount > 0) s -= 25;
              return s;
            }
            if (def === 'latias-ex') return base + (myTurn === 1 ? 30 : selfPokes.some(p => p.def === 'latias-ex') ? 0 : 5); // P#2
            if (def === 'dialga-gx') {
              // C1 (fielding principle): Dialga GX is trash-supply — its
              // value is the attacks Ryuumusou copies from the trash. As a
              // bench body it is a 2-prize target whose own attacks this deck
              // can barely pay for, so fielding it mid-game is heavily
              // penalised. Exception: an empty bench (the "wall"/insurance
              // case — an active KO with no bench ends the game).
              return obs.self.bench.length === 0 ? base - 25 : base - 90;
            }
            if (def === 'kyurem') return base - 15;    // ワザマシン (interpolation)
            if (def === 'tapu-lele-gx' && leleNeedsOn) {
              // Q-29: Lele's value is access to a supporter. When the
              // hand already holds one, the access is worth less.
              return obs.self.hand.some(c => SUPPORTER_DEFS.has(c.def)) ? base - 10 : base + 10;
            }
            return base;
          }
          case 'setupBench': {
            const def = handDef.get(o.card);
            if (def === 'regidrago-v') return regiCount === 0 ? 40 : 20;
            if (def === 'latias-ex') return 30;
            if (def === 'dialga-gx' || def === 'kyurem') return -5;
            return 5;
          }
          case 'setupBenchDone': return -10;
          case 'setupActive': {
            // kafunSetup (Q-26): the second player's かふん
            // line needs スボミー in front — see the flag
            // comment. Everything else stays the flat 0
            // (P#4 undecided).
            if (kafunSetupOn && state.firstPlayer !== seat && handDef.get(o.card) === 'budew') return 50;
            return 0;
          }
          case 'attachEnergy': {
            let s = base;
            const cardDef = handDef.get(o.card);
            const target = selfPokes.find(p => p.inst === o.poke);
            const isActive = obs.self.active && o.poke === obs.self.active.inst;
            if (isActive) s += 15; // baseline
            if (target && REGI_DEFS.has(target.def)) {
              if (myTurn === 1) { s += 20; if (cardDef === 'basic-grass-energy') s += 5; } // Y#1
              if (myTurn >= 3 && !isActive) s += 25;                                        // P#7
              if (BASIC_ENERGY_DEFS.has(cardDef) && !target.energies.includes('double-dragon-energy')) s += 5; // Y#6 (partial)
            }
            if (cardDef === 'double-dragon-energy') s += 10;                                // P#8
            if (target && SUPPORT_POKEMON_DEFS.has(target.def) && selfPokes.some(p => REGI_DEFS.has(p.def) && units(p) < 3)) s -= 15;
            // ddeFinish: this attach completes a Regidrago's
            // りゅうむそう cost under the engine's matcher — the
            // single energy the whole board has been waiting for.
            if (ddeFinishOn && target && REGI_DEFS.has(target.def) && cardDef
                && !enginePayableRyumu(target.energies, target.def) && enginePayableRyumu([...target.energies, cardDef], target.def)) {
              s += 55;
              // vstarLineage: the same completion is worth more on
              // the win line itself — the VSTAR first, then the V
              // that can evolve this turn — and less on a plain V
              // while a VSTAR in play is still waiting for its own.
              if (vstarLineageOn) {
                if (target.def === 'regidrago-vstar') s += 30;
                else if (target.def === 'regidrago-v' && obs.self.hand.some(c => c.def === 'regidrago-vstar')) s += 15;
                else if (target.def === 'regidrago-v' && selfPokes.some(p => p.def === 'regidrago-vstar' && !enginePayableRyumu(p.energies, p.def))) s -= 30;
              }
            }
            // akamatsuFinish (attach side): this attach does not
            // complete the ACTIVE VSTAR by itself, but together
            // with the Akamatsu still in hand (supporter not yet
            // played) one more basic completes the cost — the
            // attach is the first half of the completion and is
            // priced like one. Needs a borrow source waiting in
            // the trash, or the completed cost buys no attack.
            if (akamatsuFinishOn && target && isActive && target.def === 'regidrago-vstar' && cardDef
                && !supporterPlayedThisTurn
                && obs.self.hand.some(c => c.def === 'akamatsu')
                && obs.self.trash.some(d => d.def in WAZAMASHIN_DEFS)
                && !enginePayableRyumu(target.energies, target.def)
                && !enginePayableRyumu([...target.energies, cardDef], target.def)
                && (enginePayableRyumu([...target.energies, cardDef, 'basic-grass-energy'], target.def)
                    || enginePayableRyumu([...target.energies, cardDef, 'basic-fire-energy'], target.def))) {
              s += 55;
            }
            // vstarProgress (Q-63): an attach that does not complete
            // the VSTAR's cost still moves it one step closer. The
            // completion flip is priced above (ddeFinish); the steps
            // before it were earning only the generic rows.
            if (vstarProgressOn && target && target.def === 'regidrago-vstar' && cardDef
                && !enginePayableRyumu(target.energies, target.def) && !enginePayableRyumu([...target.energies, cardDef], target.def)) {
              s += 20;
            }
            // wallFuel: the active is a non-Regidrago wall that
            // cannot retreat yet (no retreat option is offered), a
            // bench Regidrago can already pay りゅうむそう, and
            // this attach would let the wall retreat — the wall
            // steps aside and the ready Regidrago comes in.
            // Retreat availability is read from the options
            // themselves, so a free retreat (Skyline) is honoured
            // without a special case.
            if (wallFuelOn && target && isActive && !REGI_DEFS.has(target.def)
                && !options.some(o => o.kind === 'retreat')
                && selfPokes.some(p => REGI_DEFS.has(p.def) && enginePayableRyumu(p.energies, p.def))) {
              const rc = CARD_DEFS.get(target.def)?.retreat ?? 0;
              const after = units(target) + (cardDef === 'double-dragon-energy' ? 2 : 1);
              if (units(target) < rc && after >= rc) s += 40;
            }
            // retreatFuel: the active cannot retreat yet and is
            // not itself the ready attacker, while a bench
            // Regidrago can already pay りゅうむそう. Pay the
            // steps toward the active's retreat cost (progress
            // +25 for any active; completion +40 only for a
            // Regidrago active, the case wallFuel excludes —
            // a non-Regidrago completion is wallFuel's +40).
            if (retreatFuelOn && target && isActive && cardDef
                && !options.some(o => o.kind === 'retreat')
                && !enginePayableRyumu(target.energies, target.def)
                && selfPokes.some(p => p.inst !== target.inst && REGI_DEFS.has(p.def) && enginePayableRyumu(p.energies, p.def))) {
              const rc = CARD_DEFS.get(target.def)?.retreat ?? 0;
              const after = units(target) + (cardDef === 'double-dragon-energy' ? 2 : 1);
              if (rc > 0 && units(target) < rc) {
                if (after >= rc) { if (REGI_DEFS.has(target.def)) s += 40; }
                else s += 25;
              }
            }
            // retreatNowFirst: this attach completes the active's
            // retreat cost NOW and a bench Regidrago can already
            // pay りゅうむそう — the active steps aside and the
            // attack happens this turn. Priced above progressing
            // a second Regidrago, below completing one.
            if (retreatNowFirstOn && target && isActive && cardDef
                && !options.some(o => o.kind === 'retreat')
                && !enginePayableRyumu(target.energies, target.def)
                && obs.self.bench.some(p => REGI_DEFS.has(p.def) && enginePayableRyumu(p.energies, p.def))) {
              const rc = CARD_DEFS.get(target.def)?.retreat ?? 0;
              const after = units(target) + (cardDef === 'double-dragon-energy' ? 2 : 1);
              if (rc > 0 && units(target) < rc && after >= rc) s += 30;
            }
            return s;
          }
          case 'attachTool': {
            let s = base;
            // bandAttacker: Muscle Band's +20 applies only to
            // damage-dealing attacks. On a target that is neither
            // the Regidrago line nor able to pay a damage-dealing
            // attack right now, the band can never add anything —
            // keep it in hand for the attack line instead (priced
            // below ending the turn, like the other "do not spend
            // it here" rows).
            if (bandAttackerOn && handDef.get(o.card) === 'muscle-band') {
              const t = selfPokes.find(p => p.inst === o.poke);
              if (t && !REGI_DEFS.has(t.def) && payableBestDamage(t) <= 0) s -= 140;
            }
            return s;
          }
          case 'attack': {
            let s = base + Math.min(o.damage || 0, 200) / 10;
            // lethalGuard: this attack ends the game — lift it
            // clear of every non-attack alternative.
            if (lethalGuardOn && lethalOption === o) s += 40;
            if (bandKOOn) {
              const atkSelf = obs.self.active;
              const oppActive = obs.opponent.active;
              if (atkSelf && atkSelf.tool === 'muscle-band' && oppActive && (o.damage || 0) > 0) {
                const remain = oppActive.hp - oppActive.damage;
                const d = o.damage || 0;
                if (d < remain && d + 20 >= remain) s += 30; // Q-59: the band flips this KO
              }
            }
            const isTimeless = o.attackName === 'タイムレスGX' || (o.label || '').includes('タイムレスGX');
            if (isTimeless && !obs.self.gxUsed) s += myTurn === 2 ? 50 : myTurn >= 3 ? 20 : 0; // P#6 / Y#2 (+20 later: interpolation)
            const isSakebi = o.attackName === 'てんのさけび' || (o.label || '').includes('てんのさけび');
            if (isSakebi) {
              s += burn('mill3'); // mills own deck
              // deckGuard: the energy search is progress only while it
              // completes an attack-ready attacker. With >= 3 units
              // already attached and <= 10 cards left, it is deck burn.
              if (deckGuardOn && deckLeft <= 10 && obs.self.active && units(obs.self.active) >= 3) s -= 55;
            }
            // clockUpZero (Q-05 reverse side): at hand >= 6 the
            // draw is exactly zero — discount the pass below the
            // development rows (see the flag comment).
            if (clockUpZeroOn && o.attackName === 'クロックアップ' && obs.self.hand.length >= 6) s -= 40;
            // ryumuRecursion (Q-79): the copied attack is itself
            // りゅうむそう — an empty declaration priced at the
            // flat attack base (see the flag comment).
            if (ryumuRecursionOn && o.copyFrom !== undefined) {
              const srcE = obs.self.trash.find(d => d.inst === o.copyFrom);
              const copied = srcE ? CARD_DEFS.get(srcE.def)?.attacks?.[o.attackIndex] : null;
              if (copied && copied.mechanism === 'fx:mechanism.copyAttackFromTrash') s -= 40;
            }
            // developFirst: empty bench, non-KO attack — develop
            // first (see the flag comment). The attack remains
            // available after the development rows have run.
            if (developFirstOn && obs.self.bench.length === 0 && !isSakebi && !isTimeless
              && o.attackName !== 'クロックアップ') {
              const oppA = obs.opponent.active;
              const remain = oppA ? oppA.hp - oppA.damage : Infinity;
              if ((o.damage || 0) < remain) s -= 45;
            }
            // noCloseWithDev: same scene as developFirst, but a
            // development option is still among the legal options
            // — the attack must not close the turn yet (see the
            // flag comment).
            if (noCloseWithDevOn && obs.self.bench.length === 0 && !isSakebi && !isTimeless
              && o.attackName !== 'クロックアップ') {
              const oppA = obs.opponent.active;
              const remain = oppA ? oppA.hp - oppA.damage : Infinity;
              if ((o.damage || 0) < remain) {
                const hasDev = options.some(x => x.kind === 'playBasic' || x.kind === 'evolve'
                  || (x.kind === 'playTrainer' && x.card && DEV_TRAINER_DEFS.has(defOf(x.card))));
                if (hasDev) s -= 55;
              }
            }
            return s;
          }
          case 'retreat': {
            let s = base;
            // lethalGuard: with the winning attack on the table,
            // retreating is how game3 T26 was lost.
            if (lethalGuardOn && lethalNow) s -= 150;
            // retreatGuard: the switch-in takes the same exposure
            // (same or more prizes, cannot attack back) while the
            // charged main attacker loses its charge — the retreat
            // protects nothing, so it falls below ending the turn.
            if (retreatGuardOn && obs.self.active && REGI_DEFS.has(obs.self.active.def) && units(obs.self.active) >= 3) {
              const t = selfPokes.find(p => p.inst === o.poke);
              if (t && prizesOf(t) >= prizesOf(obs.self.active) && units(t) === 0) s -= 130;
            }
            if (vstarSwitchOn) {
              const readyVstar = obs.self.bench.some(p => p.def === 'regidrago-vstar' && units(p) >= 3);
              if (readyVstar && obs.self.active && obs.self.active.def === 'regidrago-v') {
                const oppRemain = obs.opponent.active ? obs.opponent.active.hp - obs.opponent.active.damage : 0;
                const borrowKO = obs.self.trash.some(d =>
                  (d.def === 'koraidon-ex' && oppRemain <= 280) ||   // Kaiser Tackle
                  (d.def === 'dragapult-ex' && oppRemain <= 200) ||  // Phantom Dive
                  (d.def === 'dialga-gx' && oppRemain <= 150));      // Timeless GX
                if (!(oppRemain <= 130 || myTurn < 2) && borrowKO) s = base + 95; // Dragon Laser already KOs — no switch needed
              }
            }
            // wallBreak: a non-Regidrago active (the スボミー wall)
            // steps aside for a charged bench Regidrago when a
            // borrow source is waiting in the trash.
            if (wallBreakOn && obs.self.active && !REGI_DEFS.has(obs.self.active.def)) {
              const t = selfPokes.find(p => p.inst === o.poke);
              if (t && REGI_DEFS.has(t.def) && units(t) >= 3 && obs.self.trash.some(d => d.def in WAZAMASHIN_DEFS)) s += 95;
            }
            return s;
          }
          case 'playTrainer': {
            let s = base;
            const name = o.label;
            if (['プラターヌ博士', 'ゼイユ', 'ナンジャモ', 'キバナ'].includes(name)) s += obs.self.hand.length <= 4 ? 25 : -30; // baseline
            if (name === 'グズマ') {
              s += 15; // baseline
              // P2 (drag-out relation): Guzma's value is the target it
              // drags. Press it only when the opponent's bench holds a
              // target worth dragging — KO-able (remaining HP <= 210, the
              // same bound as the selectPick row) or already charged.
              const dragTarget = obs.opponent.bench.some(p => (p.hp - p.damage) <= 210 || units(p) >= 2);
              if (dragTarget) s += 20;
              // lethalGuard: the winning attack is already on the
              // table against the CURRENT opposing Active — dragging
              // a different Pokémon in can only talk us out of it.
              if (lethalGuardOn && lethalNow) s -= 150;
              // guzmaYield: no KO-able drag target for my best
              // attack this turn, and my own switch does not enable
              // an attack either — the play produces nothing
              // (game2 T3: an energy-less Koraidon active, a bench
              // V with nothing attached).
              if (guzmaYieldOn) {
                const koDrag = activeMaxDamage > 0 && obs.opponent.bench.some(p => (p.hp - p.damage) <= activeMaxDamage);
                const switchEnables = activeMaxDamage === 0 && obs.self.bench.some(p => REGI_DEFS.has(p.def) && units(p) >= 3);
                if (!koDrag && !switchEnables) s -= 40;
              }
              // guzmaKeepAttacker: the forced own switch gives up
              // the active spot of the attack line itself. The
              // active is a Regidrago that can attack now or is
              // one attach short, and nothing on the bench can
              // attack after the switch — the play trades away
              // the attacker for the drag.
              if (guzmaKeepAttackerOn) {
                const act = obs.self.active;
                if (act && REGI_DEFS.has(act.def)) {
                  let readyOrShort = false;
                  if (act.def === 'regidrago-vstar') {
                    readyOrShort = enginePayableRyumu(act.energies, act.def)
                      || enginePayableRyumu([...act.energies, 'basic-grass-energy'], act.def)
                      || enginePayableRyumu([...act.energies, 'double-dragon-energy'], act.def);
                  } else {
                    // plain V: Dragon Laser [grass, grass] — count
                    // grass-capable units (DDE counts double).
                    const gc = (act.energies || []).reduce((a, e) => a + (e === 'double-dragon-energy' ? 2 : e === 'basic-grass-energy' ? 1 : 0), 0);
                    readyOrShort = gc >= 1;
                  }
                  const benchCanAttack = obs.self.bench.some(p =>
                    (REGI_DEFS.has(p.def) && enginePayableRyumu(p.energies, p.def)) || units(p) >= 3);
                  // -200, not a nudge: in the loop-6 game2 T14
                  // scene the only alternative was ending the
                  // turn (-100), and the play (75 with the drag
                  // bonus) must fall below that — the same
                  // calibration as retreatGuard's -130 against
                  // the retreat base.
                  if (readyOrShort && !benchCanAttack) s -= 200;
                }
              }
            }
            if (name === 'カウンターキャッチャー') {
              s += 30; // Y#5 (engine offers it only when behind on prizes)
              if (catcherOnceOn && playedThisTurnCount('counter-catcher') >= 1) s -= 90; // seed45 T13: the repeat undoes the first drag
              if (lethalGuardOn && lethalNow) s -= 150; // lethalGuard: same reasoning as Guzma — do not drag away from the winning KO
            }
            if (name === 'アカマツ' && akamatsuFinishOn) {
              // akamatsuFinish (supporter side): the basic energy
              // Akamatsu attaches is the last unit of りゅうむそう.
              // Pays ddeFinish's +55 when it completes an attack
              // this turn: the active VSTAR one basic short, or a
              // bench VSTAR one basic short behind a Basic active
              // that retreats for free under Latias ex's Skyline.
              const oneShort = (p) => p && p.def === 'regidrago-vstar'
                && !enginePayableRyumu(p.energies, p.def)
                && (enginePayableRyumu([...p.energies, 'basic-grass-energy'], p.def)
                    || enginePayableRyumu([...p.energies, 'basic-fire-energy'], p.def));
              if (obs.self.trash.some(d => d.def in WAZAMASHIN_DEFS)) {
                if (oneShort(obs.self.active)) s += 55;
                else if (obs.self.active && CARD_DEFS.get(obs.self.active.def)?.stage === 'basic'
                    && selfPokes.some(p => p.def === 'latias-ex')
                    && obs.self.bench.some(oneShort)) s += 55;
              }
            }
            if (name === 'ヒスイのヘビーボール' && prizeTrackerOn) {
              // Tracker row: Heavy Ball is the only way to pull a Basic
              // out of the Prizes. When the tracker has PROVEN a needed
              // Basic is sitting there, the Ball stops being a lottery.
              const handHas = (d) => obs.self.hand.some(c => c.def === d);
              const inPlay = (d) => selfPokes.some(p => p.def === d);
              if ((pz('regidrago-v') ?? 0) >= 1 && regiCount === 0 && !handHas('regidrago-v')) s += 35;
              else if (['regidrago-v', 'latias-ex', 'budew'].some(d => (pz(d) ?? 0) >= 1 && !handHas(d) && !inPlay(d))) s += 20;
            }
            if (name === 'キバナ') s += 30 + 15;                 // Y#5 (engine offers it only the turn after a KO) + C5: press the recovery turn harder
            if (name === 'バトルコンプレッサー') {
              const dd = obs.self.trash.map(d => d.def);
              if (myTurn <= 3 && !dd.includes('dragapult-ex') && !dd.includes('dialga-gx')) s += 15; // feeds P#6/Y#2
            }
            if (name === 'メガトンブロアー') {
              // Targets per the printed text: opponent's tools and
              // special energies (Double Dragon Energy is the only
              // special energy in this pool) plus the stadium in play.
              if (blowerTargetOn) {
                const oppTarget = oppPokes.some(p => p.tool || p.energies.includes('double-dragon-energy'));
                const stadiumCounts = obs.stadium != null && !(blowerOwnNotTargetOn && ownerOf(obs.stadium.inst) === seat);
                const hasTarget = oppTarget || stadiumCounts;
                if (!hasTarget) s -= 80; // seed45 T1: no target — do not spend the ACE SPEC
                // blowerOwnNotTarget: the only "target" was my
                // own stadium — the play's sole effect is
                // trashing my own card, strictly worse than
                // ending the turn; the -80 above only ties
                // endTurn (-100), so push it clearly below.
                if (blowerOwnNotTargetOn && !oppTarget && obs.stadium && ownerOf(obs.stadium.inst) === seat) s -= 50;
              }
              // Q-38 residual: the play also trashes the stadium in
              // play — when that stadium is MINE, the cost is real
              // even with an opponent-side target.
              if (blowerOwnStadiumOn && obs.stadium && ownerOf(obs.stadium.inst) === seat) s -= 60;
            }
            if (name === '頂への雪道' && pathWaitsLegacyOn && !obs.self.vstarUsed && selfPokes.some(p => p.def === 'regidrago-vstar')) s -= 70; // Q-37a: do not lock away an unused Legacy Star
            // deck restraint: penalise moves that shrink my own deck.
            // Carmine / Iono shuffle the hand back first, so with a large
            // hand they are deck-neutral or deck-positive: no penalty then.
            if (name === 'プラターヌ博士') s += burn('refresh');
            if (name === 'ゼイユ' && obs.self.hand.length <= 5) s += burn('refresh');
            // deckGuard: a full refresh with a non-small hand at
            // <= 10 cards left trades deck for cards we may not need.
            if (deckGuardOn && deckLeft <= 10 && obs.self.hand.length >= 5 && (name === 'プラターヌ博士' || name === 'ゼイユ')) s -= 40;
            if (name === 'ナンジャモ' && obs.self.hand.length <= obs.self.prizesCount) s += burn('refresh');
            // nanjamoMutual (Q-36): the opponent's side of the
            // trade. obs.opponent.hand is the count only.
            if (nanjamoMutualOn && name === 'ナンジャモ' && deckLeft >= 15) {
              const myNet = obs.self.prizesCount - (obs.self.hand.length - 1);
              const oppNet = obs.opponent.prizesCount - obs.opponent.hand;
              if (myNet - oppNet <= -3) s -= 40;
            }
            // nanjamoKeep (Q-36 remainder): the kept card in the
            // shuffled hand. Scene shared with mirror counter 30.
            if (nanjamoKeepOn && name === 'ナンジャモ' && nanjamoKeepScene()) s -= 40;
            if (['クイックボール', 'ハイパーボール', 'ミステリートレジャー'].includes(name)) s += burn('search');
            if (name === 'バトルコンプレッサー') s += burn('mill3');
            if (name === 'キバナ' || name === 'アカマツ') s += burn('search');
            return s;
          }
          case 'useAbility': {
            let s = base;
            if (DRAW_ABILITIES.has(o.ability) && myTurn <= 3) s += 15; // setup machinery (interpolation)
            if (DRAW_ABILITIES.has(o.ability)) s += burn('draw');
            if (o.ability === 'レガシースター') { s += legacyBonus(); if (legacyHoldOn && legacyHoldScene(o)) s -= 40; } // legacyHold (Q-74): price the hold in a hold scene
            // C5: たむけのまい is only offered on the turn after my Pokémon
            // was KO'd (engine condition) — the recovery turn. Press it.
            if (o.ability === 'たむけのまい') { s += 25; if (tamukeRestraintOn) s += burn('draw'); } // Q-35: it draws 3 — the deck restraint applies to it too
            // Q-25: Reset Hole trashes whichever stadium is in play
            // and trashes Marshadow itself. My own stadium is never
            // a target; the opponent's Path (suppressing my GX
            // abilities) is the real one.
            if (o.ability === 'リセットホール' && resetHoleTargetOn && obs.stadium) {
              if (ownerOf(obs.stadium.inst) === seat) s -= 200;
              else if (obs.stadium.def === 'path-to-the-peak') s += 30;
              else if (obs.stadium.def === 'stormy-mountains') s -= 30; // their Mountains serve my Regidrago too
            }
            return s;
          }
          case 'useStadium': return base + (rTier >= 2 ? -15 * (rTier - 1) : 0); // Stormy Mountains search burns deck -1
          case 'confirmYes': {
            const label = o.label || '';
            let s = 50;
            if (label.includes('デデチェンジ')) { if (obs.self.hand.length >= 5) s = -60; s += burn('draw'); if (deckGuardOn && deckLeft <= 10 && obs.self.hand.length >= 4) s -= 50; }
            else if (label.includes('たむけのまい')) { s += 25; if (tamukeRestraintOn) s += burn('draw'); } // C5 + Q-35 restraint (confirm path, if offered that way)
            else if (label.includes('ナイトアセット') || label.includes('ワンダータッチ')) { s += burn('draw'); if (deckGuardOn && deckLeft <= 10 && obs.self.hand.length >= 4) s -= 50; if (leleNeedsOn && label.includes('ワンダータッチ') && !obs.self.hand.some(c => SUPPORTER_DEFS.has(c.def))) s += 12; } // Q-29: the touch is the only supporter access in hand
            else if (label.includes('レガシースター')) { s += legacyBonus(); if (legacyHoldOn && legacyHoldScene(null)) s -= 40; } // legacyHold (Q-74), confirm path
            return s;
          }
          case 'bonusDraw': return 50;
          case 'selectFinish': return finishScore;
          case 'selectPick': {
            if (o.poke) {
              const opp = oppPokes.find(p => p.inst === o.poke);
              if (opp) { // switch / snipe target: charged or near-KO first (Y#3 partial)
                const remain = opp.hp - opp.damage;
                let v = 50 + units(opp) * 8 + (remain <= 210 ? 12 : 0) + (opp.def === 'regidrago-vstar' ? 14 : opp.def === 'regidrago-v' ? 10 : 0);
                // dragKO: a drag target this turn's attack can KO
                // is worth taking first.
                if (dragThreshold !== null && dragThreshold > 0 && remain <= dragThreshold) v += 30;
                return v;
              }
              const own = selfPokes.find(p => p.inst === o.poke);
              if (own) {
                if (selfSwitchCtx) {
                  // Q-52 split row (switch-in): bring up the Pokémon
                  // that can attack this turn. units>=3 is the TOP of
                  // the order here, not a -10 overcharge.
                  const u = units(own);
                  return 50 + (REGI_DEFS.has(own.def) ? 25 : 0) + (u >= 3 ? 14 : u === 2 ? 8 : u * 3);
                }
                return 50 + (REGI_DEFS.has(own.def) ? 25 : 0) + (units(own) >= 3 ? -10 : units(own) * 4);
              }
              return 50;
            }
            return 50 + pickValue(defOf(o.card));
          }
          case 'distributeAdd': { // Phantom Dive counters: finish what can be finished (Y#3 partial)
            const t = oppPokes.find(p => p.inst === o.poke);
            if (!t) return 50;
            const remain = t.hp - t.damage;
            // counterCap: this target already carries enough
            // counters to be KO'd — surplus counters buy nothing.
            if (counterCapOn && remain <= 0) return 5;
            return 50 + (remain === 10 ? 45 : Math.max(0, 20 - Math.floor(remain / 10)));
          }
          case 'promote': { // auxiliary: promote a charged Regidrago, not a support body
            const t = selfPokes.find(p => p.inst === o.poke);
            if (!t) return 50;
            return 50 + (t.def === 'regidrago-vstar' ? 30 : t.def === 'regidrago-v' ? 18 : t.def === 'latias-ex' ? 14 : 0) + units(t) * 6;
          }
          case 'trashBench': {
            const t = selfPokes.find(p => p.inst === o.poke);
            if (!t) return 50;
            if (t.def === 'regidrago-vstar') return 20;
            if (t.def === 'regidrago-v') return 40;
            if (t.def === 'latias-ex') return 58;
            return 80; // support bodies are the most expendable
          }
          case 'heavyTake': {
            const label = o.label || '';
            if (label.includes('ラティアス')) return 76;
            if (label.includes('レジドラゴV')) return 90;
            // heavyTakeAll: any Basic take clears the pass (70) —
            // taking costs nothing, the Ball swaps into the Prizes.
            return heavyTakeAllOn ? 75 : 62;
          }
          case 'heavyPass': return 70; // take only Regidrago V / Latias ex from prizes
          case 'heavySwap': { // swap out the least useful hand card
            const def = handDef.get(o.card);
            if (def === 'regidrago-vstar') return 30;
            const sameSupport = SUPPORTER_DEFS.has(def) && obs.self.hand.filter(c => c.def === def).length >= 2;
            if (sameSupport) return 80;
            if (BASIC_ENERGY_DEFS.has(def) && obs.self.hand.filter(c => BASIC_ENERGY_DEFS.has(c.def)).length >= 3) return 75;
            if (def === 'battle-compressor' && myTurn >= 5) return 70;
            return 55;
          }
          case 'akamatsuToHand': return 50;
          case 'akamatsuNone': return 40;
          case 'payPick': { // retreat payment: old auto order (basic first, DDE last)
            const def = defOf(o.card);
            if (def === 'double-dragon-energy') return 20;
            if (BASIC_ENERGY_DEFS.has(def)) return 60;
            return 40;
          }
          default: return base;
        }
      };

      let best = null, bestScore = -Infinity;
      for (const o of options) {
        const s = score(o);
        if (s > bestScore) { bestScore = s; best = o; }
      }
      const choice = best || options[0];
      if (choice && choice.kind === 'confirmYes' && (choice.label || '').includes('ワンダータッチ')) { touchTurn = myTurn; touchLogIdx = state.log.length; }
      if (selMode === 'legacystar' && choice && choice.kind === 'selectPick' && choice.card) {
        const d = defOf(choice.card);
        if (d) legacyPicks.push(d);
      }
      return choice;
    } catch (err) {
      return options[0];
    }
  };
  agentFn.tracker = tracker; // verification hooks (tests/prize-tracker-check.mjs)
  return agentFn;
}

// ---------- 蠱毒の土台ポリシー (kodoku base policy) ----------
// ONE shared score sheet that drives every deck in the jar
// (基準 deck.json + C-1..C-5) as-is. Ken's decision (2026-12-01):
// 「全型共通の土台ポリシーから始める」. This is the baseline the
// jar is measured from; per-type tuning comes later and is NOT
// done here. guidedAgent (M36) is untouched and stays the tuned
// policy for the base deck only.
//
// Shape: the same score-sheet form as the rest of this file —
// kind base scores + situational rows + role tables for the
// selections. Everything is derived from the CURRENT deck's
// board via observe() + the setup instance map; nothing reads
// deck.json totals, and there is no prize tracker (that is an
// M-series refinement, not part of the shared core).
//
// Sources for the rows:
//  - The shared core (Regidrago VSTAR + りゅうむそう) and the
//    recorded play principles: evolve before attacking unless
//    the attack KOs; attack last; take the KO when it is there,
//    otherwise advance preparation; deck restraint tiers in a
//    deck-out race (the BURN table is M36's, reused verbatim —
//    it is deck-agnostic); Legacy Star fires early to stock the
//    trash, held when the board is winning comfortably
//    (ひど's line: 「本当に困った時か、勝ちに行くときに使う」);
//    a no-target Blower is a whiff; a wall steps aside for a
//    ready bench Regidrago.
//  - Variant-card roles: files/regidrago-tags-draft.md (5)
//    候補カード — supply Dragons (進化元がリストに無く場に出ない),
//    draw/refresh classes, gust class, removal class, and the
//    proposed-tag families (付け替え / トラッシュから山札に戻す).
//  - Usage checks for the three cards whose role in these lists
//    was ambiguous (2026-12-01, Ken's instruction to look them
//    up rather than guess):
//      リーフィアV — turn-1 りょくかさいぼう charges a Regidrago
//        V from the deck so turn 2 can fire りゅうむそう
//        (ポケざんまい「レジドラゴVSTARのデッキ構築＆レシピ」;
//        お宝創庫「エクストラレギュレーション レジドラゴVSTAR
//        デッキ紹介」).
//      ハバタクカミ — a 1-of tech that sits Active to switch off
//        the opposing Active's Ability (ンニー, CL愛知2025
//        エクストラ大会レポート, note.com). Its lock value is
//        NOT priced here (see the report note); it is priced as
//        a playable 1-prize basic with a real attack.
//      メガガルーラex — in its own deck an Active draw engine +
//        attacker (ポケカファクトリー, 10/1 シティ優勝デッキ
//        解説); in C-2 the same body is the early Active / draw
//        seat while Regidrago sets up (tags draft: バトル場常駐型).
//  - ぐんぐんシェイク is priced from its printed text (evolve
//    from the deck, then the turn ends) — an evolution route,
//    not a heal.
const BASE_REGI_DEFS = new Set(['regidrago-v', 'regidrago-vstar']);
const BASE_REFRESH_SUPPORTERS = new Set(['professor-sycamore', 'professor-research', 'carmine', 'iono', 'marnie', 'n', 'lillie-determination']);
const BASE_DRAW_SUPPORTERS = new Set(['professor-sycamore', 'professor-research', 'carmine']);
const BASE_SEARCH_ITEMS = new Set(['quick-ball', 'ultra-ball', 'mysterious-treasure', 'battle-vip-pass', 'secret-box', 'earthen-vessel']);
// The dig items for the digOrder row: everything playable
// repeatedly within a turn that changes what the hand can see
// before the once-per-turn supporter is committed — the search
// items above plus the compressor (stocks the trash), the
// Heavy Ball (looks into the Prizes) and the seekers (fetch a
// supporter out of the trash; the engine only offers them when
// a fetch target exists).
const DIG_ITEM_DEFS = new Set([...BASE_SEARCH_ITEMS, 'battle-compressor', 'hisuian-heavy-ball', 'vs-seeker', 'battle-searcher']);
const BASE_BASIC_ENERGY = new Set(['basic-grass-energy', 'basic-fire-energy']);
// Extra value of a borrowed attack beyond its printed damage
// (the effect the damage number cannot see). Names not listed
// price at printed damage only.
const BASE_COPY_FX = {
  'ファントムダイブ': 25,   // + 6 counters onto the bench
  'トライフロスト': 45,     // 0 printed; 3 counters x up to 3 targets
  'タイムレスGX': 35,       // 150 + an extra turn (GX, once)
  'ディストーション': 20,   // Item lock on the opponent
  'ドミネートエコー': 15,   // Item lock until my next turn ends
  'アイアンローリング': 15, // this Pokemon takes -80 next turn
  'ラウドソニック': 10,     // special-energy lock
  'ばくおんぱGX': 20,       // 0 printed; trims the opponent's hand
  'ワイドブラスト': 0,      // handled specially: per opposing bench body
};
const BASE_KIND = {
  attack: 90, evolve: 95, playBasic: 70, attachEnergy: 60, playTrainer: 40,
  useAbility: 35, useStadium: 30, attachTool: 25, retreat: 10, endTurn: -100,
  setupActive: 0, setupBench: 0, promote: 0,
};
// Opening-Active preference: the Regidrago line first, then the
// 1-prize walls / techs, then the draw seats, and the 2-3 prize
// support bodies last. Supply Dragons (場に出ない) sit at the
// bottom — they are only ever a forced start.
const BASE_START_TABLE = {
  'regidrago-v': 100, 'budew': 82, 'flutter-mane': 78, 'wobbuffet': 74,
  'mega-kangaskhan-ex': 72, 'leafeon-v': 66, 'squawkabilly-ex': 62,
  'marshadow': 60, 'ogerpon-ex-teal': 55, 'sudowoodo': 55,
  'alolan-grimer': 50, 'latias-ex': 45, 'dedenne-gx': 35, 'crobat-v': 35,
  'tapu-lele-gx': 35, 'oricorio-gx': 35,
};

export function basePolicyAgent(variant = {}) {
  // Candidate flags (default ON once the candidate's Plan B run
  // adopts it; pass an explicit false to reproduce the old row):
  //  - energySwitchEarly: price エネルギーつけかえ by the general
  //    rule — a basic energy pooled on a non-attacker belongs on a
  //    Regidrago still short of りゅうむそう — instead of demanding
  //    a Regidrago already built to >= 2 units. ADOPTED 2026-12-01
  //    (kodoku round-robin, same seeds as baseline): C-5 fire rate
  //    +10.8pt on both lists, switch use 0.24–0.25 -> 0.84–0.85,
  //    win rate +2.9/+1.7pt, no other deck worse than -1.5pt.
  //  - pickBaseline (欠陥A, candidate, default OFF): add the +50
  //    baseline to the pick stage's relative-value tables
  //    (needsValue / supporterFetchValue / the rod table) so a
  //    "take the free card" pick is priced on the same absolute
  //    scale as selectFinish (52 deck-search / 58 trash-recovery).
  //    Without it the pick side returns 6–72 while finish sits at
  //    52–58, so most free takes lose to declining: Wonder Touch /
  //    search-ball / Legacy Star / rod picks are refused even with
  //    a 2-card hand and 12 candidates. guidedAgent prices the same
  //    tables as 50 + value; the base table forgot the offset.
  //    Scoped to the three relative tables only — the absolute-scale
  //    pick rows (bench, compressor, akamatsu / shake / hourglass /
  //    attach purposes, hand-cost) are untouched.
  //    MEASURED 2026-12-01 (RESULTS.md, 欠陥A): the blanket +50
  //    erased all 17,379 declines but cost the base -4.2pt and
  //    C-3 -3.9pt of cross win rate, so it was REJECTED. Taking is
  //    not free: it thins the deck, clogs the hand, and pulls fuel
  //    out of the trash. pickSelective prices takes by content and
  //    situation instead (default OFF).
  //  - pickSelective (欠陥A second candidate, default OFF): the
  //    same three relative tables get the +50 baseline ONLY when
  //    the table itself says the card is worth taking. Gate for
  //    deck-search / trash-recovery: v >= 30 + 10 * rTier, where
  //    rTier is the deck-restraint tier already used by the burn
  //    rows (deck <= 15/10/5). 30 is the lowest value the round-2
  //    probe verified as a should-take (a supporter at 30 with a
  //    5-card hand, a 3rd Regidrago V at 30); below 30 the table
  //    says "don't take" (energy-not-short 26, generic items
  //    24/26, a supply dragon out of the trash 10). The rTier
  //    slope prices deck-thinning: when the deck is thin only
  //    strong-need takes still beat finish. The rod gate is a
  //    flat 30 — a card returns to the deck, so it thickens
  //    rather than thins it and carries no hand pressure. The
  //    compressor finish becomes fuel-aware (see below).
  //    Gate levels and the 30/48/70 compressor numbers are
  //    GUESSES anchored to the probe cases, not measured values.
  //    MEASURED 2026-12-01 (RESULTS.md, 欠陥A 第2候補): declines
  //    fell to 0.13–0.18x and the paired A/B read 54.3%, but
  //    C-1's deck-out losses rose 56 -> 68 (+21%), past the 15%
  //    harm cap — REJECTED. C-1's takes carry high need values
  //    and pass the gate at every tier; a raw value above the
  //    finish line (52/58) is taken even with no bonus at all.
  //  - pickThinGuard (欠陥A third candidate, default OFF; a
  //    modifier measured ON TOP of pickSelective): a staged
  //    discount on the take price in the deck-search and
  //    trash-recovery pick branches, indexed by the same rTier
  //    (deck <= 15/10/5): [0, 10, 25, 45]. It applies AFTER the
  //    selective gate, to the final score, so it also closes
  //    the raw-value pass-through (a 55-value take at rTier 3
  //    drops to 10 and declines). Only the strongest rows
  //    survive a nearly-empty deck: value 72/70 with the +50
  //    bonus land at 77/75, still above the 58 finish; value
  //    58 and below decline. The rod branch is excluded — a
  //    card returns to the deck there, thickening it. The
  //    discount levels are GUESSES anchored to the finish
  //    lines (52/58) and the table's top values (72/70).
  //  - ryumuRecursion (Q-79; Ken's decision 2026-12-01: the
  //    empty declaration goes to ZERO, default ON): when the
  //    copied attack is itself りゅうむそう — the source Dragon
  //    in the trash is a Regidrago VSTAR — the copy is an empty
  //    declaration (0 damage, no effect). M36's -40 row was
  //    measured here first (Plan B, 2026-12-01): uses fell
  //    0.29 -> 0.09 per seat-game but the win gate read 50.1%
  //    and the row was left OFF. Ken then directed that the
  //    whiff be zero, not merely discounted — his standing
  //    ruling on the recursion is "it has no meaning, do not
  //    consider it" (2026-11-30). So the row now prices the
  //    empty declaration at -1000, below endTurn (-100): the
  //    base never selects it. (The earlier "it can be the plan
  //    on the deck clock" note is superseded by this decision.)
  //    Scope is the recursion only; borrowed attacks in general
  //    are untouched. variant.ryumuRecursion === false restores
  //    the unrowed base for A/B measurement.
  const energySwitchEarlyOn = variant.energySwitchEarly !== false;
  const pickSelectiveOn = variant.pickSelective === true;
  const pickBaselineOn = variant.pickBaseline === true;
  const pickThinGuardOn = variant.pickThinGuard === true;
  //  - gustEscape (inspection round 3, default OFF): the gust rows
  //    (グズマ / プライムキャッチャー) price only "drag out a target
  //    my field can KO" and "yield the Active to a ready Regidrago".
  //    They do not price the third job: escape. Scene (seed
  //    8400019, c2 mirror): a Regidrago VSTAR loaded with 5-6 units
  //    whose trash holds no Dragon but a VSTAR — its only attack
  //    option is the empty recursion — is Item-locked by かふん
  //    every turn, so no Item in hand is even legal; the one legal
  //    board-changing card, グズマ, scores 30 (its damage test
  //    reads 0) and loses to passing (the sheet's effective pass
  //    price is 45 via the switch default) for 24 straight turns.
  //    Census (400 games, 4-deck jar): 35 such seat-turns, all in
  //    c2, gust played in 0. The row: when I am under an in-force
  //    erasable lock, my Active is a Regidrago with >= 3 units,
  //    and every attack option is a recursion copy, the two gusts
  //    that also switch my own Active get +35 (75 total) as an
  //    escape — dragging the lock's source out breaks the chain,
  //    and my side of the switch puts a body that can act in front.
  //    ボスの指令 is excluded: it does not switch my Active, so it
  //    is not an escape for the muzzled Pokémon itself. The +35
  //    level is a GUESS anchored to the pass price (45) and the
  //    stall scene's competing rows (<= 45).
  const gustEscapeOn = variant.gustEscape === true;
  //  - guzmaEscape (inspection round 3 follow-up, default OFF):
  //    gustEscape's +35 was measured and rejected (Plan B,
  //    2026-12-01): it fired in only 1 of 28 scene turns. Two
  //    verified reasons: (1) ~30% of scenes held only プライム
  //    キャッチャー, which is an Item and cannot itself be played
  //    under the lock — only the Supporter グズマ can escape;
  //    (2) in Guzma-holding scenes, evolution (95-100) and
  //    playBasic (66-78) rows still outbid the +35 row (75).
  //    This row prices グズマ ALONE, and only in a tightened
  //    scene: the lock in force is the Item lock
  //    (noItemsFromHand — かふん / ディストーション), my Active
  //    is a Regidrago with >= 3 units, every attack option is a
  //    recursion copy, AND the opponent's Active is itself a
  //    lock-source Pokémon (スボミー or オンバーンGX — the only
  //    two attacks in the pool that set this lock), so dragging
  //    it out actually breaks the chain. Price is a flat 105:
  //    it beats the scene's competing rows (evolve 95-100,
  //    playBasic 66-78, pass 45). In this scene nothing else
  //    progresses — evolving a benched V cannot create an attack
  //    either (no borrowable Dragon; a VSTAR's attack is also
  //    りゅうむそう), and the evolution can happen after the
  //    escape. プライムキャッチャー gets no escape bonus here.
  const guzmaEscapeOn = variant.guzmaEscape === true;
  //  - endTurnTable (inspection round 3 follow-up, default OFF):
  //    the price of "end the turn doing nothing" (番を終える).
  //    BASE_KIND's table says -100, and the scoring loop seeds
  //    s = BASE_KIND[o.kind] — but the scoring switch has NO case
  //    for 'endTurn', so control falls into the switch's catch-all
  //    (default: s = 45) and the table value is overwritten: the
  //    effective pass price has been 45, not -100. Cross-check:
  //    of every option kind the engine emits, 'endTurn' is the
  //    ONLY one without a case, so the catch-all touches exactly
  //    this one kind. Round 3 measured the consequence directly:
  //    in the stall scene the escape グズマ (30) lost to passing
  //    (45) for 24 straight turns. The row restores the table
  //    price: case 'endTurn': s = BASE_KIND.endTurn (-100) when
  //    ON; s = 45 when OFF (byte-identical to today's catch-all).
  //    Impact scope is wide by construction: every main-phase row
  //    priced in (10, 45) — retreat 10, attachTool 25, useStadium
  //    30, useAbility 35, playTrainer base 40, and situational
  //    rows in the 30s — currently LOSES to passing and will now
  //    beat it. That is the table's original intent (pass as the
  //    last resort, as in guidedAgent), but it re-prices many
  //    rows at once, so it is measured as its own Plan B round.
  const endTurnTableOn = variant.endTurnTable === true;
  //  - stayWhenReady (Ken's point 2026-12-01; ADOPTED as the
  //    base's structure the same day, default ON): the
  //    45-point pass price turned out to be the base's deck-clock
  //    brake (endTurnTable's run: pass at -100 made every deck-
  //    consuming row fire every turn and deck-out losses rose
  //    2.5-3.9x on all four decks). But that brake is an accident
  //    of pricing, not a judgment. Ken: "if what you want to do
  //    is already achievable, staying is fine — isn't there no
  //    mechanism that judges the hand's situation?" This row
  //    rebuilds the brake AS a judgment. When the next aim is
  //    already standing — 「次の攻撃がもう立っている」:
  //      (1) a Regidrago on my field can pay りゅうむそう now
  //          (readyRegi non-empty);
  //      (2) the trash holds a Dragon attack worth borrowing
  //          (bestBorrow > 0) — the ready body is not swinging
  //          at an empty declaration;
  //      (3) my hand is not bare (>= 3 cards), so passing does
  //          not strand next turn with nothing to do;
  //    then every DIG — a play whose only job is to change the
  //    composition of hand / deck / trash — is capped at 40,
  //    just below the pass price (45): the base stays instead of
  //    burning the deck for a plan it already has. When any of
  //    the three is missing, nothing changes: the base digs as
  //    before. The dig set: refresh supporters (the
  //    BASE_REFRESH_SUPPORTERS seven), the deck-search items
  //    (BASE_SEARCH_ITEMS) and バトルコンプレッサー (the mill
  //    that stocks the trash — pointless once (2) holds), the
  //    レガシースター (mill 7 + recover), and the pure-draw
  //    abilities / confirmations (おつかいダッシュ,
  //    たむけのまい, デデチェンジ, ナイトアセット,
  //    イキリテイク). NOT digs: anything that advances the
  //    board itself (energy attach / みどりのまい /
  //    りょくかさいぼう, evolution, bodies, gusts, retreat,
  //    エネルギーつけかえ), and hands that do not touch the
  //    deck (バトルサーチャー, 釣りざお — they thicken or fetch
  //    from the trash). The cap level 40 is a GUESS anchored to
  //    the pass price it must sit under (45). The stall scene
  //    can never be "sufficient" — its trash holds no borrowable
  //    Dragon by construction, so (2) fails there and this row
  //    cannot touch the stall counter. variant.stayWhenReady
  //    === 'shadow' computes the predicate and reports through
  //    variant.stayProbe without applying the cap (census mode).
  //    Adoption note (2026-12-01): measured under Plan B the row
  //    was first REJECTED (win gate 49.4% vs the 52.5% bar),
  //    though the mechanism verified exactly as designed —
  //    deck-out losses fell (179 -> 174 total; A/B 75 vs 85),
  //    fire rates unharmed. Ken then corrected the standard:
  //    a judgment structure (「手札を見る」) is not a price
  //    patch; if the judgment is correct and no clear harm is
  //    shown, it is adopted as structure — 「変えないと意味
  //    ない」. The win-rate bar stays in force for price
  //    patches. variant.stayWhenReady === false restores the
  //    pre-adoption base for measurement.
  const stayShadow = variant.stayWhenReady === 'shadow';
  const stayWhenReadyOn = !stayShadow && variant.stayWhenReady !== false;
  //  - legacyHoldWide (ナツメ「レジドラゴ：基本」, 資料パス6,
  //    2026-12-03): レガシースターの切り時を「基本は温存」に
  //    広げる。今の行は、山札が深い (25以上) 場面では温存の
  //    形 (攻撃の手がある+手札5以上+サイド3以上+持ち主の
  //    残りHP100以上) でない限り 115 で即切りする。ところが
  //    数え上げ (tests/census-legacy-timing.mjs、2160席) では
  //    切った瞬間に攻撃の手があったのは 4.5% だけで、温存の
  //    割引はターンの初めの先切りに届いていなかった。
  //    ナツメの整理では、序盤に切るのは (1) 先に動けばその
  //    まま勝てそうな時、(2) 使わないとまともに動けない時
  //    だけ。例外を3つに置く: 勝ちに行く時 (自分のサイド
  //    2以下)、困った時 (手札4以下で攻撃の手が無い)、
  //    燃料が要る時 (借り先がトラッシュに無く、手札にも
  //    掘る・送る手が無い)。例外のどれでもなければ、攻撃の
  //    手の有無によらず温存の値段 (45) にする。欠けている
  //    場面では digWhenLacking が後段で 50 まで持ち上げる
  //    ので、「困った時」の切りはそちらでも残る。
  //    MEASURED (2026-12-03, tests/measure-alpha-vs-frozen
  //    .mjs, 1600 games vs the frozen yardstick f156073,
  //    3-deck jar, judged once): win rate 50.1% (801/1600,
  //    CI 47.9-52.8) — neutral, no clear harm. Count side:
  //    fires fell from 63.2% of seat-games (census) to
  //    57.6%; of the fires still made in the hold band,
  //    60/61 rode the digWhenLacking floor (the emergency
  //    path), 1 was a price tie. The judgment works as
  //    designed. ADOPTED as structure (the split yardstick:
  //    a timing judgment verified by counts, not a price
  //    patch). Default ON; variant.legacyHoldWide === false
  //    restores the pre-adoption row.
  const legacyHoldWideOn = variant.legacyHoldWide !== false;
  //  - kafunDerived (2026-12-03、資料パス7・ササキ動画 +
  //    Kenさんの訂正): むずむずかふんのロックの値段を、一律
  //    +18 から「知りうることだけから辿る値段」に替える。
  //    辿り方はベータの宣言 (src/relations.mjs の ITEM_LOCK)
  //    と同じ物 (itemLockMissing): 封じが覆う相手の番の
  //    早さ × 相手の場の出来具合 × 天井30。相手の手札は
  //    読まない。分岐検証 (tests/branch-kafun-band.mjs、
  //    34場面): かふんを打つ分岐では相手の次のターンの
  //    グッズが 0.74→0、展開量が 2.18→1.74、相手の攻撃手が
  //    立つターンが 3.33→3.07 と遅れた。勝敗は 8勝対12勝で
  //    信号なし (人間のミラーの強さが、そのまま自対戦の
  //    勝率に移るとは限らない — ループ18の読みと同じ)。
  //    MEASURED (2026-12-03, tests/measure-alpha-vs-frozen
  //    .mjs, 1600 games vs the frozen yardstick f156073):
  //    the final candidate (kafunDerived + bandKafun) won
  //    50.0% (800/1600, CI 47.8-52.7) — neutral, no clear
  //    harm. Counts: かふん stays at 100% of scene turns in
  //    every class; the banded line now exists (below).
  //    ADOPTED as structure (verified mechanism, no harm).
  //    Default ON; variant.kafunDerived === false で
  //    従来の一律 +18 に戻る。
  const kafunDerivedOn = variant.kafunDerived !== false;
  //  - bandKafun (2026-12-03、資料パス7): ちからのハチマキを
  //    バトル場のスボミーにつけると花粉が 30 になり、相手の
  //    バトル場 (残りHP 11〜30) を倒し切って、封じまで残る。
  //    分岐検証 (22場面): ハチマキ分岐では相手のスボミーが
  //    全場面で落ち、花粉の打ち返しは 0/22。素の花粉では
  //    打ち返しが 22/22 だった。数え上げでは、この形は
  //    現行アルファに一度も出ていない (ハチマキ装着 10/127
  //    場面、花粉との組み合わせ 0)。装着の行に、倒し切れる
  //    場面だけ値段を足す。値段は花粉自体の値段より上に
  //    置く (用意を先に取らないと、素の花粉でターンが
  //    閉じて形にならない — 68 では 0/169 場面だった)。
  //    MEASURED (数え直し、480戦): ハチマキ→花粉の線が
  //    6 件出るようになり、相手がスボミーの場面では
  //    4/4 で倒し切った。Default ON;
  //    variant.bandKafun === false で従来の行に戻る。
  const bandKafunOn = variant.bandKafun !== false;
  const stayProbe = typeof variant.stayProbe === 'function' ? variant.stayProbe : null;
  const STAY_CAP = 40; // just below the effective pass price (45)
  const THIN_GUARD = [0, 10, 25, 45]; // staged take discount by rTier (pickThinGuard)
  const ryumuRecursionOn = variant.ryumuRecursion !== false;
  //  - expertRev (the expert-behaviour revision, 2026-12-01,
  //    default OFF; expertPolicyAgent turns it ON): a bundle of
  //    four rows re-read from the player materials — NOT single
  //    patches. Together they give the base the shape of an
  //    experienced player's turn:
  //    R1 OPENING TIMELESS — in my first 3 turns, a borrowable
  //       タイムレスGX is the pivot of the opening (Poyonight
  //       「レジドラゴの回し方」 #6; よいち 「草の根メモ 第二葉」
  //       #2 — the one point both guides agree on). Probe on the
  //       current base (400 games): Timeless fired 43 times, only
  //       6 in the opening window; it is priced as a flat 150.
  //       +45 in the window, unless another attack KOs outright.
  //    R2 DISRUPTION HAS A ROLE — ナンジャモ / N / マリィ are
  //       rebuilt around their job (どらん: the behind side's
  //       counter plan; survey verdicts 4/8: do not shuffle away
  //       a hand that holds my next play — the キバナ comeback
  //       line; nokuo's match report: a desperate N that handed
  //       the opponent a working hand). Discounts for holding my
  //       next play and for refilling a dry opponent; value when
  //       behind against a fat hand, or when my own hand is dead.
  //    R3 BIND, DON'T TRADE — ドミネートエコー (140 + the
  //       opponent cannot play Special Energy or a Stadium from
  //       hand next turn) is the mirror's tempo bind (ひど's
  //       mirror axis; シゲル 対戦記録⑧: bind the follow-up
  //       Regidrago instead of trading). +30 when it does not KO,
  //       nothing else KOs either, and the opponent's only
  //       Regidrago line is still developing at <= 1 energy —
  //       the body the lock starves of its DDE.
  //    R4 BUILD ON BASICS — a hand attach that does not complete
  //       a Regidrago's cost prefers a basic Energy and keeps
  //       the DDE back (Poyonight #8; クロネコ 「最初に貼るのは
  //       基本エネ」; きなこ 「手張りは基本エネルギー優先」).
  //       Basics cannot be stripped by a Blower; the DDE is
  //       spent when it completes the cost (speed first).
  //    Deliberately NOT in the bundle (checked against the
  //    materials): Legacy Star's own-deck clock — already
  //    enforced by the BURN tiers (probe: 447 fires, 0 at deck
  //    <= 10; ヤマト R2's scene cannot occur); 気絶判定 / prize
  //    map — no KO-trigger bodies and no measurable surface in
  //    the jar (Q-76/Q-77 stay open); the trash-drop order —
  //    no removal pressure in the jar (Q-78).
  const expertOn = variant.expertRev === true;
  // ---- Video-principle candidates (2026-12-01, from the
  //    policy-map files/regidrago-video-principles-policy-map.md
  //    layer 3; all default OFF, measured one at a time) ----
  //  - secondLine (B, P1 「攻撃手は2面そろえる」): the sheet
  //    prices development when the bench is EMPTY (M29's
  //    generalisation) but has no row for the scene the players
  //    name as the opening goal: exactly ONE Regidrago can pay
  //    りゅうむそう, so the whole attack rests on one body —
  //    after a borrowed タイムレスGX, a グズマ drags the benched
  //    Dragon out and the attacker vanishes. In that scene the
  //    second line is insurance: playBasic レジドラゴV +15
  //    (66 -> 81), evolve レジドラゴVSTAR onto a body that is
  //    not the standing one +10 (100 -> 110), attach to a
  //    Regidrago that cannot pay yet +10. Levels are GUESSES
  //    anchored to the neighbouring rows (pass 45, evolve 100,
  //    attach-complete 115). The exception P1' (against a
  //    binding opponent, build only one) is F-class in the map
  //    — it needs an opponent-deck estimate the board cannot
  //    give — and is NOT implemented.
  //    MEASURED 2026-12-01 (Plan B, 1600 games): build choices
  //    in scene rose 228 -> 359 (the row moves choices as
  //    designed) but the win gate read 49.4% and games with a
  //    りゅうむそう fire fell 905 -> 830 seat-games — REJECTED,
  //    stays OFF. The insurance turns out to be bought with
  //    the standing attacker's own tempo.
  const secondLineOn = variant.secondLine === true;
  //  - rangerClear (B, P3 かふん下の過ごし方 (c)): ポケモン
  //    レンジャー's row is `s += 0` — the base does not price
  //    the lock it clears. When an erasable lock is IN FORCE
  //    on me right now (the engine's own in-force test: the
  //    lock covers the turn I am taking), Ranger is the
  //    release: +35 (40 -> 75), above the pass price (45) and
  //    the mid rows, below evolution (95-100) and attacks.
  //    Scope is the lock on ME only; clearing an opponent's
  //    protective shield is a real second job of the card but
  //    is not in the map's B案 and is not priced here. The
  //    level is a GUESS anchored to the pass price.
  //    MEASURED 2026-12-01 (Plan B, 1600 games): in-scene
  //    Ranger plays 0 -> 17 (the base never played it there),
  //    and the candidate's own in-force-lock decisions fell
  //    151 -> 52 — clearing the lock ends the chain. Win gate
  //    read 49.8% (CI 47.3-52.3, neutral), deck-out 62 vs 60
  //    — no clear harm, but as a price patch it does not pass
  //    the win gate: REJECTED, stays OFF.
  const rangerClearOn = variant.rangerClear === true;
  //  - benchSqueeze (B, P16 / Q-25): リセットホール's row is
  //    a flat 60 whenever any stadium is up — it cannot tell
  //    my stadium from the opponent's, nor a bench-expanding
  //    one from any other. When the stadium in play is the
  //    OPPONENT's bench-expander (スカイフィールド /
  //    ゼロの大空洞) and the opponent's bench is wider than
  //    the normal limit (6+), clearing it trims the bench
  //    back to 5: 85 instead of 60. The +25 over the generic
  //    clear is a GUESS.
  //    MEASURED 2026-12-01 (Plan B, 1600 games): the scene is
  //    rare (9-14 decisions per 1600 games) and the flat-60
  //    row already fires リセットホール in half of them
  //    (chosen 7 = 7 on both sides) — the +25 changed no
  //    measurable choice; win rate 50.0%. REJECTED, stays
  //    OFF: in this jar the squeeze has no surface separate
  //    from the generic stadium clear (Q-25 stays open for
  //    the own/opponent distinction in general).
  const benchSqueezeOn = variant.benchSqueeze === true;
  //  - holdHand (C, P15 「引いても盤面が変わらないなら、手札を
  //    抱えたままにする」; ADOPTED as the base's structure
  //    2026-12-01 under Ken's split standard for judgment
  //    structures, default ON): a judgment structure,
  //    deliberately SEPARATE from stayWhenReady's sufficiency
  //    — that predicate asks "is the next attack standing?",
  //    this one asks "does my hand already hold a play that
  //    changes the board?". When it does (an evolution for a
  //    body on my field, the second Regidrago body, an energy
  //    for a Regidrago still short of its cost, or a gust with
  //    a target my field can damage) and the hand has substance
  //    (>= 4 cards), the hand-REPLACING plays — the seven
  //    refresh supporters, the only plays whose cost is the
  //    current hand itself — are capped at 40, below the pass
  //    price: play the board play first instead of throwing
  //    the hand away to draw. Search items and other digs are
  //    NOT capped (they keep the hand). When the hand holds
  //    no board play, nothing changes: the base digs as
  //    before. variant.holdHand === 'shadow' computes the
  //    predicate and reports through variant.holdProbe without
  //    applying the cap (census mode), mirroring stayWhenReady.
  //    Measurement (Plan B form, 1600 games vs the pre-holdHand
  //    base): win rate 50.4% (807/1600, CI 48.0-52.9 — neutral),
  //    refresh plays in settled scenes 272 -> 12 (the cap works
  //    as designed), deck-out losses 56 vs 62, りゅうむそう
  //    fire games 899 vs 891 — no clear harm. Judged as a
  //    judgment structure (mechanism verified + no clear
  //    harm), not by the price-patch win gate.
  //    variant.holdHand === false restores the pre-adoption
  //    base for measurement.
  const holdShadow = variant.holdHand === 'shadow';
  const holdHandOn = !holdShadow && variant.holdHand !== false;
  const holdProbe = typeof variant.holdProbe === 'function' ? variant.holdProbe : null;
  const HOLD_CAP = 40; // just below the effective pass price (45), as STAY_CAP
  //  - digWhenLacking (B1 「欠けているときの掘り方」, the mirror
  //    image of stayWhenReady / holdHand; 2026-12-02): those two
  //    rows define when NOT to dig — when the next attack stands,
  //    when the hand holds a board play. This row defines when TO
  //    dig: when something is missing. The scene: no real attack
  //    is available (no attack option with effective damage >= 30
  //    — the same test textbookAltAttacker uses) AND one of the
  //    shortfalls holds — energyShort (a Regidrago on my field
  //    cannot yet pay りゅうむそう), borrowShort (the trash holds
  //    no Dragon attack to borrow — bestBorrow is 0), evoShort
  //    (a レジドラゴV is on my field with no VSTAR in hand or on
  //    the field), bodyShort (no Regidrago on my field at all),
  //    handThin (2 or fewer cards in hand). In that scene the
  //    digs that can reach the missing thing are floored at 50,
  //    just above the pass price (45) and below every
  //    board-advancing play (attach 60+, evolve 95, playBasic
  //    66-78): the dig beats doing nothing, never a real play.
  //    Which dig reaches which lack: the refresh supporters and
  //    レガシースター reach every lack (draw + mill/recover);
  //    バトルサーチャー / VSシーカー reach any lack when the
  //    trash holds a refresh supporter to fetch; the search
  //    items reach only evoShort / bodyShort (a ball cannot find
  //    an energy); バトルコンプレッサー reaches only borrowShort
  //    (it stocks fuel dragons in the trash). Pure-draw
  //    abilities / confirmations (たむけのまい, デデチェンジ…)
  //    are NOT in the set for now — they are a later extension.
  //    The floor is applied AFTER the stayWhenReady / holdHand
  //    caps, deliberately: a board play that is actually
  //    available now scores 66+ and still beats the floor, so
  //    the floor only overrides a cap when the "held play" cannot
  //    be played now — the deep read's seed-9201872 turn 9, where
  //    holdHand capped 博士の研究 at 40 for V's in hand while the
  //    bench was full. The floor does NOT fire at rTier 3 (the
  //    deck itself is what is missing then — a refresh draw from
  //    5 or fewer cards is a straight line to a deck-out loss;
  //    the seed-9201872 turn-21 branch showed a 7-draw restoring
  //    the attack and still losing on the clock). The row's value
  //    lives in healthy-deck stalls. variant.digWhenLacking
  //    === false restores the pre-adoption base for measurement.
  //    ADOPTED as the base's structure 2026-12-02 (default ON),
  //    under Ken's split standard for judgment structures:
  //    measured in Plan B form (1600 games vs the pre-row base),
  //    the mechanism verified exactly as designed — dead-pass
  //    turns 697 -> 321 (-54%), 3-turn stalls 62 -> 30,
  //    りゅうむそう fires 2690 -> 2828 — with a neutral win rate
  //    of 50.6% (809/1600, CI 48.1-53.0). The known cost, recorded
  //    honestly: deck-out losses rose 26 -> 63 — digging burns
  //    the deck, the same force endTurnTable warned about, now
  //    bounded to lacking scenes; total losses still fell
  //    (784 vs 809), so the net is not harmful, but the channel
  //    is the thing to watch. A narrower guard (rTier <= 1) is a
  //    later round's candidate, not a re-measurement here.
  //    variant.digProbe, when a function, receives
  //    ('scene', kinds) / ('floor', kind:def) reports.
  const digWhenLackingOn = variant.digWhenLacking !== false;
  const digProbe = typeof variant.digProbe === 'function' ? variant.digProbe : null;
  const DIG_FLOOR = 50; // just above the effective pass price (45)
  //  - digOrder (「掘る手の順序」, 2026-12-02, from the
  //    conversation with Ken): digWhenLacking says WHEN to dig;
  //    this row says IN WHAT ORDER. A supporter can be played
  //    only once per turn, so it is the 決め手 — keep it until
  //    the repeatable tools have shown what they bring. While
  //    a dig ITEM is playable (a ball / vessel / compressor /
  //    seeker — see DIG_ITEM_DEFS), a hand-replacing refresh
  //    supporter is discounted by 30: the item goes first, the
  //    supporter is chosen afterwards with the new hand in
  //    view. The discount is a reordering inside the dig
  //    family only — board plays (evolve 90+, playBasic 66-78,
  //    attach 60+) still outrank every dig, and once the items
  //    are spent the supporter returns to its full price in
  //    the same turn. Applied AFTER the digWhenLacking floor,
  //    so the order also holds inside lacking scenes (a floored
  //    supporter at 50 drops to 20 under a floored ball at 50).
  //    The discount applies at rTier 0 only (deck thicker than
  //    15, no restraint bump). The reason is NOT that ending a
  //    turn without digging is bad in itself — Ken's
  //    distinction (2026-12-02): when nothing is lacking,
  //    passing is correct and protects the deck. The reason
  //    is that a thin deck changes what digging costs: each
  //    dig eats the remaining turns, the restraint rows
  //    already price the digs down for that, and the order
  //    discount is applied AFTER digWhenLacking's floor, so
  //    stacked on top it drags even a floored supporter
  //    (50 -> 20) under the pass — in scenes where something
  //    IS lacking and the item in hand cannot reach it (a
  //    ball cannot find an energy). Measured split
  //    (tests/census-digorder-thinpass.mjs, 400 games each
  //    form, thin-deck order scenes): without the gate,
  //    passes with something lacking rose 4 -> 154 (energy
  //    shortfall 133 of them), while passes with nothing
  //    lacking were 120 — those are fine and are not what
  //    the gate is for. Where the deck is thin, the
  //    remaining cards matter more than the order;
  //    digWhenLacking's floor still lifts the digs
  //    themselves in lacking scenes at every tier.
  //    Exceptions, by construction:
  //    - グッズロック (the opponent's スボミー かふん etc.):
  //      the engine offers no item plays at all under a
  //      noItemsFromHand lock (trainerPlayable), so the
  //      discount's condition is simply false and the
  //      supporter is cut as before — the order reverses on
  //      its own.
  //    - キバナ (raihan) and アカマツ are NOT in the refresh
  //      set and are never discounted: when the move only a
  //      supporter can make is the one that is needed (キバナ's
  //      energy out of the trash onto a Regidrago that is
  //      short), that supporter IS the 決め手 and keeps its
  //      price — in a mixed hand it outranks the discounted
  //      refresh supporter, as it should.
  //    - The bodies a search chain leads to (デデンネGX,
  //      クロバットV) are NOT discounted for their bench slot
  //      or their 2 prizes. Ken's judgment (2026-12-02): the
  //      bench is rarely sniped, and if ボスの指令 pulls one
  //      up, that is the game — bring them out for the chain
  //      without hesitating.
  //    Cost weight inside the item family: ハイパーボール
  //      cuts 2 cards from the hand, the heaviest dig item.
  //      While any other dig item is also playable, the
  //      ハイパーボール is discounted by 12 so the lighter
  //      item looks first; alone, it keeps its price.
  //    variant.digOrder === false restores the pre-row base
  //    for measurement. variant.digOrderProbe, when a
  //    function, receives ('scene') / ('hold', def) reports.
  const digOrderOn = variant.digOrder !== false;
  // Measurement-only flag (2026-12-02, Ken's question on the
  // tier gate): digOrderAllTiers === true applies the discount
  // at every deck tier, dropping the rTier-0 gate. It is the
  // instrument of tests/census-digorder-thinpass.mjs, which
  // split the thin-deck passes by whether anything was
  // lacking and confirmed the gate stays (see the flag
  // comment above). Not a shipped behaviour on its own.
  const digOrderAllTiers = variant.digOrderAllTiers === true;
  const digOrderProbe = typeof variant.digOrderProbe === 'function' ? variant.digOrderProbe : null;
  const DIG_ORDER_DISCOUNT = 30;
  const DIG_ORDER_HEAVY_DISCOUNT = 12; // ハイパーボール behind a lighter dig item
  // ---- Textbook turn structure (2026-12-01, from the
  //    textbook memo files/turn-structure-textbook-memo.md;
  //    Ken: 「即ポリシーに反映を、即テスト」「今は躊躇する
  //    レベルにない」 — implement everything the textbooks
  //    verbalise and the jar can carry, then measure. The
  //    bundle was measured with all flags ON against the
  //    all-OFF base; six rows are now default ON (see the
  //    MEASURED note at the flag declarations), each also
  //    works alone. Sources: Poyonight 「レジドラゴの
  //    回し方」 (Extra, 2026-02) and へる 「レジドラゴ研究③」
  //    (オーガポン型, 2024-11; only the transferable frame —
  //    the つけかえ/みどりのまい mechanics do not exist here).
  //  - textbookWallStart (Poyonight + へる): the opening
  //    Active is a WALL, the Regidrago grows behind it.
  //    Poyonight's turn-1 target board pushes ソーナンス to
  //    the front; へる's first addition is ピィ "as a wall in
  //    the Active spot". The current BASE_START_TABLE puts
  //    regidrago-v (100) ABOVE every wall (budew 82,
  //    flutter-mane 78, wobbuffet 74, sudowoodo 55) — the
  //    exact inversion Ken flagged. When the hand also holds
  //    a Regidrago V, a wall basic gets +30 at setupActive
  //    (112 for budew) and starts; the V goes to the bench.
  //  - textbookOpening (Poyonight): turn-1 formation priority
  //    レジドラゴV 1体目 > ラティアスex > 壁 > レジドラゴV
  //    2体目, applied to the two places the base chooses the
  //    formation on turn 1: the deck->bench pick (VIPパス /
  //    嵐の山脈) and playBasic from hand. In the pick branch
  //    the second V drops to 52 (below Latias 58 and the
  //    wall's 54) once one Regidrago is out; Latias rises to
  //    58 when a Regidrago is out and no Latias is. In
  //    playBasic, Latias rises to 68 in the same scene (over
  //    the second V's 66 and the wall's 62). Turn-1 only;
  //    the 対竜ルギア exception is NOT implemented (no Lugia
  //    in the jar, and the exception needs the matchup read
  //    the mirror already gives for free).
  //  - textbookTimeless (Poyonight): 先攻2ターン目 — on the
  //    FIRST player's second own turn, a borrowable
  //    タイムレスGX is the pivot of the opening: +45 unless
  //    another attack KOs outright (printed-damage test, as
  //    expertRev R1). Narrower than R1 (which used myTurn
  //    <= 3 for either seat): the textbook names the first
  //    player's second turn specifically.
  //  - textbookEcho (Poyonight): the same turn-2 chapter for
  //    the mirror — ドミネートエコー processes the charged
  //    Dragon AND locks. Same scene and level as expertRev
  //    R3 (+30: no KO by it or anything else; the opponent's
  //    Regidrago lines are all unpayable with one at <= 1
  //    unit), as a standalone flag for the base.
  //  - textbookTriFrost （へる）: トライフロスト (110 to 3
  //    chosen Pokémon, then all own energy is trashed) is
  //    the close-out shape when the opponent's board is
  //    finishable: >= 2 opposing Pokémon at <= 110 remaining
  //    HP -> +25. （へる: 進化前を軒並み倒す / ミラーでは
  //    サイドを取り切るプラン; Poyonight: タイムレス+トライ
  //    フロストで壊し切る.) The level is a GUESS.
  //  - textbookBackline (Poyonight): 3ターン目以降の反復
  //    動作 — while my Active Regidrago stands ready, the
  //    turn's attach goes to a BENCHED Regidrago that cannot
  //    pay yet (+15), so キバナ/アカマツ can complete a
  //    fresh attacker every turn.
  //  - textbookAltAttacker （へる）: 1ターン攻撃をパスすると
  //    負け一直線 — when the Active has no real attack (no
  //    attack option worth >= 30 effective damage) but a
  //    benched non-Regidrago body can pay for a printed
  //    attack of >= 100 damage right now (the jar's shape:
  //    コライドンex's カイザータックル), retreating to it
  //    gets +50 and the switch-in pick for that body is 90.
  //    Damage left on the board can be collected by a later
  //    りゅうむそう.
  //  Deliberately NOT implemented (reasons recorded in the
  //  memo): キリンリキ対面でディアルガGXを落とさない (the
  //  read is an opponent-deck estimate; no Kirinriki in the
  //  jar); レガシースターの4類型 (types 1-2 are the base's
  //  existing hold exceptions, type 3 is a "do not" grading
  //  the hold already leans toward, type 4's tech targets
  //  are not in the jar); 次のターンのサポートを先に拾う
  //  (the vs-seeker row + supporterFetchValue already price
  //  it); 後攻の性格づけ (verbalised as character, not as a
  //  priceable priority).
  // MEASURED 2026-12-01 (Plan B form, tests/ab-base-textbook
  // .mjs, 1600 games vs the pre-textbook base, 3-deck jar):
  // every row moved its scene's choices exactly as the
  // textbooks say — wall starts 0/122 -> 122/122; turn-1
  // bench picks: Latias 3 -> 88, second V 176 -> 11;
  // Timeless in its scene 15/23 -> 17/17; Echo bind 114/203
  // -> 126/135; Tri-Frost in shape 6/130 -> 45/122; backline
  // attaches 0/388 -> 102/102. Win rate 50.1% (801/1600, CI
  // 47.6-52.5 — neutral), deck-out losses 20 vs 22, no clear
  // harm. Judged as a judgment structure (the textbooks'
  // turn shape), not as price patches: ADOPTED, default ON,
  // for the six rows above. textbookAltAttacker was the
  // exception at the time: its scene occurred 0 times in
  // that 1600-game set (the shape counted then was a fully
  // charged benched コライドンex), so it stayed OFF.
  // RE-MEASURED 2026-12-02 (retreat cycle): the row's actual
  // predicate — any bench body that can pay a >=100 attack
  // while the Active has no real attack — DOES occur: the
  // retreat census (tests/census-retreat.mjs, 1800 games)
  // found it in seed 11102950, where a charged ディアルガGX
  // waited eight turns behind a ラティアスex and the seat
  // lost by deck-out; branch replay flips that game to a
  // prize win at two branch points, and the probe with the
  // row ON reproduces the winning line. The A/B seed set
  // (tests/ab-base-altattacker.mjs, 1600 games) contained
  // the scene 0 times and played identically (win rate
  // 49.9%) — no harm, and the scene is too rare for the win
  // rate to see. ADOPTED as a judgment structure, default
  // ON; the retreat to that body also outscores retreats to
  // other bodies by +15 (the switch-in is the row's point).
  // variant.textbookX === false restores the pre-adoption
  // base for any single row.
  const textbookWallStartOn = variant.textbookWallStart !== false;
  const textbookOpeningOn = variant.textbookOpening !== false;
  const textbookTimelessOn = variant.textbookTimeless !== false;
  const textbookEchoOn = variant.textbookEcho !== false;
  const textbookTriFrostOn = variant.textbookTriFrost !== false;
  const textbookBacklineOn = variant.textbookBackline !== false;
  const textbookAltAttackerOn = variant.textbookAltAttacker !== false;
  // ---- prizeMap (Q-76 サイドの地図; 2026-12-01, Ken's
  //    candidate, "入れて測る"): the base's own prize tracker.
  //    Legitimacy (verified before implementation): observe()
  //    hands the policy hand contents, deck/prize COUNTS and
  //    trash contents — never deck or prize contents. The
  //    inference channel is the deck-search pick step: the
  //    offered options enumerate the filter's matches currently
  //    in the deck (engine fx:effect.searchDeck), and the
  //    deck list itself comes from the setup event's own-owner
  //    instances — the list the player themself built. The
  //    tracker is guidedAgent's createPrizeTracker (M36, proven
  //    since 2026-11-29), parameterised here by the seat's jar
  //    deck instead of deck.json; guidedAgent is untouched
  //    (it still calls createPrizeTracker() with no argument).
  //    Census rule (as in guidedAgent): at a deck-source
  //    selection, prized(d) = total(d) - known-zones(d) -
  //    in-deck(d), the filter resolved from the resolving
  //    card's printed definition and verified against the
  //    candidates shown; Heavy Ball peeks the prize Basics
  //    directly. The tracker never reads hidden zones.
  //    Plan switches built on the map (adopted as structure,
  //    default ON; variant.prizeMap === 'shadow' computes the
  //    map and reports through variant.prizeProbe without
  //    applying any switch, mirroring stayWhenReady):
  //  - heavyBall (guidedAgent's tracker row, ported): Heavy
  //    Ball is the only way to pull a Basic out of the Prizes.
  //    When the map has PROVEN a needed Basic sits there, the
  //    Ball stops being a lottery: +35 when a Regidrago V is
  //    prized and no V is on the field or in hand, else +20
  //    when a V / Latias ex / スボミー is prized and not in
  //    hand or in play. ADOPTED as judgment structure
  //    (2026-12-01): the map is verified exact (probe
  //    19,988/19,988, 100%), the switches fire in their
  //    scenes, win rate neutral 50.1% (802/1600 vs the
  //    pre-map base), no clear harm (deck-out 19 vs 18,
  //    りゅうむそう fires 2906 vs 2863). CAVEAT: in the
  //    1600-game A/B the alt bench/attach choice count did
  //    NOT move (8 vs 8) — benching コライドンex already
  //    beat passing at 48, so the +70 never flipped a
  //    decision there. The scene detection works (probe:
  //    119 alt scene-holdings; the rigged worst case
  //    switches to コライドンex), but that switch's value
  //    in real games is unproven.
  //  - maxLines (guidedAgent's tracker rows, ported): how many
  //    VSTAR lines can still ever be fielded (total VSTAR
  //    minus the ones proven prized). With every reachable
  //    VSTAR already on the field, fetching or benching
  //    another V is over-investment in a line that cannot be
  //    completed: the search value for V drops to 4 and the
  //    playBasic V row loses 25.
  //  - DDE pick cost (guidedAgent's tracker row, ported):
  //    a Double Dragon Energy proven prized is scarcer than
  //    the table assumes — the copies in hand are the deck's
  //    real fuel: -20 when 1 is prized, -35 when >= 2 are.
  //  - altPlan (NEW, Q-76's plan switch): when the Regi line
  //    is prized-blocked — a VSTAR is proven prized and none
  //    is in hand, on the field or in the trash, OR every
  //    Regidrago V is proven prized and none is visible —
  //    and a コライドンex is in hand or on the bench, the
  //    plan switches to the alternate attacker: benching
  //    コライドンex scores 70 and attaching to it scores
  //    +20. Worst case covered: all V prized and none on the
  //    field is the vFullyPrized branch.
  //  - kibana (NEW, Q-76's plan switch): キバナ is the KO
  //    recovery (energy from trash + draw). When it is proven
  //    prized and a Regidrago is still short of its cost,
  //    アカマツ (the other energy-fetch route) gains +10.
  //    variant.prizeMap === false restores the pre-map base.
  const prizeMapOn = variant.prizeMap !== false;
  const prizeShadow = variant.prizeMap === 'shadow';
  const prizeProbe = typeof variant.prizeProbe === 'function' ? variant.prizeProbe : null;
  let prizeTracker = null, prizeDeckTotals = null, prizeLastStats = null, prizeSetupFor = null;
  const prizeMapActive = prizeMapOn || prizeShadow;
  // Shadow is census mode (mirroring stayWhenReady): the map is built
  // and reported through the probe, but no switch row applies — the
  // rows are gated on prizeRowsOn, the scene/probe on prizeMapOn.
  // (Caught while testing: 'shadow' used to apply the rows too.)
  const prizeRowsOn = prizeMapOn && !prizeShadow;
  // attachCompleteStrict: the attachEnergy row's completion test
  // must be strict — this attach is what FIRST makes the
  // Regidrago payable. As written before this fix, the test was
  // `payableRyumu(pv, eDef)`, which is true whenever the target
  // can already pay, so the +55 "completes" bonus fired on
  // attaches to an already-payable Regidrago and the -20
  // overfill row below it never fired (the base overfilled its
  // standing attacker instead of attacking — probe
  // tests/probe-attach-overfill.mjs: 214/539 scenes). The
  // strict form was previously gated behind textbookBackline;
  // this flag owns it now, default ON.
  // variant.strictAttachComplete === false restores the quirk.
  const strictAttachCompleteOn = variant.strictAttachComplete !== false;
  // leafTake （りょくかさいぼうの空振りを止める）: the use row
  // priced Leafeon V's turn-ending ability at 78 whenever a
  // basic grass would complete some Regidrago — but the search
  // pick priced that grass at its generic value (50), just
  // under the finish price (52), so the pick declined it every
  // time. Census (tests/scan-leafeon.mjs, 900 jar games):
  // 497 uses, 0 takes — every use was an empty pass that ends
  // the turn, and in the seed-11103034 shape it crowded out
  // retreating to a ready VSTAR for eight straight turns. The
  // fix is one judgment in three places: (1) the pick of the
  // searched grass, when the search's destination is an attach
  // and the grass completes a Regidrago, is priced at 70 so
  // the take actually happens; (2) the attach-target pick
  // prefers the Regidrago the grass completes; (3) the use
  // row's 78 does not fire while a ready Regidrago waits on
  // the bench behind a non-Regidrago Active — retreating into
  // it and attacking is that turn's play.
  // MEASURED 2026-12-02 (tests/ab-base-leaf.mjs, 1600 games vs
  // the pre-fix base, 3-deck jar): the take went 0 -> 166 and
  // pick-declined empty uses 371 -> 0 on the candidate side;
  // win rate 51.1% (817/1600), deck-out losses 41 vs 43,
  // りゅうむそう fires +2.6%. Adopted as a judgment structure
  // (verified working, no clear harm) and default ON.
  // variant.leafTake === false restores the pre-fix base.
  const leafTakeOn = variant.leafTake !== false;
  // ddeExcessGuard: when a Double Dragon Energy attach is what
  // completes a Regidrago but overshoots (the body ends past
  // the 3 units りゅうむそう costs), and a basic Energy in
  // hand would complete the same Regidrago at exactly 3, the
  // DDE attach is discounted so the basic is spent and the
  // DDE — the deck's scarcest fuel — stays in hand. Census
  // (tests/scan-excess.mjs, 1800 jar games): 1,267
  // overshoot completes, 194 of them with a completing basic
  // also in hand. The rest (DDE the only way to complete now)
  // keep the full completion price.
  // MEASURED 2026-12-02 (tests/ab-base-ddeexcess.mjs, 1600
  // games vs the pre-guard base, 3-deck jar): overshoot
  // completes with a completing basic in hand fell 78 -> 10
  // on the candidate side; win rate 49.8% (797/1600) —
  // neutral, deck-out losses 43 vs 43, no harm. Adopted as
  // a judgment structure (spend the common Energy, keep the
  // scarce one — the same principle as the building-attach
  // preference for basics), default ON.
  // Implementation note (recorded as a mistake, not hidden):
  // the first version of this row was inserted as a separate
  // if/else chain, which silently gave already-payable
  // targets the +20/+10 progress rows on top of their -20
  // (attaches to a payable Regidrago went 0 -> 108 in the
  // post-adoption census). The post-adoption census caught
  // it; the discount now sits inside the completion branch,
  // and the A/B above was re-run on the corrected code with
  // the same result.
  // variant.ddeExcessGuard === false restores the old row.
  const ddeExcessGuardOn = variant.ddeExcessGuard !== false;
  // relEnergy （関係の宣言で辿るエネ加速、試作、既定 OFF): エネ加速の
  // 6 つの出し手 (アカマツ / てんのさけび / りょくかさいぼう /
  // キバナ / 力の砂時計 / みどりのまい) の使う判断と、つける先・
  // 砂時計の取る判断だけ、src/relations.mjs の宣言を辿って点にする。
  // 従来の行は残し、フラグ OFF で従来形が再現できる。点数は従来の
  // 行のものをそのまま移した (新しい値付けはない)。宣言の範囲外の
  // 判断 — アカマツのサイドの地図による +10、みどりのまいの山札の
  // 残りによる 20、りょくかさいぼうの下がって攻撃する手への配慮と
  // 攻撃があるときの 25 — は辿らない。アカマツの 2 枚取りとキバナの
  // トラッシュからの取り、みどりのまいの手札からの取りは、取る順番
  // や汎用の取りの値付けと絡むため従来の行のまま残した。
  // MEASURED 2026-12-02 (RESULTS.md, tests/census-relenergy.mjs +
  // tests/ab-base-relenergy.mjs): same-board agreement 99.3%
  // (4,967/5,003 scenes); the 36 disagreements are only the three
  // out-of-declaration pieces (deck guard 20, readyBehind 14,
  // hasAttack 1, prize switch 1); win rate 49.8% (797/1600) neutral.
  // Adoption candidate; stays default OFF for Ken's judgment.
  // variant.relEnergy === false (既定) で変更前の土台を再現できる。
  const relEnergyOn = variant.relEnergy === true;
  const TEXTBOOK_WALL_DEFS = new Set(['budew', 'flutter-mane', 'wobbuffet', 'sudowoodo']);
  let defMap = null, ownerMap = null, defMapFor = null;
  const agentFn = (state, options, seat) => {
    try {
      const setupEv = state.log.find(e => e.type === 'game.setup');
      if (setupEv && defMapFor !== setupEv) {
        defMap = new Map(setupEv.instances.map(i => [i.id, i.def]));
        ownerMap = new Map(setupEv.instances.map(i => [i.id, i.owner]));
        defMapFor = setupEv;
      }
      const defOf = (inst) => (defMap ? defMap.get(inst) : undefined);
      const ownerOf = (inst) => (ownerMap ? ownerMap.get(inst) : undefined);
      const obs = observe(state, seat);
      // ---- prizeMap (Q-76): the seat's own deck list, from the
      //    setup event's own-owner instances only (the opponent's
      //    list is never read). The tracker is created lazily on
      //    the first call, once the list is known, and updated on
      //    every call from the legitimate channels only (search
      //    censuses, Heavy Ball peeks, prize takes — see
      //    createPrizeTracker).
      if (prizeMapActive && setupEv && prizeSetupFor !== setupEv) {
        prizeSetupFor = setupEv;
        prizeDeckTotals = new Map();
        for (const inst of setupEv.instances) {
          if (inst.owner !== seat) continue;
          prizeDeckTotals.set(inst.def, (prizeDeckTotals.get(inst.def) || 0) + 1);
        }
        prizeTracker = createPrizeTracker(prizeDeckTotals);
        prizeLastStats = null;
      }
      if (prizeTracker) {
        prizeTracker.update(state, options, seat, obs, defOf, ownerOf);
        const st = prizeTracker.stats;
        if (prizeProbe && (!prizeLastStats || st.censuses !== prizeLastStats.censuses || st.peeks !== prizeLastStats.peeks)) {
          prizeLastStats = { ...st };
          prizeProbe('map', { exact: Object.fromEntries(prizeTracker.exact), stats: { ...st }, detail: prizeTracker.lastCensus });
        }
      }
      const pz = (def) => (prizeTracker ? prizeTracker.prized(def) : null);
      const selfPokes = [obs.self.active, ...obs.self.bench].filter(Boolean);
      const oppPokes = [obs.opponent.active, ...obs.opponent.bench].filter(Boolean);
      const byInst = new Map(selfPokes.map(p => [p.inst, p]));
      const oppByInst = new Map(oppPokes.map(p => [p.inst, p]));
      const handDefs = obs.self.hand.map(c => c.def);
      const isSupplyDragon = (def) => {
        const d = def && CARD_DEFS.get(def);
        return !!d && d.type === 'dragon' && !BASE_REGI_DEFS.has(def);
      };
      const units = (pv) => (pv ? pv.energies.reduce((a, e) => a + (e === 'double-dragon-energy' ? 2 : 1), 0) : 0);
      const RYUMU_COST = ['grass', 'grass', 'fire'];
      const payableRyumu = (pv, extraDef) => {
        const es = extraDef ? [...pv.energies, extraDef] : pv.energies;
        const us = unitsFromEnergyDefs(es.map(d => CARD_DEFS.get(d)), 'dragon');
        return matchCostUnits(us, RYUMU_COST);
      };
      const regiPokes = selfPokes.filter(p => BASE_REGI_DEFS.has(p.def));
      const readyRegi = regiPokes.filter(p => payableRyumu(p));
      const trashDefs = obs.self.trash.map(t => t.def);
      const borrowValue = (def) => {
        const d = CARD_DEFS.get(def);
        if (!d || !d.attacks) return 0;
        return Math.max(0, ...d.attacks.map(a => (a.damage || 0) + (BASE_COPY_FX[a.name] || 0)));
      };
      const bestBorrow = Math.max(0, ...trashDefs.filter(isSupplyDragon).map(borrowValue));
      // ---- prizeMap scenes (Q-76; see the flag comment) ----
      // visibleHas: a card is recoverable/usable when it is in
      // hand, on the field, or in the trash (Legacy Star can
      // pull it back from the trash). The Lost Zone is out.
      const visibleHas = (def) => handDefs.includes(def)
        || selfPokes.some(p => p.def === def) || trashDefs.includes(def);
      // maxLines (guidedAgent's tracker row): how many VSTAR
      // lines can still ever be fielded (total VSTAR in my
      // deck minus the ones proven prized).
      const vstarPrizedN = pz('regidrago-vstar');
      const maxLines = vstarPrizedN != null && prizeDeckTotals
        ? (prizeDeckTotals.get('regidrago-vstar') || 0) - vstarPrizedN : null;
      // altPlan: the Regi line is prized-blocked — a VSTAR is
      // proven prized and none is usable, OR every V is proven
      // prized and none is usable — and a コライドンex is in
      // hand or on the bench to switch the plan to.
      const prizeAltScene = prizeMapOn
        && (handDefs.includes('koraidon-ex') || selfPokes.some(p => p.def === 'koraidon-ex'))
        && (((pz('regidrago-vstar') ?? 0) >= 1 && !visibleHas('regidrago-vstar'))
          || ((pz('regidrago-v') ?? 0) >= (prizeDeckTotals ? (prizeDeckTotals.get('regidrago-v') || 0) : 0)
            && (prizeDeckTotals ? (prizeDeckTotals.get('regidrago-v') || 0) : 0) > 0
            && !visibleHas('regidrago-v')));
      if (prizeProbe && prizeAltScene) prizeProbe('switch', 'alt');
      // ---- deck restraint (M36's tiers, deck-agnostic) ----
      const deckLeft = obs.self.deckCount;
      let rTier = deckLeft <= 5 ? 3 : deckLeft <= 10 ? 2 : deckLeft <= 15 ? 1 : 0;
      if (rTier > 0) {
        if (obs.self.prizesCount < obs.opponent.prizesCount) rTier = Math.min(3, rTier + 1);
        else if (obs.self.prizesCount > obs.opponent.prizesCount) rTier = Math.max(0, rTier - 1);
      }
      if (obs.opponent.deckCount - deckLeft >= 10) rTier = Math.min(3, rTier + 1);
      const BURN = { draw: [0, -20, -50, -170], refresh: [0, -15, -40, -170], search: [0, -15, -25, -110], mill3: [0, -15, -30, -130], legacy: [0, -20, -60, -170] };
      const burn = (cat) => BURN[cat][rTier];
      const myTurn = state.log.reduce((n, e) => n + (e.type === 'turn.start' && e.seat === seat ? 1 : 0), 0);
      const oppActive = obs.opponent.active;
      const oppRemain = oppActive ? oppActive.hp - oppActive.damage : Infinity;

      // ---- effective damage of an attack option ----
      const effDamage = (o) => {
        if (o.copyFrom) {
          const srcDef = CARD_DEFS.get(defOf(o.copyFrom));
          const atk = srcDef && srcDef.attacks ? srcDef.attacks[o.attackIndex] : null;
          const name = atk ? atk.name : '';
          if (name === 'クロックアップ') return obs.self.hand.length <= 5 ? 30 : 8; // draw 2; M35's discount when it cannot bite
          if (name === 'ワイドブラスト') return 8 * obs.opponent.bench.length; // 50 to every bench body, 0 to the Active
          return (o.damage || 0) + (BASE_COPY_FX[name] || 0);
        }
        const name = o.attackName || '';
        const myU = units(obs.self.active), oppU = units(oppActive);
        if (name === 'エナジードライブ') return 20 * (myU + oppU);
        if (name === 'まんようしぐれ') return 30 + 30 * (myU + oppU);
        if (name === 'サイコダメージ') return 10 + (oppActive ? oppActive.damage : 0);
        if (name === 'ほうふくてっつい') return 20 + (obs.self.active ? obs.self.active.damage : 0);
        return o.damage || 0;
      };
      const bestAttackDmg = Math.max(0, ...options.filter(o => o.kind === 'attack').map(effDamage));
      const canKO = oppActive && bestAttackDmg >= oppRemain;
      // Best damage a switch-in could bring (for gust pricing):
      // a ready Regidrago borrows at bestBorrow; other bodies use
      // their printed best if their cost is already paid.
      const bestFieldDmg = Math.max(bestAttackDmg,
        readyRegi.length ? bestBorrow : 0);

      // ---- gustEscape scene (see the flag comment) ----
      const gustEscapeScene = (() => {
        if (!gustEscapeOn) return false;
        const P = state.players[seat];
        if (!P.locks.some(l => l.erasable && P.turnsTaken === l.targetTurnsAtSet + 1)) return false;
        const act = obs.self.active;
        if (!act || !BASE_REGI_DEFS.has(act.def) || units(act) < 3) return false;
        const atkOpts = options.filter(o => o.kind === 'attack');
        if (!atkOpts.length) return false;
        return atkOpts.every(o => {
          if (o.copyFrom === undefined) return false;
          const sd = CARD_DEFS.get(defOf(o.copyFrom));
          const copied = sd && sd.attacks ? sd.attacks[o.attackIndex] : null;
          return !!copied && copied.mechanism === 'fx:mechanism.copyAttackFromTrash';
        });
      })();

      // ---- guzmaEscape scene (see the flag comment) ----
      // Tightened vs gustEscape: the lock must be the Item lock,
      // and the opponent's Active must be a lock-source Pokémon
      // (スボミー / オンバーンGX), so dragging it out breaks the
      // chain. The Guzma row scores this flat 105.
      const LOCK_SOURCE_DEFS = new Set(['budew', 'noivern-gx']);
      const guzmaEscapeScene = (() => {
        if (!guzmaEscapeOn) return false;
        const P = state.players[seat];
        if (!P.locks.some(l => l.erasable && l.kind === 'noItemsFromHand' && P.turnsTaken === l.targetTurnsAtSet + 1)) return false;
        const act = obs.self.active;
        if (!act || !BASE_REGI_DEFS.has(act.def) || units(act) < 3) return false;
        const oppAct = obs.opponent.active;
        if (!oppAct || !LOCK_SOURCE_DEFS.has(oppAct.def)) return false;
        const atkOpts = options.filter(o => o.kind === 'attack');
        if (!atkOpts.length) return false;
        return atkOpts.every(o => {
          if (o.copyFrom === undefined) return false;
          const sd = CARD_DEFS.get(defOf(o.copyFrom));
          const copied = sd && sd.attacks ? sd.attacks[o.attackIndex] : null;
          return !!copied && copied.mechanism === 'fx:mechanism.copyAttackFromTrash';
        });
      })();

      // ---- stayWhenReady （手札の充足）: is the next aim
      // already standing? (see the flag comment) ----
      const staySufficient = (stayWhenReadyOn || stayShadow)
        && readyRegi.length > 0 && bestBorrow > 0 && obs.self.hand.length >= 3;
      if (stayProbe && staySufficient && options.some(o => o.kind === 'endTurn')) stayProbe('sufficient');
      const isStayDig = (o) => {
        if (o.kind === 'playTrainer') {
          const def = defOf(o.card);
          return BASE_REFRESH_SUPPORTERS.has(def) || BASE_SEARCH_ITEMS.has(def) || def === 'battle-compressor';
        }
        if (o.kind === 'useAbility') return o.ability === 'レガシースター' || o.ability === 'おつかいダッシュ' || o.ability === 'たむけのまい';
        if (o.kind === 'confirmYes') {
          const an = state.pending && state.pending.seat === seat && state.pending.kind === 'confirmAbility' ? (state.pending.abilityName || '') : '';
          return an === 'デデチェンジ' || an === 'ナイトアセット' || an === 'イキリテイク';
        }
        return false;
      };

      // ---- video-principle scenes (see the flag comments) ----
      // secondLine: exactly one Regidrago can pay りゅうむそう
      // — the attack rests on a single body.
      const insureSecond = secondLineOn && readyRegi.length === 1;
      // rangerClear: an erasable lock is in force on me now
      // (the engine's in-force test, engine.mjs lockActive).
      const myPlayer = state.players[seat];
      const rangerScene = rangerClearOn && myPlayer.locks.some(l => l.erasable && myPlayer.turnsTaken === l.targetTurnsAtSet + 1);
      // benchSqueeze: the opponent's bench-expanding stadium
      // is up and their bench is wider than the normal limit.
      const squeezeScene = (() => {
        if (!benchSqueezeOn || !state.stadium) return false;
        const sd = CARD_DEFS.get(defOf(state.stadium));
        if (!sd || !sd.passive) return false;
        if (sd.passive.fx !== 'fx:mechanism.benchLimitAll' && sd.passive.fx !== 'fx:mechanism.benchLimitIfTera') return false;
        if (state.cards[state.stadium].owner === seat) return false;
        return obs.opponent.bench.length > 5;
      })();
      // holdHand: my hand already holds a board-changing play
      // (see the flag comment). A judgment about the HAND, not
      // about the attack's readiness — stayWhenReady's three
      // conditions are untouched.
      const holdHandSettled = (holdHandOn || holdShadow)
        && obs.self.hand.length >= 4
        && ((handDefs.includes('regidrago-vstar') && selfPokes.some(p => p.def === 'regidrago-v'))
          || (regiPokes.length < 2 && handDefs.includes('regidrago-v'))
          || (regiPokes.some(p => !payableRyumu(p)) && handDefs.some(d => BASE_BASIC_ENERGY.has(d) || d === 'double-dragon-energy'))
          || ((handDefs.includes('guzma') || handDefs.includes('boss-orders')) && obs.opponent.bench.length > 0 && bestFieldDmg > 0));
      if (holdProbe && holdHandSettled && options.some(o => o.kind === 'endTurn')) holdProbe('settled');

      // ---- digWhenLacking （欠けているときの掘り方）: is there
      // no real attack AND a shortfall a dig could reach? (see
      // the flag comment). The mirror image of stayWhenReady /
      // holdHand: those cap digs when the plan stands or the hand
      // holds the play; this floors digs when the plan is missing
      // a piece. rTier 3 (deck effectively 5 or fewer) is out —
      // then the deck itself is the missing thing.
      const lackingKinds = (() => {
        if (!digWhenLackingOn) return null;
        if (options.some(o => o.kind === 'attack' && effDamage(o) >= 30)) return null;
        if (rTier >= 3) return null;
        const kinds = [];
        if (regiPokes.some(p => !payableRyumu(p))) kinds.push('energy');
        if (bestBorrow === 0) kinds.push('borrow');
        if (selfPokes.some(p => p.def === 'regidrago-v')
          && !handDefs.includes('regidrago-vstar') && !selfPokes.some(p => p.def === 'regidrago-vstar')) kinds.push('evo');
        if (regiPokes.length === 0) kinds.push('body');
        if (obs.self.hand.length <= 2) kinds.push('thin');
        return kinds.length ? kinds : null;
      })();
      const lacking = lackingKinds !== null;
      if (digProbe && lacking && options.some(o => o.kind === 'endTurn')) digProbe('scene', lackingKinds.join('+'));
      const isLackingDig = (o) => {
        if (!lacking) return false;
        if (o.kind === 'useAbility') return o.ability === 'レガシースター';
        if (o.kind !== 'playTrainer') return false;
        const def = defOf(o.card);
        if (BASE_REFRESH_SUPPORTERS.has(def)) return true;
        if (def === 'battle-searcher' || def === 'vs-seeker') return trashDefs.some(d => BASE_REFRESH_SUPPORTERS.has(d));
        if (BASE_SEARCH_ITEMS.has(def)) return lackingKinds.includes('evo') || lackingKinds.includes('body');
        if (def === 'battle-compressor') return lackingKinds.includes('borrow');
        return false;
      };

      // ---- digOrder （掘る手の順序）: is a dig item playable
      // alongside a refresh supporter at this decision? (see
      // the flag comment). Under a グッズロック the engine
      // offers no item plays at all, so hasDigItem is false
      // there by construction and the supporter keeps its
      // price — the order reverses on its own.
      const isDigItemOption = (o) => o.kind === 'playTrainer' && DIG_ITEM_DEFS.has(defOf(o.card));
      const isDigSupporterOption = (o) => o.kind === 'playTrainer' && BASE_REFRESH_SUPPORTERS.has(defOf(o.card));
      const hasDigItem = options.some(isDigItemOption);
      if (digOrderProbe && hasDigItem && options.some(isDigSupporterOption) && options.some(o => o.kind === 'endTurn')) digOrderProbe('scene');

      // ---- textbook scenes (see the flag comment) ----
      // Who took the first turn of the game (for 先攻2ターン目).
      const firstTurnEv = state.log.find(e => e.type === 'turn.start');
      const wentFirst = !!firstTurnEv && firstTurnEv.seat === seat;
      const timelessScene = textbookTimelessOn && wentFirst && myTurn === 2;
      // textbookAltAttacker: no real attack in front, but a
      // benched alternate attacker is ready to swing now.
      const altAttackerBody = (() => {
        if (!textbookAltAttackerOn) return null;
        if (options.some(o => o.kind === 'attack' && effDamage(o) >= 30)) return null;
        for (const pv of obs.self.bench) {
          if (BASE_REGI_DEFS.has(pv.def)) continue;
          const d = CARD_DEFS.get(pv.def);
          if (!d || !d.attacks) continue;
          const us = unitsFromEnergyDefs(pv.energies.map(e => CARD_DEFS.get(e)), d.type);
          if (d.attacks.some(a => (a.damage || 0) >= 100 && Array.isArray(a.cost) && matchCostUnits(us, a.cost))) return pv;
        }
        return null;
      })();
      const isHoldRefresh = (o) => o.kind === 'playTrainer' && BASE_REFRESH_SUPPORTERS.has(defOf(o.card));

      // ---- selection context ----
      const pd = state.pending && state.pending.seat === seat ? state.pending : null;
      let finishScore = 50;
      if (pd && pd.kind === 'selectCards') {
        if (pd.zone === 'deck' && pd.dest === 'trash') {
          finishScore = 65; // compressor: stop when the fuel is in
          if (pickSelectiveOn) {
            // Fuel-aware finish: a compressor is played to stock
            // ~2 fuel dragons (its play row fires while trash fuel
            // is < 2). While fuel remains unpicked, drop the finish
            // to 48 so fuel picks (51-68) win and junk (<=30) still
            // loses; once 2 fuel are in, raise it to 70 so nothing
            // beats it and the 3rd drop is skipped.
            const fuelPicked = (pd.chosen || []).filter((inst) => isSupplyDragon(defOf(inst))).length;
            const fuelLeft = (pd.candidates || []).some((inst) => isSupplyDragon(defOf(inst)));
            finishScore = fuelPicked >= 2 ? 70 : fuelLeft ? 48 : 65;
          }
        }
        else if (pd.zone === 'trash' && pd.dest === 'hand') finishScore = 58; // Legacy Star / recovery
        else if (pd.dest === 'bench') finishScore = 40;
        else finishScore = 52;
      }

      const pickValueHand = (def) => { // paying a cost from hand: supply fuel first, pieces last
        if (isSupplyDragon(def)) return 35;
        let v = ({
          'regidrago-vstar': 30, 'regidrago-v': 18, 'latias-ex': 18,
          'guzma': -20, 'boss-orders': -18, 'akamatsu': -20, 'raihan': -20,
          'professor-sycamore': -10, 'professor-research': -10, 'carmine': -10, 'iono': -10,
          'marnie': -10, 'n': -10, 'lillie-determination': -10,
          'double-dragon-energy': -10, 'basic-grass-energy': -10, 'basic-fire-energy': -10,
          'ogerpon-ex-teal': -5, 'alolan-muk': -15, 'alolan-grimer': 5, 'vs-seeker': -6,
        })[def] ?? 0;
        // prizeMap (Q-76; guidedAgent's tracker row, ported): a
        // Double Dragon Energy proven prized is scarcer than the
        // table assumes — the copies in hand are the deck's real
        // fuel, so trashing one costs more.
        if (prizeRowsOn && def === 'double-dragon-energy') {
          const pd = pz('double-dragon-energy');
          if (pd != null && pd >= 2) v = -35;
          else if (pd === 1) v = -20;
        }
        // A VSTAR copy an unevolved V on my field still needs is a
        // piece, not fuel (M30's row, generalised).
        if (def === 'regidrago-vstar') {
          const vOnField = selfPokes.filter(p => p.def === 'regidrago-v').length;
          const vstarInHand = handDefs.filter(d => d === 'regidrago-vstar').length;
          if (vOnField > 0 && vOnField >= vstarInHand) v = -30;
        }
        return v;
      };
      const supporterFetchValue = (def) => { // VS Seeker / Wonder Touch / Legacy recovery of a Supporter
        const handN = obs.self.hand.length;
        if (def === 'professor-sycamore' || def === 'professor-research') return handN <= 4 ? 46 : 26;
        if (def === 'carmine') return handN <= 4 ? 40 : 22;
        if (def === 'guzma') return obs.opponent.bench.length ? 36 : 12;
        if (def === 'boss-orders') return obs.opponent.bench.length ? 34 : 10;
        if (def === 'raihan') return (obs.self.active && units(obs.self.active) <= 1) ? 36 : 14;
        if (def === 'iono' || def === 'marnie' || def === 'n' || def === 'lillie-determination') return 20;
        if (def === 'akamatsu') return 12;
        if (def === 'zaobo') return (oppPokes.some(p => p.tool || p.energies.length) || obs.stadium) ? 26 : 8;
        if (def === 'pokemon-ranger') return 6;
        return 10;
      };
      const needsValue = (def, fromTrash) => { // search / recovery: what the board lacks
        const vInPlay = selfPokes.some(p => p.def === 'regidrago-v');
        const vstarInPlay = selfPokes.some(p => p.def === 'regidrago-vstar');
        const regiShort = regiPokes.some(p => !payableRyumu(p));
        if (def === 'regidrago-vstar') {
          if (fromTrash) return vInPlay && !vstarInPlay ? 44 : 16;
          return vInPlay && !vstarInPlay && !handDefs.includes('regidrago-vstar') ? 72 : 34;
        }
        if (def === 'regidrago-v') {
          if (regiPokes.length === 0) return 70;
          // prizeMap (Q-76; guidedAgent's tracker row, ported):
          // with every reachable VSTAR already on the field,
          // another V has no evolution future — don't fetch it.
          if (prizeRowsOn && maxLines != null && regiPokes.length >= maxLines && regiPokes.length > 0) return 4;
          return regiPokes.length < 2 ? 55 : 30;
        }
        if (def === 'double-dragon-energy') return regiShort ? 58 : 34;
        if (BASE_BASIC_ENERGY.has(def)) return regiShort ? 50 : 26;
        if (def === 'alolan-muk') return selfPokes.some(p => p.def === 'alolan-grimer') ? 55 : 15;
        if (def === 'ogerpon-ex-teal') return selfPokes.some(p => p.def === 'ogerpon-ex-teal') ? 25 : 50;
        if (BASE_REFRESH_SUPPORTERS.has(def) || def === 'guzma' || def === 'boss-orders' || def === 'raihan' || def === 'akamatsu' || def === 'zaobo' || def === 'pokemon-ranger') {
          // 対6の値段の分かれは意図して残す (2026-12-04
          // 計測済み): 共通表 supporterFetchValue への統一を
          // 凍結物差し1600戦で測ると 48.6% で勝率ゲートを
          // 通らなかった。測って分かったのは、2つの値段は
          // 別の量を測っていたということ — 山札経由の一律
          // (手札4枚以下52／ほか30) は「取ってその場で使う」
          // ことまで含んだ値段で、トラッシュ経由の共通表は
          // カード自体の盤面の値段。統一は不採用、記録は
          // RESULTS.md の経由サーチの節。
          return fromTrash ? supporterFetchValue(def) : (obs.self.hand.length <= 4 ? 52 : 30);
        }
        if (BASE_SEARCH_ITEMS.has(def) || def === 'vs-seeker') return regiPokes.length === 0 ? 48 : 24;
        if (isSupplyDragon(def)) return fromTrash ? 10 : 36; // out of the trash it stops being fuel
        const d = CARD_DEFS.get(def);
        if (!d) return 20;
        if (d.kind === 'pokemon') return 32;
        if (d.kind === 'supporter') return 30;
        if (d.kind === 'tool') return 24;
        if (d.kind === 'item' || d.kind === 'stadium') return 26;
        return 22; // energy
      };

      // ---- relEnergy: 宣言を辿るための場面の読み取り ----
      const relCtx = relEnergyOn ? {
        defOf,
        pokeOf: (inst) => byInst.get(inst),
        payable: payableRyumu,
        units,
        isRegi: (def) => BASE_REGI_DEFS.has(def),
        leafTakeOn,
        regiPokes,
        active: obs.self.active,
        trashHasBasic: trashDefs.some(d => BASE_BASIC_ENERGY.has(d)),
      } : null;

      let best = null, bestScore = -Infinity;
      for (const o of options) {
        let s = BASE_KIND[o.kind] ?? 45;
        // relEnergy: エネ加速の判断だけ、宣言を辿って点にする。
        // 辿れない選択肢 (null) は従来の行が点にする。
        const relTraced = relEnergyOn ? traceEnergyScore(o, pd, relCtx) : null;
        if (relTraced !== null) s = relTraced;
        else switch (o.kind) {
          case 'setupActive': {
            s = BASE_START_TABLE[defOf(o.card)] ?? 40;
            // textbookWallStart: a wall starts in front when
            // a Regidrago V is in hand to grow behind it.
            // Every wall is lifted above the V (100): the
            // table's own wall values run 55-82, so a flat
            // bonus would leave sudowoodo behind.
            if (textbookWallStartOn && TEXTBOOK_WALL_DEFS.has(defOf(o.card)) && handDefs.includes('regidrago-v')) s = Math.max(s + 30, 105);
            break;
          }
          case 'setupBench': s = (BASE_START_TABLE[defOf(o.card)] ?? 40) - 15; break;
          case 'setupBenchDone': s = 45; break;
          case 'promote': {
            const pv = byInst.get(o.poke);
            if (!pv) { s = 30; break; }
            if (BASE_REGI_DEFS.has(pv.def) && payableRyumu(pv)) s = 100;
            else if (BASE_REGI_DEFS.has(pv.def)) s = 70;
            else s = (BASE_START_TABLE[pv.def] ?? 35);
            break;
          }
          case 'playBasic': {
            const def = defOf(o.card);
            if (BASE_REGI_DEFS.has(def)) {
              s = regiPokes.length === 0 ? 78 : 66;
              // secondLine (P1): the second body is insurance
              // for the one standing attacker.
              if (insureSecond && def === 'regidrago-v') s += 15;
              // prizeMap maxLines (Q-76; guidedAgent's tracker
              // row, ported): with every reachable VSTAR already
              // on the field, an extra V body can never evolve —
              // benching it is over-investment in a line that
              // cannot be completed.
              if (prizeRowsOn && def === 'regidrago-v' && maxLines != null && regiPokes.length >= maxLines && regiPokes.length > 0) s -= 25;
            }
            else if (def === 'ogerpon-ex-teal') s = selfPokes.some(p => p.def === def) ? 58 : 76;
            else if (def === 'alolan-grimer') s = 70;
            else if (isSupplyDragon(def)) s = 8; // 場に出ない: trash fuel, not a body
            else if (def === 'budew' || def === 'flutter-mane' || def === 'wobbuffet') s = 62;
            else if (def === 'squawkabilly-ex' || def === 'leafeon-v' || def === 'mega-kangaskhan-ex') s = 60;
            else if (def === 'dedenne-gx' || def === 'crobat-v' || def === 'tapu-lele-gx') s = 55;
            else if (def === 'latias-ex') {
              s = 50;
              // textbookOpening (Poyonight): on turn 1, once a
              // Regidrago is out, Latias is next — above the
              // second V (66) and the wall bodies (62).
              if (textbookOpeningOn && myTurn === 1 && regiPokes.length >= 1 && !selfPokes.some(p => p.def === 'latias-ex')) s = 68;
            }
            else if (def === 'marshadow') s = 50;
            // prizeMap altPlan (Q-76): the Regi line is
            // prized-blocked, so the alternate attacker becomes
            // the plan — benching コライドンex is the play.
            else if (def === 'koraidon-ex') s = (prizeAltScene && prizeRowsOn) ? 70 : 48;
            else s = 48;
            break;
          }
          case 'evolve': {
            const def = defOf(o.card);
            if (def === 'regidrago-vstar') {
              s = 100;
              // secondLine (P1): evolving a body that is not
              // the standing attacker builds the second line.
              if (insureSecond) {
                const tgt = byInst.get(o.poke);
                if (tgt && !readyRegi.some(r => r.inst === tgt.inst)) s += 10;
              }
            }
            else if (def === 'alolan-muk') s = 95;
            else s = 90;
            break;
          }
          case 'attachEnergy': {
            const pv = byInst.get(o.poke);
            const eDef = defOf(o.card);
            if (!pv) { s = 40; break; }
            s = 60;
            if (BASE_REGI_DEFS.has(pv.def)) {
              // Strict completion (see the flag comment above):
              // +55 only when this attach is what first makes the
              // Regidrago payable; an already-payable target takes
              // the -20 overfill row instead.
              const completesRyumu = strictAttachCompleteOn
                ? !payableRyumu(pv) && payableRyumu(pv, eDef)
                : payableRyumu(pv, eDef);
              if (completesRyumu) {
                s += 55; // completes りゅうむそう
                // ddeExcessGuard: completing with a DDE that
                // overshoots the 3-unit cost, while a basic in
                // hand completes the same body exactly — spend
                // the basic, keep the DDE (see flag comment).
                if (ddeExcessGuardOn && eDef === 'double-dragon-energy'
                  && units(pv) + 2 > 3
                  && options.some(x => x.kind === 'attachEnergy' && x.poke === o.poke
                    && defOf(x.card) !== 'double-dragon-energy' && payableRyumu(pv, defOf(x.card)))) s -= 25;
              }
              else if (payableRyumu(pv)) s -= 20; // already payable: do not overfill the attacker
              else if (pv.def === 'regidrago-vstar') s += 20; // progress on the VSTAR itself
              else s += 10;
              // secondLine (P1): charging the developing second
              // line while the attack rests on one body.
              if (insureSecond && !payableRyumu(pv)) s += 10;
              // textbookBackline (Poyonight): while the Active
              // Regidrago stands ready, the turn's attach builds
              // the benched next Regidrago — the recurring
              // motion of turn 3 onward.
              if (textbookBacklineOn && !payableRyumu(pv) && obs.self.active
                && pv.inst !== obs.self.active.inst
                && BASE_REGI_DEFS.has(obs.self.active.def) && payableRyumu(obs.self.active)) s += 15;
            } else if (pv.inst === (obs.self.active && obs.self.active.inst)) {
              // charging the Active's own attack (Kangaskhan / Flutter Mane / Ogerpon)
              const d = CARD_DEFS.get(pv.def);
              const best = d && d.attacks ? Math.max(0, ...d.attacks.map(a => a.cost ? a.cost.length : 0)) : 0;
              if (best && units(pv) + 1 >= best) s += 25;
            }
            // prizeMap altPlan (Q-76): while the Regi line is
            // prized-blocked, charging the alternate attacker is
            // the plan's progress.
            if (prizeAltScene && prizeRowsOn && pv.def === 'koraidon-ex') s += 20;
            // expertRev R4 (see the flag comment): a building
            // attach to a Regidrago — one that does not complete
            // its cost — goes on a basic Energy first; the DDE
            // stays back for the attach that completes.
            if (expertOn && BASE_REGI_DEFS.has(pv.def) && !payableRyumu(pv) && !payableRyumu(pv, eDef)) {
              if (BASE_BASIC_ENERGY.has(eDef)) s += 12;
              else if (eDef === 'double-dragon-energy') s -= 12;
            }
            // wall fuel: one energy lets a stuck Active retreat into a ready Regidrago
            if (obs.self.active && pv.inst === obs.self.active.inst && !BASE_REGI_DEFS.has(pv.def)
              && units(pv) === 0 && readyRegi.some(r => r.inst !== pv.inst)) s += 30;
            break;
          }
          case 'attack': {
            const dmg = effDamage(o);
            s = 90 + dmg / 10;
            if (oppActive && dmg >= oppRemain) {
              s += 35; // take the KO that is there
              const pd2 = CARD_DEFS.get(oppActive.def);
              if ((pd2 ? pd2.prizes || 1 : 1) >= obs.self.prizesCount) s += 200; // lethal: the game is won
            }
            if (o.attackName === 'てんのさけび') {
              const pv = obs.self.active;
              s = pv && units(pv) < 3 ? 92 : 55; // the charge play for a plain V, not a finisher
            }
            if (o.attackName === 'むずむずかふん') {
              // kafunDerived: the lock's price is traced from
              // knowable facts only (ITEM_LOCK), not a flat +18.
              s += kafunDerivedOn
                ? Math.round(itemLockMissing({ locks: obs.opponent.locks, turn: obs.turn, oppBeings: readOpponentBeings(obs).beings }))
                : 18; // the Item lock rides on top of 10 damage
            }
            // expertRev R1/R3 (see the flag comment): the opening
            // Timeless pivot, and the Dominate Echo bind. The KO
            // guard uses PRINTED damage for copies (effDamage
            // carries effect value and would fake KOs).
            if (expertOn && o.copyFrom !== undefined && oppActive) {
              const xSrc = CARD_DEFS.get(defOf(o.copyFrom));
              const xAtk = xSrc && xSrc.attacks ? xSrc.attacks[o.attackIndex] : null;
              const xName = xAtk ? xAtk.name : '';
              const otherKO = options.some(x => x.kind === 'attack' && x !== o
                && (x.copyFrom !== undefined ? (x.damage || 0) : effDamage(x)) >= oppRemain);
              if (xName === 'タイムレスGX' && myTurn <= 3 && !otherKO) s += 45;
              if (xName === 'ドミネートエコー' && (o.damage || 0) < oppRemain && !otherKO) {
                const oppRegi = oppPokes.filter(p => BASE_REGI_DEFS.has(p.def));
                if (!oppRegi.some(p => payableRyumu(p)) && oppRegi.some(p => units(p) <= 1)) s += 30;
              }
            }
            // textbook attack rows (see the flag comment):
            // Poyonight's turn-2 Timeless pivot and mirror
            // Echo bind, and へる's Tri-Frost close-out shape.
            // The KO guard uses PRINTED damage for copies, as
            // in expertRev R1/R3.
            if (o.copyFrom !== undefined && oppActive && (textbookTimelessOn || textbookEchoOn || textbookTriFrostOn)) {
              const tSrc = CARD_DEFS.get(defOf(o.copyFrom));
              const tAtk = tSrc && tSrc.attacks ? tSrc.attacks[o.attackIndex] : null;
              const tName = tAtk ? tAtk.name : '';
              const otherKO2 = options.some(x => x.kind === 'attack' && x !== o
                && (x.copyFrom !== undefined ? (x.damage || 0) : effDamage(x)) >= oppRemain);
              if (textbookTimelessOn && timelessScene && tName === 'タイムレスGX' && !otherKO2) s += 45;
              if (textbookEchoOn && tName === 'ドミネートエコー' && (o.damage || 0) < oppRemain && !otherKO2) {
                const oppRegiT = oppPokes.filter(p => BASE_REGI_DEFS.has(p.def));
                if (!oppRegiT.some(p => payableRyumu(p)) && oppRegiT.some(p => units(p) <= 1)) s += 30;
              }
              if (textbookTriFrostOn && tName === 'トライフロスト'
                && oppPokes.filter(p => (p.hp - p.damage) <= 110).length >= 2) s += 25;
            }
            // ryumuRecursion (Q-79; Ken 2026-12-01: zero, not a
            // discount): the copied attack is itself りゅうむそう
            // — an empty declaration, priced below endTurn so the
            // base never selects it (see the flag comment).
            if (ryumuRecursionOn && o.copyFrom !== undefined) {
              const srcDef = CARD_DEFS.get(defOf(o.copyFrom));
              const copied = srcDef && srcDef.attacks ? srcDef.attacks[o.attackIndex] : null;
              if (copied && copied.mechanism === 'fx:mechanism.copyAttackFromTrash') s = -1000;
            }
            // Development first (M29/M31, generalised): a non-KO
            // attack yields to an unplayed Regidrago development.
            if (!(oppActive && dmg >= oppRemain)) {
              if (options.some(x => x.kind === 'evolve' && defOf(x.card) === 'regidrago-vstar')) s -= 8;
              if (obs.self.bench.length === 0 && options.some(x => x.kind === 'playBasic')) s -= 10;
            }
            break;
          }
          case 'useAbility': {
            const name = o.ability || '';
            if (name === 'レガシースター') {
              const holder = byInst.get(o.poke);
              const holdScene = options.some(x => x.kind === 'attack') && obs.self.hand.length >= 5
                && obs.self.prizesCount >= 3 && holder && (holder.hp - holder.damage) >= 100;
              if (legacyHoldWideOn) {
                // legacyHoldWide (see the flag comment): hold by
                // default; fire early only in the three
                // exception shapes (win-now / stuck / fuel).
                const winNow = obs.self.prizesCount <= 2;
                const stuck = obs.self.hand.length <= 4 && !options.some(x => x.kind === 'attack');
                const digInHand = handDefs.some(d => BASE_REFRESH_SUPPORTERS.has(d)
                  || BASE_SEARCH_ITEMS.has(d) || d === 'battle-compressor');
                const fuelNeeded = bestBorrow <= 0 && !digInHand;
                if (winNow || stuck || fuelNeeded) s = deckLeft >= 25 ? 115 : 60 + burn('legacy');
                else s = 45; // 温存 (攻撃の手の有無によらない)
              }
              else if (deckLeft >= 25 && !holdScene) s = 115; // stock the trash while the deck is deep
              else if (holdScene) s = 45; // 困った時か勝ちに行く時まで温存
              else s = 60 + burn('legacy');
            } else if (name === 'みどりのまい') {
              s = deckLeft <= 2 ? 20 : 85; // C-5's engine: attach from hand + draw, near-always
            } else if (name === 'おつかいダッシュ') {
              s = 40 + (obs.self.hand.length <= 4 ? 25 : obs.self.hand.length >= 7 ? -20 : 0) + burn('draw');
            } else if (name === 'りょくかさいぼう') {
              // Ends my turn: it is the turn's action. Worth it when
              // it completes a Regidrago's cost and no attack is on.
              // leafTake: not while a ready Regidrago waits on the
              // bench behind a non-Regidrago Active — retreating
              // into it and attacking is the turn's play, and the
              // ability must not crowd that out (see flag comment).
              const completes = regiPokes.some(p => !payableRyumu(p) && payableRyumu(p, 'basic-grass-energy'));
              const readyBehind = leafTakeOn && obs.self.active && !BASE_REGI_DEFS.has(obs.self.active.def)
                && readyRegi.some(r => r.inst !== obs.self.active.inst);
              s = completes && !readyBehind && !options.some(x => x.kind === 'attack') ? 78 : 25;
            } else if (name === 'リセットホール') {
              // benchSqueeze (P16 / Q-25): the opponent's wide
              // bench is the target, not just any stadium.
              s = squeezeScene ? 85 : obs.stadium ? 60 : 35;
            } else if (name === 'モイストスター') {
              const total = selfPokes.reduce((a, p) => a + p.damage, 0);
              s = total >= 60 ? 40 + Math.min(50, total / 10) : 10;
            } else if (name === 'たむけのまい') {
              s = 45 + burn('draw');
            } else s = 40;
            break;
          }
          case 'playTrainer': {
            const def = defOf(o.card);
            const handN = obs.self.hand.length;
            s = 40;
            // expertRev R2 scene values (see the flag comment):
            // does my hand hold my next play, and how dry is the
            // opponent's hand (a public count)?
            const oppHandN = typeof obs.opponent.hand === 'number' ? obs.opponent.hand : 0;
            const nextPlayHeld = (handDefs.includes('raihan') && regiPokes.some(p => !payableRyumu(p)))
              || (handDefs.includes('regidrago-vstar') && selfPokes.some(p => p.def === 'regidrago-v'))
              || (handDefs.includes('guzma') && oppPokes.length > 1);
            if (BASE_DRAW_SUPPORTERS.has(def)) s += handN <= 5 ? 30 : handN >= 8 ? -35 : 0, s += burn('refresh');
            else if (def === 'iono' || def === 'n') {
              if (expertOn) {
                // expertRev R2: disruption with a role (see the
                // flag comment). A dead own hand still redraws.
                if (handN <= 3) s += 25;
                if (nextPlayHeld) s -= 25; // do not shuffle away my next play
                if (oppHandN <= 2) s -= 20; // refilling a dry opponent helps them
                else if (oppHandN >= 6) s += 12; // a fat hand is what disruption bites
                if (obs.self.prizesCount > obs.opponent.prizesCount && oppHandN >= 5) s += 15; // the behind side's counter plan
                s += burn('search');
              } else { s += handN <= 4 ? 25 : 0; if (obs.self.prizesCount < obs.opponent.prizesCount) s -= 10; s += burn('search'); }
            }
            else if (def === 'marnie') {
              if (expertOn) {
                s += handN <= 4 ? 25 : 5;
                if (nextPlayHeld) s -= 20; // マリィ returns my hand too
                if (oppHandN <= 2) s -= 10; // they draw 4 regardless: a dry hand only grows
                s += burn('search');
              } else { s += handN <= 4 ? 25 : 5; s += burn('search'); }
            }
            else if (def === 'lillie-determination') s += handN <= 4 ? 28 : 0, s += burn('refresh');
            else if (def === 'akamatsu') {
              s += regiPokes.some(p => !payableRyumu(p)) ? 25 : 5;
              // prizeMap kibana (Q-76): キバナ is the KO recovery
              // (energy from trash + draw). When it is proven
              // prized and a Regidrago is still short of its cost,
              // アカマツ — the other energy-fetch route — gains.
              if (prizeRowsOn && (pz('raihan') ?? 0) >= 1 && regiPokes.some(p => !payableRyumu(p))) {
                s += 10;
                if (prizeProbe) prizeProbe('switch', 'kibana');
              }
            }
            else if (def === 'raihan') s += (trashDefs.some(d => BASE_BASIC_ENERGY.has(d)) && regiPokes.some(p => !payableRyumu(p))) ? 25 : 0;
            else if (def === 'guzma') {
              if (guzmaEscapeScene) s = 105; // the escape beats every other row in the scene
              else s += gustEscapeScene ? 35 : (obs.opponent.bench.length && bestFieldDmg > 0) || (obs.self.active && !BASE_REGI_DEFS.has(obs.self.active.def) && readyRegi.length) ? 20 : -10;
            }
            else if (def === 'boss-orders') s += obs.opponent.bench.length && bestFieldDmg > 0 ? 20 : -15;
            else if (def === 'pokemon-ranger') s += rangerScene ? 35 : 0; // rangerClear (P3): priced only while a lock it clears is in force on me
            else if (def === 'zaobo') s += (oppPokes.some(p => p.tool || p.energies.some(e => e === 'double-dragon-energy')) || obs.stadium) ? 18 : -20;
            else if (def === 'battle-vip-pass') s += 30;
            else if (def === 'battle-compressor') { const fuel = trashDefs.filter(isSupplyDragon).length; s += fuel < 2 ? 25 : fuel >= 3 ? -10 : 10; s += burn('mill3'); }
            else if (def === 'vs-seeker') s += (!handDefs.some(d => BASE_REFRESH_SUPPORTERS.has(d)) && trashDefs.some(d => BASE_REFRESH_SUPPORTERS.has(d) || d === 'guzma' || d === 'raihan')) ? 22 : -5;
            else if (BASE_SEARCH_ITEMS.has(def)) {
              s += regiPokes.length === 0 ? 20 : 5; s += burn('search');
              // digOrder: ハイパーボール cuts 2 cards from the
              // hand, the heaviest dig item — while another dig
              // item is also playable, it waits behind the
              // lighter one (see the flag comment).
              if (digOrderOn && def === 'ultra-ball' && options.some(x => x !== o && isDigItemOption(x))) s -= DIG_ORDER_HEAVY_DISCOUNT;
            }
            else if (def === 'hisuian-heavy-ball') {
              s += 15;
              // prizeMap heavyBall (Q-76; guidedAgent's tracker
              // row, ported): Heavy Ball is the only way to pull
              // a Basic out of the Prizes. When the map has
              // PROVEN a needed Basic sits there, the Ball stops
              // being a lottery.
              if (prizeRowsOn) {
                const handHas = (d) => handDefs.includes(d);
                const inPlay = (d) => selfPokes.some(p => p.def === d);
                if ((pz('regidrago-v') ?? 0) >= 1 && regiPokes.length === 0 && !handHas('regidrago-v')) {
                  s += 35;
                  if (prizeProbe) prizeProbe('switch', 'heavy');
                } else if (['regidrago-v', 'latias-ex', 'budew'].some(d => (pz(d) ?? 0) >= 1 && !handHas(d) && !inPlay(d))) {
                  s += 20;
                  if (prizeProbe) prizeProbe('switch', 'heavy');
                }
              }
            }
            else if (def === 'megaton-blower') {
              const hasTarget = oppPokes.some(p => p.tool || p.energies.includes('double-dragon-energy')) || obs.stadium != null;
              s += hasTarget ? 20 : -60; // no target = a whiff of the ACE SPEC
            }
            else if (def === 'counter-catcher') s += (obs.self.prizesCount > obs.opponent.prizesCount && obs.opponent.bench.length) ? 18 : -5;
            else if (def === 'prime-catcher') s += gustEscapeScene ? 35 : (obs.opponent.bench.length && bestFieldDmg > 0) || (obs.self.active && !BASE_REGI_DEFS.has(obs.self.active.def) && readyRegi.length) ? 22 : -8;
            else if (def === 'pokemon-switch') s += (obs.self.active && !BASE_REGI_DEFS.has(obs.self.active.def) && readyRegi.length) ? 18 : -10;
            else if (def === 'energy-switch') {
              // General rule, not a C-5 exception: a basic energy
              // pooled on a non-attacker (the wall / the accelerator)
              // belongs on a Regidrago still short of りゅうむそう.
              // The old row demanded a Regidrago already built to
              // >= 2 units, so it never fired in the early game —
              // exactly where the Ogerpon accelerator feeds a 0–1
              // unit Regidrago. The pick side (moveEnergySource /
              // moveEnergyDest) already prices this way; only the
              // play trigger was gated on build.
              const donor = selfPokes.some(p => !BASE_REGI_DEFS.has(p.def) && p.energies.some(e => BASE_BASIC_ENERGY.has(e)));
              const shortRegi = energySwitchEarlyOn
                ? regiPokes.some(p => !payableRyumu(p))
                : regiPokes.some(p => !payableRyumu(p) && units(p) >= 2);
              s += donor && shortRegi ? 20 : -5;
            }
            else if (def === 'gungun-shake') {
              const shakeable = (selfPokes.some(p => p.def === 'regidrago-v') && !handDefs.includes('regidrago-vstar'))
                || (selfPokes.some(p => p.def === 'alolan-grimer'));
              s += shakeable && !options.some(x => x.kind === 'attack') ? 30 : -10; // evolve from the deck, turn ends
            }
            else if (def === 'super-rod' || def === 'ordinary-rod') s += (deckLeft <= 18 || trashDefs.some(d => BASE_REGI_DEFS.has(d))) ? 15 : 0;
            else if (def === 'earthen-vessel') s += (regiPokes.some(p => !payableRyumu(p)) && !handDefs.some(d => BASE_BASIC_ENERGY.has(d))) ? 18 : 2;
            else if (def === 'sky-field') s += obs.self.bench.length >= 4 ? 15 : 4;
            else if (def === 'area-zero-underdepths') s += selfPokes.some(p => { const d = CARD_DEFS.get(p.def); return d && d.tera; }) ? 15 : 2;
            else if (def === 'parallel-city') s += 12;
            else if (def === 'path-to-the-peak') s += 8 - (!selfPokes.some(p => p.def === 'regidrago-vstar') ? 0 : 10); // it locks my own GX abilities too
            else if (def === 'stormy-mountains') s += regiPokes.length === 0 ? 12 : 2;
            else if (def === 'viridian-forest') s += 8;
            break;
          }
          case 'useStadium': {
            const sd = obs.stadium ? obs.stadium.def : null;
            if (sd === 'stormy-mountains') s = regiPokes.length === 0 ? 55 : 30;
            else if (sd === 'viridian-forest') s = regiPokes.some(p => !payableRyumu(p)) ? 50 : 25;
            else s = 30;
            break;
          }
          case 'attachTool': {
            const def = defOf(o.card);
            const pv = byInst.get(o.poke);
            if (def === 'muscle-band' || def === 'choice-band') s = pv && (BASE_REGI_DEFS.has(pv.def) || pv.inst === (obs.self.active && obs.self.active.inst)) ? 45 : 15;
            // bandKafun: the band on my Active スボミー turns
            // むずむずかふん into 30 — enough to take the
            // opposing Active (remain 11-30) this turn, with
            // the Item lock still riding. Only in that exact
            // shape (the band is not spent where the plain
            // 10 already takes it, nor where 30 cannot reach).
            // The price sits above the plain かふん attack's
            // own price in this scene (90 + 1 + derived lock
            // price, at most ~121): the preparation has to be
            // taken BEFORE the attack, or the turn closes on
            // the unbanded 10 and the shape never happens
            // (measured: at 68 the attack always won the turn
            // and the band stayed in hand, 0/169 scenes).
            if (bandKafunOn && def === 'muscle-band' && pv && pv.def === 'budew'
              && obs.self.active && pv.inst === obs.self.active.inst
              && oppActive && (oppActive.hp - oppActive.damage) > 10 && (oppActive.hp - oppActive.damage) <= 30
              && options.some(x => x.kind === 'attack' && x.attackName === 'むずむずかふん')) s = 125;
            else if (def === 'float-stone') s = pv && (CARD_DEFS.get(pv.def)?.retreat || 0) >= 2 ? 40 : 20;
            else if (def === 'power-hourglass') s = pv && obs.self.active && pv.inst === obs.self.active.inst ? 42 : 10; // works only in the Active spot
            else s = 25;
            break;
          }
          case 'retreat': {
            s = 10;
            const act = obs.self.active;
            // The wall steps aside for a ready bench Regidrago.
            if (act && !BASE_REGI_DEFS.has(act.def) && readyRegi.some(r => r.inst !== act.inst)) s += 55;
            else if (act && BASE_REGI_DEFS.has(act.def) && !payableRyumu(act) && readyRegi.some(r => r.inst !== act.inst)) s += 40;
            // textbookAltAttacker （へる）: no real attack in
            // front, but a benched alternate attacker is ready
            // — retreat to leave damage on the board rather
            // than pass the attack entirely. The retreat TO
            // that body outscores retreats to other bodies:
            // the row's point is the switch-in's attack, and an
            // untargeted tie used to send the Active to a
            // support body first (seed 11102950, turn 28).
            if (altAttackerBody) s += 50;
            if (altAttackerBody && o.poke === altAttackerBody.inst) s += 15;
            break;
          }
          case 'payPick': s = o.label.includes('ダブルドラゴン') ? 20 : o.label.includes('基本') ? 60 : 40; break;
          case 'confirmYes': {
            s = 55;
            if (pd && pd.kind === 'confirmAbility') {
              const an = pd.abilityName || '';
              if (an === 'デデチェンジ') s = (obs.self.hand.length <= 5 || myTurn <= 2) ? 60 + burn('draw') : 25;
              else if (an === 'ナイトアセット') s = obs.self.hand.length <= 5 ? 60 + burn('draw') : 20;
              else if (an === 'ワンダータッチ') s = handDefs.some(d => BASE_REFRESH_SUPPORTERS.has(d)) ? 40 : 62;
              else if (an === 'イキリテイク') s = 62 + burn('refresh');
            }
            break;
          }
          case 'confirmNo': s = 30; break;
          case 'bonusDraw': s = deckLeft <= 2 ? 10 : 50; break;
          case 'bonusDone': s = 40; break;
          case 'heavyTake': s = o.label.includes('レジドラゴV') ? 90 : 75; break; // taking from the Prizes is free
          case 'heavyPass': s = 30; break;
          case 'stadiumSideBlue': s = 30; break;
          case 'stadiumSideRed': s = 55; break; // red toward me = the bench-limit face toward the opponent
          case 'distributeAdd': {
            const pv = oppByInst.get(o.poke);
            if (!pv) { s = 40; break; }
            const remain = pv.hp - pv.damage;
            const amt = pd && pd.amount ? pd.amount : 10;
            s = remain <= amt ? 100 : 55 - remain / 10; // finish KOs first, else pile onto one target
            break;
          }
          case 'trashBench': {
            const pv = byInst.get(o.poke);
            if (!pv) { s = 30; break; }
            if (isSupplyDragon(pv.def)) s = 90;
            else if (BASE_REGI_DEFS.has(pv.def) || pv.def === 'ogerpon-ex-teal' || pv.def === 'alolan-muk' || pv.def === 'alolan-grimer') s = 5;
            else s = 55;
            break;
          }
          case 'akamatsuToHand': s = 45; break;
          case 'selectFinish': s = finishScore; break;
          case 'selectPick': {
            if (o.poke) {
              const mine = byInst.get(o.poke), opp = oppByInst.get(o.poke);
              const purpose = pd ? pd.purpose : '';
              if (purpose === 'switchOpp' && opp) {
                const remain = opp.hp - opp.damage;
                const pr = CARD_DEFS.get(opp.def)?.prizes || 1;
                s = bestFieldDmg >= remain ? 100 - remain / 10 + pr * 3 : 40 - remain / 10 + pr * 2;
              } else if (purpose === 'switchSelf' && mine) {
                if (BASE_REGI_DEFS.has(mine.def) && payableRyumu(mine)) s = 100;
                else if (BASE_REGI_DEFS.has(mine.def)) s = 60 + units(mine) * 4;
                // textbookAltAttacker: the ready alternate
                // attacker is the switch-in that leaves damage.
                else if (altAttackerBody && mine.inst === altAttackerBody.inst) s = 90;
                else s = 30 + units(mine) * 2;
              } else if (purpose === 'attachTarget' && mine) {
                if (BASE_REGI_DEFS.has(mine.def)) {
                  const cards = pd.attachCards || (pd.attachCard ? [pd.attachCard] : []);
                  const after = cards.reduce((pv2, c) => pv2, mine);
                  void after;
                  // leafTake: when the card being attached is a
                  // basic grass that completes THIS Regidrago, it
                  // is the target — not the fuller Regidrago the
                  // generic formula would pick (see flag comment).
                  if (leafTakeOn && cards.length === 1 && defOf(cards[0]) === 'basic-grass-energy'
                    && !payableRyumu(mine) && payableRyumu(mine, 'basic-grass-energy')) s = 90;
                  else s = 65 + units(mine) * 4;
                } else if (obs.self.active && mine.inst === obs.self.active.inst) s = 55;
                else s = 35;
              } else if (purpose === 'damageBench' || purpose === 'damageChosen') {
                const remain = opp ? opp.hp - opp.damage : 999;
                const amt = pd && pd.amount ? pd.amount : 30;
                s = remain <= amt ? 100 : 55 - remain / 10;
              } else if (purpose === 'moveEnergySource' && mine) {
                s = BASE_REGI_DEFS.has(mine.def) ? 12 : 40 + mine.energies.filter(e => BASE_BASIC_ENERGY.has(e)).length * 6;
              } else if (purpose === 'moveEnergyDest' && mine) {
                if (BASE_REGI_DEFS.has(mine.def) && !payableRyumu(mine) && payableRyumu(mine, 'basic-grass-energy') !== payableRyumu(mine)) s = 80;
                else if (BASE_REGI_DEFS.has(mine.def)) s = 60;
                else s = 30;
              } else if (purpose === 'shakeTarget' && mine) {
                s = mine.def === 'regidrago-v' ? 90 : mine.def === 'alolan-grimer' ? 80 : 40;
              } else if (purpose === 'heal' && mine) {
                s = 40 + mine.damage / 10;
              } else { // unknown poke pick: the Regidrago line first
                const pv = mine || opp;
                s = pv && BASE_REGI_DEFS.has(pv.def) ? 70 : 50;
              }
            } else if (o.card) {
              const def = defOf(o.card);
              const purpose = pd ? pd.purpose : '';
              if (purpose === 'moveEnergyCard') s = 50;
              else if (purpose === 'akamatsuSearch') {
                // one of each type: the type the main Regidrago lacks
                s = def === 'basic-grass-energy' ? 60 : def === 'basic-fire-energy' ? 55 : 40;
              } else if (purpose === 'shakeEvolve') s = 60;
              else if (purpose === 'hourglassAttach') s = def === 'basic-grass-energy' ? 60 : 55;
              else if (purpose === 'attachFromHandSelf') s = 50;
              else if (pd && pd.zone === 'hand') s = 40 + pickValueHand(def) * 10; // a cost from hand
              else if (pd && pd.zone === 'deck' && pd.dest === 'trash') {
                s = isSupplyDragon(def) ? 40 + borrowValue(def) / 10
                  : BASE_REGI_DEFS.has(def) ? (def === 'regidrago-v' ? -20 : -10)
                  : def === 'double-dragon-energy' ? -15
                  : (BASE_REFRESH_SUPPORTERS.has(def) || def === 'guzma' || def === 'raihan') && handDefs.includes('vs-seeker') ? 30
                  : BASE_BASIC_ENERGY.has(def) ? 5 : 8;
              }
              else if (pd && pd.zone === 'deck' && pd.dest === 'bench') {
                s = def === 'regidrago-v' ? 70 : def === 'ogerpon-ex-teal' ? 62 : def === 'alolan-grimer' ? 58
                  : def === 'leafeon-v' ? 56 : def === 'mega-kangaskhan-ex' ? 54 : def === 'budew' ? 54
                  : def === 'wobbuffet' || def === 'flutter-mane' ? 52 : def === 'squawkabilly-ex' ? 52
                  : def === 'latias-ex' ? 48 : def === 'marshadow' ? 46
                  : isSupplyDragon(def) ? 5 : 40;
                // textbookOpening (Poyonight): turn-1 formation
                // order V 1体目 > ラティアスex > 壁 > V 2体目.
                // Once one Regidrago is out, the second V drops
                // below Latias (58) and the wall (54); Latias
                // rises above both while none is on the field.
                if (textbookOpeningOn && myTurn === 1 && regiPokes.length >= 1) {
                  if (def === 'regidrago-v') s = 52;
                  else if (def === 'latias-ex' && !selfPokes.some(p => p.def === 'latias-ex')) s = 58;
                }
              }
              else if (pd && pd.zone === 'deck') {
                s = needsValue(def, false);
                // leafTake: a searched basic grass whose
                // destination is an attach and which completes a
                // Regidrago is the search's whole point — price
                // the take above the finish price (52) so it is
                // not declined (see the flag comment).
                if (leafTakeOn && pd.dest === 'attach' && def === 'basic-grass-energy'
                  && regiPokes.some(p => !payableRyumu(p) && payableRyumu(p, 'basic-grass-energy'))) s = 70;
                // 欠陥A selective: the +50 baseline only when the
                // table says the card is worth taking (gate rises
                // with the deck-restraint tier); else the raw value
                // stands and finish still wins. Mutually exclusive
                // with pickBaseline (no double +50).
                if (pickSelectiveOn) { if (s >= 30 + 10 * rTier) s += 50; }
                else if (pickBaselineOn) s += 50; // 欠陥A: 相対値のままでは finish(52) に負けてサーチを辞退する
                // 欠陥A thin guard: as the deck thins, the take
                // price falls in stages so only strong-need cards
                // are still taken (also catches raw values that
                // beat finish with no bonus at all).
                if (pickThinGuardOn) s -= THIN_GUARD[rTier];
              }
              else if (pd && pd.zone === 'trash' && pd.dest === 'deck') {
                s = def === 'regidrago-vstar' ? 42 : def === 'regidrago-v' ? 40 : BASE_BASIC_ENERGY.has(def) ? 30 : isSupplyDragon(def) ? 12 : 20;
                // 欠陥A selective: rod gate is a flat 30 (a card
                // returns to the deck: no hand pressure, and it
                // thickens the deck). Supply dragons (12) stay
                // declined — fuel stays in the trash.
                if (pickSelectiveOn) { if (s >= 30) s += 50; }
                else if (pickBaselineOn) s += 50; // 欠陥A: 相対値のままでは finish(52) に負けて釣りざおが空振りする
              }
              else if (pd && pd.zone === 'trash') {
                const cands = (pd.candidates || []).map(defOf);
                s = cands.length && cands.every(d => { const dd = CARD_DEFS.get(d); return dd && dd.kind === 'supporter'; })
                  ? supporterFetchValue(def) : needsValue(def, true);
                // 欠陥A selective: same need gate as deck search —
                // the recovery is priced by its contents, and a
                // supply dragon (10) never clears the gate.
                if (pickSelectiveOn) { if (s >= 30 + 10 * rTier) s += 50; }
                else if (pickBaselineOn) s += 50; // 欠陥A: 相対値のままでは finish(58) に負けてレガシー回収を辞退する
                // 欠陥A thin guard: same staged discount as the
                // deck-search branch (see there).
                if (pickThinGuardOn) s -= THIN_GUARD[rTier];
              }
              else s = 50;
            } else s = 50;
            break;
          }
          case 'endTurn': s = endTurnTableOn ? BASE_KIND.endTurn : 45; break; // table -100 vs today's catch-all 45 (see flag comment)
          default: s = 45;
        }
        // stayWhenReady: when the next aim is already standing,
        // a dig is worth less than staying (see the flag comment).
        if (stayWhenReadyOn && staySufficient && s > STAY_CAP && isStayDig(o)) {
          if (stayProbe) stayProbe('cap', o.kind);
          s = STAY_CAP;
        }
        // holdHand: when the hand already holds a board play,
        // a hand-replacing refresh is worth less than staying
        // (see the flag comment). Separate judgment from
        // stayWhenReady; the two caps never stack on one option
        // beyond the same 40.
        if (holdHandOn && holdHandSettled && s > HOLD_CAP && isHoldRefresh(o)) {
          if (holdProbe) holdProbe('cap', o.kind);
          s = HOLD_CAP;
        }
        // digWhenLacking: when something is missing and no real
        // attack is available, a dig that can reach the missing
        // thing is worth more than passing (see the flag comment).
        // Applied after both caps on purpose: a board play that
        // is actually available now scores above the floor anyway.
        if (digWhenLackingOn && lacking && s < DIG_FLOOR && isLackingDig(o)) {
          if (digProbe) digProbe('floor', o.kind + ':' + (o.card ? defOf(o.card) : o.ability || ''));
          s = DIG_FLOOR;
        }
        // digOrder （掘る手の順序）: while a dig item is still
        // playable, a refresh supporter waits behind it — the
        // supporter is the once-per-turn 決め手, chosen after
        // the items have shown what they bring (see the flag
        // comment). Last in the chain on purpose, so the order
        // also holds inside digWhenLacking's floored scenes.
        if (digOrderOn && (digOrderAllTiers || rTier === 0) && hasDigItem && isDigSupporterOption(o)) {
          if (digOrderProbe) digOrderProbe('hold', defOf(o.card));
          s -= DIG_ORDER_DISCOUNT;
        }
        if (s > bestScore) { bestScore = s; best = o; }
      }
      // shadow census: the dig that still won while sufficient
      // is the choice the cap would have taken away.
      if (stayShadow && staySufficient && best && bestScore > STAY_CAP && isStayDig(best)) {
        if (stayProbe) stayProbe('wouldWin', best.kind);
      }
      // holdHand shadow census: the refresh that still won
      // while the hand held a board play.
      if (holdShadow && holdHandSettled && best && bestScore > HOLD_CAP && isHoldRefresh(best)) {
        if (holdProbe) holdProbe('wouldWin', best.kind);
      }
      return best || options[0];
    } catch (err) {
      return options[0];
    }
  };
  return agentFn;
}

// ---------- 形ポリシー (shape policy, 試作) ----------
// Ken's direction (2026-12-02): no branches, no procedure —
// declare how the board should be, and judge every choice only
// by how close it brings the board to that shape. The
// declaration lives in src/relations.mjs (OPENING_SHAPE); this
// agent is its reader. Prototype scope: the opening board
// build — the setup and my first two turns. Outside that scope
// the agent delegates to the current base policy (which is
// called on every decision anyway, so its trackers stay warm
// and the hand-over is seamless).
//
// How a choice is priced: the option is applied on a copy of
// the game whose hidden order has been re-shuffled — my deck
// and prizes are re-dealt from the same pool of cards, the
// opponent's deck is shuffled, the coin rng is re-seeded — so
// the policy never learns the true deck order or which cards
// are prized. (When a sub-decision is already open, its
// candidates have already been revealed by the game itself,
// so no re-shuffle happens and a single copy is read.)
// Sub-decisions the option opens for me are settled greedily
// by the same measure; then the distance to the declared
// shape is read from observe(). An option's price is the
// average distance over samples. Points live only on the
// "what is missing" side — there is no price table for the
// options themselves.
//
// Ties: options within EPS of the best distance tie. Among
// ties an attack is preferred over ending the turn. The shape
// describes only my own board, so it cannot price an attack;
// this tie-break is the one place a preference from outside
// the shape enters (recorded in RESULTS.md).

// Roles for the declared shape, derived once from my own deck
// list (a player knows their own 60 cards): whether the deck
// carries ラティアスex, which basics can take the front seat
// (see the definition in src/relations.mjs), and which Dragons
// are supply bodies (技の供給役).
export function openingRoles(totals) {
  const keys = totals instanceof Map ? [...totals.keys()] : Object.keys(totals);
  const has = (d) => (totals instanceof Map ? totals.has(d) : d in totals);
  const isSupply = (def) => {
    const d = CARD_DEFS.get(def);
    return !!d && d.kind === 'pokemon' && d.type === 'dragon' && !BASE_REGI_DEFS.has(def);
  };
  // 前の席に入る体: 「壁」という性質で集めるのではない。
  // レジドラゴの居場所は育つ間ベンチだという優先と、供給役の
  // 居場所はトラッシュだという申告で、前に来ない体を除いた
  // 残り (サイド1枚のたね) が、前の席に入る体になる
  // (2026-12-05、ベータ型ループ サイクル12で書き直した)。
  const frontBodies = new Set(keys.filter((def) => {
    const d = CARD_DEFS.get(def);
    return !!d && d.kind === 'pokemon' && d.stage === 'basic' && (d.prizes ?? 1) === 1
      && !BASE_REGI_DEFS.has(def) && !isSupply(def);
  }));
  // The deck's own composition (def -> copies) is kept on
  // the roles: it is a public fact (my own deck list), and
  // readings that answer "what may still be in the deck"
  // (the chain's deckAnswer, the via-search reach) count
  // seen copies against it. Callers that build roles by
  // hand without totals simply leave it undefined, and
  // those readings fall back to presence.
  const totalsMap = totals instanceof Map ? new Map(totals)
    : new Map(Object.entries(totals || {}).map(([k, v]) => [k, Number(v) || 0]));
  // 自分のデッキのエネルギー構成 (公開の事実): 基本
  // エネルギーのタイプと、ダブルドラゴンエネルギーの有無。
  // ATTACKER_STANDING の「払える見込み」の導出に使う。
  const basicEnergyTypes = new Set();
  for (const def of totalsMap.keys()) {
    const d = CARD_DEFS.get(def);
    if (d && d.kind === 'basicEnergy') basicEnergyTypes.add(d.type);
  }
  const hasDoubleDragon = totalsMap.has('double-dragon-energy');
  const canEverPay = (def, atk) => {
    if (!atk || !Array.isArray(atk.cost) || !atk.cost.length) return true;
    const d = CARD_DEFS.get(def);
    const wildcard = !!d && d.type === 'dragon' && hasDoubleDragon;
    return atk.cost.every(t => t === 'colorless' || basicEnergyTypes.has(t) || wildcard);
  };
  const isLine = (def) => BASE_REGI_DEFS.has(def);
  const isVisit = (def) => {
    const d = CARD_DEFS.get(def);
    return !!d && (d.abilities || []).some(a => a.trigger === 'fx:trigger.onPlayToBenchFromHand');
  };
  const isFieldAttacker = (def) => {
    const d = CARD_DEFS.get(def);
    if (!d || d.kind !== 'pokemon' || d.stage !== 'basic' || isVisit(def)) return false;
    return (d.attacks || []).some(a => (a.damage || 0) >= ATTACKER_STANDING.printedDamageFloor
      && Array.isArray(a.cost) && a.cost.length > 0 && canEverPay(def, a));
  };
  return { hasLatias: has('latias-ex'), frontBodies, isSupply, totals: totalsMap, canEverPay, isLine, isVisit, isFieldAttacker };
}

const SHAPE_WEIGHT = Object.fromEntries(OPENING_SHAPE.items.map(i => [i.id, i.weight]));
const SHAPE_RYUMU_COST = ['grass', 'grass', 'fire'];
const shapeUnits = (pv) => unitsFromEnergyDefs(pv.energies.map(e => CARD_DEFS.get(e)), 'dragon');
const shapePayable = (pv) => !!pv && pv.def === 'regidrago-vstar'
  && matchCostUnits(shapeUnits(pv), SHAPE_RYUMU_COST);
// How many of りゅうむそう's cost slots the attached energies
// can cover (the engine's matcher, counted instead of boolean).
function shapeProgress(pv) {
  const us = shapeUnits(pv);
  const used = new Array(us.length).fill(false);
  let matched = 0;
  for (const c of SHAPE_RYUMU_COST) {
    let idx = us.findIndex((u, i) => !used[i] && u === c);
    if (idx < 0) idx = us.findIndex((u, i) => !used[i] && u === '*');
    if (idx < 0) continue;
    used[idx] = true; matched++;
  }
  return matched;
}

// The distance from a board (observe() of my seat) to the
// declared shape: per item, how much of its weight is still
// missing. A piece in hand counts as half missing ("one move
// away") — except the front spot, where a front-seat body in
// hand is not a body in front. `present` is the board-only reading (the
// item is fully there), for measuring how much of the shape
// stands at a point in time.
export function openingDistance(obs, roles) {
  const W = SHAPE_WEIGHT;
  const self = obs.self;
  const field = [self.active, ...self.bench].filter(Boolean);
  const hand = self.hand.map(c => c.def);
  const regiField = field.filter(p => BASE_REGI_DEFS.has(p.def));
  const missing = {}, present = {};
  // レジドラゴV 1体目が場にいる
  present.line1 = regiField.length >= 1;
  missing.line1 = present.line1 ? 0 : hand.includes('regidrago-v') ? W.line1 / 2 : W.line1;
  // ラティアスexがベンチにいる (only for decks that carry it)
  if (roles.hasLatias) {
    present.latias = self.bench.some(p => p.def === 'latias-ex');
    missing.latias = present.latias ? 0
      : (hand.includes('latias-ex') || (self.active && self.active.def === 'latias-ex')) ? W.latias / 2 : W.latias;
  } else { present.latias = null; missing.latias = 0; }
  // りゅうむそうが打てるレジドラゴVSTARがいる
  present.ready = field.some(shapePayable);
  if (present.ready) missing.ready = 0;
  else {
    const prog = Math.max(0, ...regiField.map(shapeProgress));
    missing.ready = W.ready * (1 - prog / 3);
  }
  // バトル場がその局面の姿どおり
  const act = self.active;
  if (present.ready) {
    present.front = !!act && shapePayable(act);
    missing.front = present.front ? 0 : W.front;
  } else if (!act) { present.front = false; missing.front = W.front; }
  else if (roles.frontBodies.has(act.def)) { present.front = true; missing.front = 0; }
  else if (!BASE_REGI_DEFS.has(act.def) && !roles.isSupply(act.def)) { present.front = false; missing.front = W.front / 2; }
  else { present.front = false; missing.front = W.front; }
  // レジドラゴVSTARが場にいる
  present.vstar = field.some(p => p.def === 'regidrago-vstar');
  missing.vstar = present.vstar ? 0
    : (regiField.length >= 1 && hand.includes('regidrago-vstar')) ? W.vstar / 2
    : hand.includes('regidrago-vstar') ? W.vstar * 0.8 : W.vstar;
  // レジドラゴV 2体目が場にいる
  present.line2 = regiField.length >= 2;
  missing.line2 = present.line2 ? 0
    : (regiField.length === 1 && hand.includes('regidrago-v')) ? W.line2 / 2 : W.line2;
  // トラッシュに借りられる技がある
  const trash = self.trash.map(c => c.def);
  present.borrow = trash.some(d => roles.isSupply(d));
  missing.borrow = present.borrow ? 0 : hand.some(d => roles.isSupply(d)) ? W.borrow / 2 : W.borrow;
  const total = Object.values(missing).reduce((a, b) => a + b, 0);
  return { total, missing, present };
}

export function shapePolicyAgent(variant = {}) {
  const base = basePolicyAgent({});
  const SAMPLES = variant.samples ?? 3;
  const EPS = 1.5;
  const sampleRng = { a: (variant.seed ?? 987654321) | 0 };
  const roleCache = new Map(); // seat -> { ev, roles }
  const stats = { decisions: 0, silent: 0, attackTies: 0, multiAttackTies: 0 };
  const FINISH_KINDS = new Set(['selectFinish', 'setupBenchDone', 'bonusDone', 'heavyPass']);

  function rolesFor(state, seat) {
    const ev = state.log.find(e => e.type === 'game.setup');
    if (!ev) return null;
    const hit = roleCache.get(seat);
    if (hit && hit.ev === ev) return hit.roles;
    const totals = new Map();
    for (const inst of ev.instances) if (inst.owner === seat) totals.set(inst.def, (totals.get(inst.def) || 0) + 1);
    const roles = openingRoles(totals);
    roleCache.set(seat, { ev, roles });
    return roles;
  }

  // A copy cheap enough to make by the dozen: the event log is
  // dropped (nothing in applyOption reads it), the card table
  // is shared (its entries are never mutated after setup), and
  // the rng is copied so coin flips on the copy never touch
  // the real game's rng.
  function cloneForEval(state) {
    return {
      ...state,
      log: [],
      rng: { a: state.rng.a },
      players: structuredClone(state.players),
      pokes: structuredClone(state.pokes),
      cards: state.cards,
      stack: [...state.stack],
      fxStack: structuredClone(state.fxStack),
      pending: state.pending ? structuredClone(state.pending) : null,
      mulliganBonus: state.mulliganBonus ? [...state.mulliganBonus] : state.mulliganBonus,
      turnOwners: { ...state.turnOwners },
    };
  }

  // Re-deal the hidden order: my deck and prizes are shuffled
  // together as one pool (so which cards are prized is unknown
  // again), the opponent's deck is shuffled, and the coin rng
  // is re-seeded from the sampler's own rng.
  function sanitize(c, seat) {
    const P = c.players[seat];
    const nP = P.prizes.length;
    const pool = [...P.deck, ...P.prizes];
    shuffleInPlace(sampleRng, pool);
    P.prizes = pool.slice(0, nP);
    P.deck = pool.slice(nP);
    shuffleInPlace(sampleRng, c.players[1 - seat].deck);
    c.rng.a = Math.floor(rngNext(sampleRng) * 4294967296) | 0;
  }

  // Settle sub-decisions the last-applied option opened for
  // me, each time taking the candidate whose immediate result
  // is closest to the shape (a "finish" candidate wins ties —
  // taking a card the shape does not want is not progress).
  function settle(c, seat, roles) {
    for (let i = 0; i < 10; i++) {
      if (c.phase === 'over') return;
      const pd = c.pending;
      if (!pd || pd.seat !== seat) return;
      const opts = legalOptions(c);
      if (!opts.length) return;
      let bestOpt = null, bestD = Infinity;
      for (const o of opts) {
        const cc = cloneForEval(c);
        try { applyOption(cc, o.id); } catch { continue; }
        const d = openingDistance(observe(cc, seat), roles).total - (FINISH_KINDS.has(o.kind) ? 0.01 : 0);
        if (d < bestD - 1e-9) { bestD = d; bestOpt = o; }
      }
      if (!bestOpt) return;
      try { applyOption(c, bestOpt.id); } catch { return; }
    }
  }

  function evaluateOption(state, option, seat, roles) {
    const canSanitize = !state.pending || state.pending.kind === 'bonusDraw';
    const K = canSanitize ? SAMPLES : 1;
    let sum = 0;
    for (let s = 0; s < K; s++) {
      const c = cloneForEval(state);
      if (canSanitize) sanitize(c, seat);
      try { applyOption(c, option.id); } catch { return Infinity; }
      settle(c, seat, roles);
      sum += openingDistance(observe(c, seat), roles).total;
    }
    return sum / K;
  }

  const agentFn = (state, options, seat) => {
    const baseChoice = base(state, options, seat); // keeps the base's trackers warm
    try {
      const P = state.players[seat];
      const inScope = state.phase === 'setup' || P.turnsTaken <= 1
        || (P.turnsTaken === 2 && state.current === seat);
      if (!inScope) return baseChoice;
      const roles = rolesFor(state, seat);
      if (!roles) return baseChoice;
      const scored = options.map(o => ({ o, d: evaluateOption(state, o, seat, roles) }));
      const bestD = Math.min(...scored.map(s => s.d));
      if (!Number.isFinite(bestD)) return baseChoice;
      const tied = scored.filter(s => s.d <= bestD + EPS);
      stats.decisions++;
      const cur = openingDistance(observe(state, seat), roles).total;
      // The shape is silent when no option moves the distance
      // either way: it has no preference there, so the base
      // policy's choice stands (the shape only speaks where
      // the declared board is at stake).
      if (bestD >= cur - EPS && scored.every(s => s.d <= cur + EPS)) {
        stats.silent++;
        return baseChoice;
      }
      const tiedAttacks = tied.filter(s => s.o.kind === 'attack');
      const chosen = tiedAttacks[0]
        || tied.find(s => s.o.kind !== 'endTurn')
        || tied[0];
      if (chosen.o.kind === 'attack' && tied.some(s => s.o.kind !== 'attack')) {
        stats.attackTies++;
        if (tiedAttacks.length >= 2) stats.multiAttackTies++;
      }
      return chosen.o;
    } catch {
      return baseChoice;
    }
  };
  agentFn.stats = stats;
  return agentFn;
}

// ---------- なれるポリシー (becoming policy, 試作) ----------
// The full-game form of Ken's direction (2026-12-02): every
// Pokémon on the field declares what it can become — an
// attacker that can fire its attack, a body that can retreat,
// a body for the front seat — together with what is still missing (energy short
// by N, evolution not yet, no borrow target in the trash).
// Hand cards are read by which becoming they advance. An
// option is priced only by how much it advances those
// becomings, weighted by closeness to the winning shape
// (taking all the prizes; an attack ready every turn) —
// the declaration is GAME_SHAPE in src/relations.mjs. The
// board is read in the Be form: translateBoard (below) is
// the one place that asks the raw board anything, turning
// it into beings that declare what they are; the scoring
// (becomingDistanceFromBeings) reads only beings. There is no price table
// for the options themselves and no per-scene procedure row;
// where the measure cannot speak, that is recorded (see
// RESULTS.md), not papered over with a hidden row.
//
// Pricing mechanics are the shape prototype's: apply the
// option on re-shuffled copies of the game (the policy never
// learns the true deck order or which cards are prized),
// settle my opened sub-decisions greedily by the same
// measure, and average the distance over samples. Unlike the
// prototype this agent decides the whole game; it never
// delegates to the base policy.

const BECOME_RYUMU_COST = ['grass', 'grass', 'fire'];
// How many of a cost's slots the attached energies can cover
// (the engine's matcher, counted instead of boolean).
function costProgressFor(energies, bearerType, cost) {
  const us = unitsFromEnergyDefs(energies.map(e => CARD_DEFS.get(e)), bearerType);
  const need = [...cost].sort((a, b) => (a === 'colorless') - (b === 'colorless'));
  const used = new Array(us.length).fill(false);
  let matched = 0;
  for (const c of need) {
    let idx = -1;
    if (c !== 'colorless') idx = us.findIndex((u, i) => !used[i] && u === c);
    if (idx < 0) idx = us.findIndex((u, i) => !used[i] && (u === '*' || c === 'colorless'));
    if (idx < 0) continue;
    used[idx] = true; matched++;
  }
  return matched;
}

// How far a Regidrago-line body is from being able to fire
// りゅうむそう, as a 0..1 "missing" share, split by what is
// missing (the split is declared in src/relations.mjs):
// evolution 35% (halved when the VSTAR is in hand), energy
// 45% by cost progress of the energies ATTACHED only (a
// being is read by what it is; an energy in hand is not
// progress yet — the earlier half pre-count halved the
// visible gain of the attach itself and delayed the third
// energy, the main cause of the first beta measurement's
// low ready rate; removed in beta cycle 1, 2026-12-02),
// borrow 20% (halved when a supply Dragon is in hand
// instead of the trash).
function regiAttackMissing(pv, ctx) {
  let m = 0;
  // 進化の欠け: 進化先が手札にあるか、経由で手札に届く
  // なら半分 (届き方の宣言は src/relations.mjs の
  // VIA_SEARCH。辿り方は viaReachAnswers)。
  if (pv.def !== 'regidrago-vstar') m += (ctx.hand.includes('regidrago-vstar') || ctx.reachVstar) ? 0.175 : 0.35;
  const prog = costProgressFor(pv.energies, 'dragon', BECOME_RYUMU_COST);
  // エネルギーの欠け: 経由で1個届く見込みがある場面
  // (VIA_SEARCH の エネルギー の答え。キバナの「つける」側、
  // または手札に連れてきて手札からつける権利でつく形) では、
  // 届いたところまでを進んだ分として数える。色の一致までは
  // 数えない (宣言の ignores のとおり)。
  const progEff = ctx.reachEnergy ? Math.min(3, prog + 1) : prog;
  m += 0.45 * (1 - progEff / 3);
  // 借り先の欠け: 供給役が手札にあるか、経由で手札に
  // 届く／コンプレッサーでトラッシュへ置けるなら半分。
  if (!ctx.trashSupply) m += (ctx.handSupply || ctx.reachSupply) ? 0.10 : 0.20;
  return m;
}

// A non-Regidrago body counts as an attacker candidate only
// through a printed attack that meets the declared standing
// conditions (src/relations.mjs ATTACKER_STANDING: printed
// damage at the floor, a cost, and — when the caller passes
// canPay, which only the driver's own deck composition can
// ground — a prospect of ever paying that cost with energies
// attachable to this body). Its missing share is the unpaid
// part of that attack's cost. Returns null when the body has
// no such attack.
function printedAttackMissing(pv, canPay = null) {
  const d = CARD_DEFS.get(pv.def);
  if (!d || !d.attacks) return null;
  let best = null;
  for (const a of d.attacks) {
    if ((a.damage || 0) < ATTACKER_STANDING.printedDamageFloor || !Array.isArray(a.cost) || !a.cost.length) continue;
    if (canPay && !canPay(pv.def, a)) continue;
    const miss = 1 - costProgressFor(pv.energies, d.type, a.cost) / a.cost.length;
    if (best === null || miss < best) best = miss;
  }
  return best;
}

// ---- プレイヤーの権利を辿るための読み ----
// attachStepShares: for each distinct energy def in hand,
// how much of this body's attack missing one attach of that
// energy would remove (missing now − missing with it
// attached). This is the trace the hand-attach right's
// weight follows: the right is worth the best single
// advance it can still buy among the field's becomings.
// drawShareOf: the part of a Regidrago being's missing that
// a draw can reach — the evolution, when the VSTAR is not
// in hand yet (0.35), and the borrow target, when no supply
// Dragon is in the trash or the hand yet (0.20). Printed
// attackers lack only energy, so a draw reaches none of it.
function attachStepShares(pv, ctx, handEnergies, regi) {
  const missNow = regi ? regiAttackMissing(pv, ctx) : printedAttackMissing(pv, ctx ? ctx.canPay : null);
  const out = {};
  if (missNow === null) return out;
  for (const e of handEnergies) {
    const pv2 = { def: pv.def, energies: [...pv.energies, e] };
    const m2 = regi ? regiAttackMissing(pv2, ctx) : printedAttackMissing(pv2, ctx ? ctx.canPay : null);
    if (m2 !== null && missNow - m2 > 1e-9) out[e] = missNow - m2;
  }
  return out;
}
function drawShareOf(pv, ctx, regi) {
  if (!regi) return 0;
  let s = 0;
  if (pv.def !== 'regidrago-vstar' && !ctx.hand.includes('regidrago-vstar')) s += 0.35;
  if (!ctx.trashSupply && !ctx.handSupply) s += 0.20;
  return s;
}
function handEnergyDefs(hand) {
  return [...new Set(hand.filter(d => {
    const dd = CARD_DEFS.get(d);
    return dd && (dd.kind === 'basicEnergy' || dd.kind === 'specialEnergy');
  }))];
}

// The two player-rights shape items (attachRight /
// supporterRight), read off a ranked attacker list (rank 0
// = the standing attacker candidate, rank 1 = the next).
// `rights` is the player being's rights as state kinds —
// { attach: 'can' | 'spent' | 'notLive', supporter: same,
// digSupporters: how many finisher dig supporters are in
// hand }. No booleans: a right's state kind already says
// whether it is live ('notLive' on the opponent's turn).
// The weights are traced, never fixed: the attach right
// weighs the largest one-attach advance it can still buy;
// the supporter right weighs reachShare of the
// draw-reachable missing of the top two becomings. A
// right only accrues missing while it reads 'spent' — a
// right still in hand is not missing anything, and on the
// opponent's turn the shape does not speak of rights.
// 消せるワザの効果が場にあるか — エンジンの消去
// (clearAttackEffects) が対象にする記録そのもので読む:
// おたがいのプレイヤーのロック、ポケモンの盾・攻撃禁止の
// うち、消去可能と記録されたもの。
export function erasableEffectExists(state) {
  for (const s of [0, 1]) {
    const P = state.players[s];
    if ((P.locks || []).some(l => l.erasable)) return true;
    for (const pi of [P.active, ...P.bench]) {
      if (pi == null) continue;
      const pk = state.pokes[pi];
      if ((pk.shield && pk.shield.erasable) || (pk.cantAttack && pk.cantAttack.erasable)) return true;
    }
  }
  return false;
}

// おつかいダッシュをこの番に使ったか — エンジンが合法判定
// に使う名前単位の記録 (プレイヤー自身の公開記録) から読む。
// observe() はこの記録を出していない (RESULTS.md 別枠)。
export function dashUsedNow(state, seat) {
  const P = state && state.players && state.players[seat];
  return !!(P && P.abilityNameUsed && P.abilityNameUsed[DASH_PRESENCE.ability] === state.turnCount);
}

function rightsMissing(ranked, rights, W) {
  let arW = 0, srTrace = 0;
  ranked.slice(0, 2).forEach((b, rank) => {
    const rw = rank === 0 ? W.attacker : W.nextAttacker;
    for (const def of Object.keys(b.attachSteps || {})) arW = Math.max(arW, rw * b.attachSteps[def]);
    srTrace += rw * (b.drawShare || 0);
  });
  const srW = GAME_SHAPE.finisher.reachShare * srTrace;
  // おつかいダッシュ権 (サイクル13): 欠けの向きは決め手の
  // サポート権と逆で、権利が「まだ使える」間に欠けていて、
  // 使うと消える (引いたカードの効果は手札の読みの側に
  // 現れる)。バトル場にダッシュの体がいない読みでは権利
  // 自体が立たない。辿り方は、引いて届く欠けをサポート権
  // より広く読む: 進化・借り先 (drawShare) に加えて、引いた
  // エネルギーを手貼りして届く分 (attachSteps の最大値) も
  // 数える — ダッシュで引く2枚は、エネルギーの欠けにも
  // 届くから (宣言は src/relations.mjs の DASH_PRESENCE)。
  let dashTrace = 0;
  ranked.slice(0, 2).forEach((b, rank) => {
    const rw = rank === 0 ? W.attacker : W.nextAttacker;
    const stepMax = Math.max(0, ...Object.values(b.attachSteps || {}));
    dashTrace += rw * Math.max(b.drawShare || 0, stepMax);
  });
  const dashW = GAME_SHAPE.finisher.reachShare * dashTrace;
  return {
    attachRight: rights.attach === 'spent' ? arW : 0,
    supporterRight: (rights.digSupporters > 0 && rights.supporter === 'spent') ? srW : 0,
    attachRightPresent: rights.attach === 'can' && arW > 0,
    supporterRightPresent: rights.digSupporters > 0 && rights.supporter === 'can',
    dashRight: rights.dash === 'can' ? dashW : 0,
    dashRightPresent: rights.dash === 'spent',
  };
}

// ---- 相手側の読み (サイクルC) ----
// The opponent is read as beings that answer, in the same
// form as my own side: each Pokémon on the opponent's field
// (Active + bench) declares what it is — which attacks it
// can pay for with the Energy attached (a Regidrago VSTAR
// that can pay りゅうむそう also borrows the Dragon attacks
// in the opponent's trash), and how much HP remains. What
// cannot be seen (the opponent's hand, deck and prizes)
// answers "見えていない" — only the public counts are
// attached, the contents are never looked into.
// threatAgainst: whether one of my Pokémon falls to the
// opponent's field on the opponent's next turn, read only
// from what is visible: the fixed damage of the payable
// attacks above — composed through the attacker's attached
// tool when the target is the Active (see the composition
// reading below) — checked against the defender's weakness
// / resistance and remaining HP. Anything that would have
// to come from the unseen hand is not read (declared
// scope, src/relations.mjs OPPONENT_READING).

// ---- 合成の読み (2026-12-04): 組み合わせは出会いの合成 ----
// A combination is not a property of either side alone and
// is never stored anywhere: at each reading, the answer of
// a being is composed from its own declaration plus the
// declarations of the beings it is LINKED to (attached
// tools, attached Energy, the evolution stack). Records
// （戯譜） are the only place a board is embedded; live
// readings always traverse links. Each modifier declares
// on its own side, in its own words (a tool card's passive
// declares what IT does for its holder); there is no
// per-combination code, no mark on the Pokémon, and no
// central combination table. The composed answer carries
// its breakdown (parts), each part attributed by name, so
// the total stays verifiable part by part.
//
// The traversal below is the thin generic layer: walk the
// attacker's links, collect the declarations whose declared
// target is the question being asked (damage to the
// opponent's Active), check each declaration's declared
// condition (onlyVsDefRuleIn — vocabulary declared in the
// card data, matched as vocabulary, never as free text),
// and add in the game's order (the tool bonus lands before
// weakness / resistance, as the engine applies it). No card
// names and no domain judgments live in the traversal.
//
// Scope of this composition: attacks with a fixed printed
// damage. Attacks whose damage is decided by the scene
// (damageTimes / damagePlus — エナジードライブ等) keep
// their printed field as before; their base is not a fixed
// declaration. Stadium damage modification (パラレルシティ)
// is a world condition, not a link, and is NOT composed
// here (recorded as remaining work in RESULTS.md).
export function composeAttackDamage(attackerPv, attack, defenderDef) {
  const parts = [{ from: attack.name, value: attack.damage || 0 }];
  const toolDef = attackerPv && attackerPv.tool ? CARD_DEFS.get(attackerPv.tool) : null;
  const p = toolDef ? toolDef.passive : null;
  // The bonus modifies damage DONE: an attack that deals no
  // damage (printed 0 — てんのさけび等) gets no bonus. The
  // engine's dealDamage returns before the bonus when the
  // amount is 0; the crosscheck confirmed this on real
  // scenes (tests/crosscheck-composed-damage.mjs).
  if ((attack.damage || 0) > 0
    && p && p.fx === 'fx:mechanism.attackDamageBonus' && p.target === 'opponentActive') {
    if (!p.onlyVsDefRuleIn || (defenderDef && p.onlyVsDefRuleIn.includes(defenderDef.rule))) {
      parts.push({ from: toolDef.name, value: p.amount });
    }
  }
  return { total: parts.reduce((s, x) => s + x.value, 0), parts };
}

// 借り先の厚みを、借り手の体についたどうぐまで辿って読む:
// the depth of the borrow menu is the best supply attack,
// composed through the best-linked borrower on the field
// (the flat bonus does not depend on which attack is
// borrowed, so best-printed + best-borrower-bonus is
// exact). With no borrower on the field, the menu's own
// depth (printed) is the answer — nothing can borrow yet.
export function composedBestBorrow(field, trashDefs, roles, oppActiveDef) {
  let best = null;
  for (const d of new Set(trashDefs.filter(x => roles.isSupply(x)))) {
    const dd = CARD_DEFS.get(d);
    if (!dd || !dd.attacks) continue;
    for (const a of dd.attacks) {
      if (best === null || (a.damage || 0) > best.damage) best = { name: a.name, damage: a.damage || 0 };
    }
  }
  if (!best) return { total: 0, parts: [] };
  let composed = { total: best.damage, parts: [{ from: best.name, value: best.damage }] };
  for (const pv of field) {
    if (!pv || !BASE_REGI_DEFS.has(pv.def) || !pv.tool) continue;
    const c = composeAttackDamage(pv, best, oppActiveDef);
    if (c.total > composed.total) composed = c;
  }
  return composed;
}

// ---- 世界の条件: スタジアムはレンズ (2026-12-04) ----
// A stadium's influence is NOT a relation: nothing is
// attached to any Pokémon, and nothing done to a Pokémon
// removes it — it lifts only when the stadium itself
// leaves. So it is never composed into a being; it stays
// on the world side, as a lens the readings look through.
// The lens asks the WORLD's own declaration (the stadium
// card's passive) against the being's own inherent fact
// (having a rule box — the same target vocabulary the
// engine's suppression uses: def.rule != null). The
// stadium's rule is stated once, in the stadium's data;
// it is not copied into any Pokémon's reading. Stadium
// layers are always active in the engine (no ability
// erases a stadium), so this lens needs no layering.
// Pokémon-sourced suppression （ソーナンス等) is a
// different source and is not read by this lens yet
// (recorded as remaining work in RESULTS.md).
export function abilityClosedByWorld(obs, def) {
  const sd = obs.stadium ? CARD_DEFS.get(obs.stadium.def) : null;
  if (!sd || !sd.passive || sd.passive.fx !== 'fx:mechanism.nullifyRuleBoxAbilities') return false;
  const d = CARD_DEFS.get(def);
  return !!(d && d.rule != null);
}

export function readOpponentBeings(obs) {
  const opp = obs.opponent;
  // The defender the composed damage is asked against: my
  // Active (the tool declarations' declared target is the
  // opponent-of-the-attacker's Active, which from this
  // reading is my side's Active spot).
  const myActiveDef = obs.self && obs.self.active ? CARD_DEFS.get(obs.self.active.def) : null;
  const beings = [];
  for (const pv of [opp.active, ...opp.bench].filter(Boolean)) {
    const d = CARD_DEFS.get(pv.def);
    if (!d) continue;
    const us = unitsFromEnergyDefs((pv.energies || []).map(e => CARD_DEFS.get(e)), d.type);
    const attacks = [];
    for (const a of d.attacks || []) {
      if (a.gx && opp.gxUsed) continue;
      if (!matchCostUnits(us, a.cost || [])) continue;
      attacks.push({
        name: a.name, damage: a.damage || 0, type: d.type,
        damageVsActive: composeAttackDamage(pv, a, myActiveDef),
      });
    }
    if (pv.def === 'regidrago-vstar' && matchCostUnits(us, BECOME_RYUMU_COST)) {
      for (const t of opp.trash) {
        const dd = CARD_DEFS.get(t.def);
        if (dd && dd.kind === 'pokemon' && dd.type === 'dragon') {
          for (const a of dd.attacks || []) {
            if (a.gx && opp.gxUsed) continue;
            attacks.push({
              name: a.name, damage: a.damage || 0, type: d.type,
              damageVsActive: composeAttackDamage(pv, a, myActiveDef),
            });
          }
        }
      }
    }
    beings.push({
      inst: pv.inst, def: pv.def, name: pv.name,
      hp: pv.hp, remain: pv.hp - pv.damage,
      kind: attacks.length ? 'canAttack' : 'cannotAttack',
      label: attacks.length ? `技が打てる相手の${pv.name}` : `技が打てない相手の${pv.name}`,
      attacks,
    });
  }
  return {
    beings,
    unseen: {
      hand: '見えていない', deck: '見えていない', prizes: '見えていない',
      counts: { hand: opp.hand, deck: opp.deckCount, prizes: opp.prizesCount },
    },
  };
}

// グッズ封じの重さ (宣言は src/relations.mjs の ITEM_LOCK):
// 知りうることだけから辿る — 封じが覆う相手の番の早さと、
// 相手の場の出来具合。相手の手札は読まない。reading は
// { locks, turn, oppBeings } (両リーダーとアルファの行が
// 同じ辿り方を共有する)。
// MEASURED (ベータ、2026-12-03, tests/measure-beta-vs
// -frozen.mjs, 1600 games vs the frozen yardstick f156073):
// 50.3% (805/1600, CI 48.0-52.9) — neutral, no clear harm;
// deckout losses fell (35 -> 28 against the previous
// reading on the same seed set) and silence improved to
// 18.9%. BUT the point estimate fell from the previous
// version's 53.1% on the identical yardstick set — recorded
// honestly as a watch item (the lock family now charges
// both items separately, which shifts every distance
// comparison, not just かふん scenes). ADOPTED as
// structure under the split yardstick: the mechanism is
// branch-verified and the price's basis is now the
// declaration, not a flat constant.
export function itemLockMissing(reading) {
  const locks = reading.locks || [];
  if (locks.includes(ITEM_LOCK.kind)) return 0;
  const coveredTurn = (reading.turn || 0) + 1;
  let stage = ITEM_LOCK.stage[ITEM_LOCK.stage.length - 1].share;
  for (const s of ITEM_LOCK.stage) if (coveredTurn <= s.coveredTurnMax) { stage = s.share; break; }
  const beings = reading.oppBeings || [];
  const setup = beings.some(b => b.kind === 'canAttack') ? ITEM_LOCK.setup[0].share
    : beings.some(b => BASE_REGI_DEFS.has(b.def)) ? ITEM_LOCK.setup[1].share
    : ITEM_LOCK.setup[2].share;
  return ITEM_LOCK.ceiling * stage * setup;
}

// 経由サーチの届き方 (宣言は src/relations.mjs の VIA_SEARCH):
// 欲しいカードが、経由して手札に届くかどうかを、見えている
// 事実だけから答える。届き方は重なる (サーチャー→キバナ→
// 山札の何でも、レガシー→サーチャー→トラッシュのサポート、
// コンプレッサー→トラッシュへ置く→レガシーで戻す)。
// 答えるのは2つだけ:
//   vstar  — 進化先 (レジドラゴVSTAR) が手札に届くか
//   supply — 供給役が手札に届くか、コンプレッサーで
//            トラッシュへ置けるか
// 根拠は宣言どおり: 手札・トラッシュ・場・ロストゾーンの
// 顔ぶれ、サポート権とVSTAR権の状態、自分のデッキの内訳
// から見えている枚数を引いた「まだ見えていない枚数」、
// トラッシュの基本エネルギー。山札の中身は覗かない
// (残りが山札とサイドにどう分かれているかは読まない —
// 届く側に倒した推定)。キバナの「前の相手の番に
// きぜつ」の条件は observe では読めないので再判定しない
// (使えるかどうかはエンジンの合法手が決める)。雪道の下では
// レガシースターは世界のレンズで閉じる。
export function viaReachAnswers(obs, roles) {
  const none = { vstar: false, supply: false, energy: false };
  if (obs.current !== obs.you) return none;
  const self = obs.self;
  const hand = self.hand.map(c => c.def);
  const trashDefs = self.trash.map(c => c.def);
  const lostDefs = (self.lostZone || []).map(c => c.def);
  const fieldDefs = [self.active, ...self.bench].filter(Boolean).map(p => p.def);
  const seen = new Set([...hand, ...trashDefs, ...lostDefs, ...fieldDefs]);
  const supporterCan = !self.supporterUsed;
  const legacyLive = fieldDefs.includes('regidrago-vstar') && !self.vstarUsed
    && !abilityClosedByWorld(obs, 'regidrago-vstar');
  const benchLimit = obs.stadium && obs.stadium.def === 'sky-field' ? 8 : 5;
  // 「まだ見えていない枚数」: 自分のデッキの内訳 (公開の
  // 事実) から、見えている場所にある枚数を引いた残り。
  // 残りが山札とサイドにどう分かれているかは読まない
  // (届く側に倒した推定。鎖の deckAnswer と同じ根拠)。
  // 内訳を持たない読み替えでは、顔ぶれの有無に落とす。
  const visibleCount = (def) => [...hand, ...trashDefs, ...lostDefs, ...fieldDefs]
    .filter(d => d === def).length;
  const mayRemain = (def) => {
    if (self.deckCount <= 0) return false;
    if (roles.totals) return (roles.totals.get(def) || 0) - visibleCount(def) > 0;
    return !seen.has(def);
  };
  const mayRemainSupply = () => {
    if (self.deckCount <= 0) return false;
    if (roles.totals) {
      for (const def of roles.totals.keys()) {
        if (roles.isSupply(def) && (roles.totals.get(def) || 0) - visibleCount(def) > 0) return true;
      }
      return false;
    }
    return ![...hand, ...trashDefs, ...lostDefs, ...fieldDefs].some(d => roles.isSupply(d));
  };
  // キバナが手札に届くか (経由の合成)。
  const kibanaToHand = hand.includes('raihan')
    || (hand.includes('vs-seeker') && trashDefs.includes('raihan'))
    || (legacyLive && trashDefs.includes('raihan'))
    || (hand.includes('tapu-lele-gx') && self.bench.length < benchLimit
      && mayRemain('raihan'));
  const kibanaRoute = kibanaToHand && supporterCan
    && trashDefs.some(d => { const dd = CARD_DEFS.get(d); return dd && dd.kind === 'basicEnergy'; });
  const vstar = (legacyLive && trashDefs.includes('regidrago-vstar'))
    || (kibanaRoute && mayRemain('regidrago-vstar'))
    || (legacyLive && hand.includes('battle-compressor') && mayRemain('regidrago-vstar'));
  const supply = mayRemainSupply()
    && (kibanaRoute || hand.includes('battle-compressor'));
  // エネルギーの欠けへの届き方 (2026-12-05、VIA_SEARCH の
  // エネルギー の答え): キバナの経路が生きていれば、キバナ
  // 自身の「つける」側でトラッシュの基本エネルギーが1枚
  // そのターンに届く (kibanaRoute はトラッシュに基本
  // エネルギーがあることを含む)。もう1本は、レガシー
  // スターで基本エネルギーを手札に連れてきて、手札から
  // つける権利が残っていればそのターンにつく形。
  const energy = kibanaRoute
    || (legacyLive && !self.energyAttached
      && trashDefs.some(d => { const dd = CARD_DEFS.get(d); return dd && dd.kind === 'basicEnergy'; }));
  return { vstar, supply, energy };
}

export function threatAgainst(pv, oppBeings, targetIsActive = false) {
  const md = CARD_DEFS.get(pv.def);
  const remain = pv.hp - pv.damage;
  if (!md || remain <= 0) return { state: 'stands' };
  let worst = null;
  for (const ob of oppBeings) {
    for (const a of ob.attacks) {
      // The tool bonus is declared against the Active only:
      // a bench target is read with the printed damage, an
      // Active target with the composed damage (breakdown
      // in a.damageVsActive.parts). Weakness / resistance
      // are applied after the composition, in the game's
      // order (the engine adds the bonus before W/R).
      let dmg = targetIsActive && a.damageVsActive ? a.damageVsActive.total : a.damage;
      if (md.weakness && md.weakness.type === a.type) dmg *= md.weakness.mult;
      if (md.resistance && md.resistance.type === a.type) dmg = Math.max(0, dmg - md.resistance.amount);
      if (dmg >= remain && (!worst || dmg > worst.damage)) {
        worst = { state: 'falls', by: ob.name, attack: a.name, damage: dmg };
      }
    }
  }
  return worst || { state: 'stands' };
}

// The targets' exposure weights are the declaration's
// (src/relations.mjs OPPONENT_READING.targets), traced here.
const OPP_EXPOSURE = Object.fromEntries(OPPONENT_READING.targets.items.map(i => [i.id, i.exposure]));

// The threatened item's share, shared by both readers so
// the cross-check holds: targets are the Active body
// (exposure 1) and the field's Regidrago-line attackers on
// the bench (exposure 1/2 — the opponent still has to drag
// one out). The share is the threatened exposure over the
// total exposure; no targets, no share.
function threatenedShare(targets) {
  let total = 0, falls = 0;
  for (const t of targets) {
    total += t.exposure;
    if (t.threat && t.threat.state === 'falls') falls += t.exposure;
  }
  return total > 0 ? falls / total : 0;
}

// The distance from a board (observe() of my seat) to the
// winning shape: per declared item, how much of its weight is
// still missing. `present` is the board-only reading (the
// item fully stands), for behaviour counting.
export function becomingDistance(obs, roles) {
  const W = Object.fromEntries(GAME_SHAPE.items.map(i => [i.id, i.weight]));
  const self = obs.self;
  const field = [self.active, ...self.bench].filter(Boolean);
  const hand = self.hand.map(c => c.def);
  const trashDefs = self.trash.map(c => c.def);
  const reach = viaReachAnswers(obs, roles);
  const ctx = {
    hand,
    trashSupply: trashDefs.some(d => roles.isSupply(d)),
    handSupply: hand.some(d => roles.isSupply(d)),
    reachVstar: reach.vstar,
    reachSupply: reach.supply,
  };
  const live = obs.current === obs.you;
  const handEnergies = handEnergyDefs(hand);
  const cands = [];
  for (const pv of field) {
    if (BASE_REGI_DEFS.has(pv.def)) cands.push({ pv, miss: regiAttackMissing(pv, ctx), regi: true });
    else {
      const miss = printedAttackMissing(pv);
      if (miss !== null) cands.push({ pv, miss, regi: false });
    }
  }
  for (const c of cands) {
    c.attachSteps = attachStepShares(c.pv, ctx, handEnergies, c.regi);
    c.drawShare = drawShareOf(c.pv, ctx, c.regi);
  }
  cands.sort((a, b) => a.miss - b.miss);
  const missing = {}, present = {};
  // 今の攻撃手が立っている
  if (cands.length) {
    missing.attacker = W.attacker * cands[0].miss;
    present.attacker = cands[0].miss <= 0.001;
  } else {
    missing.attacker = W.attacker * (hand.includes('regidrago-v') ? 0.75 : 1);
    present.attacker = false;
  }
  // 次の攻撃手が育っている
  if (cands.length >= 2) {
    missing.nextAttacker = W.nextAttacker * cands[1].miss;
    present.nextAttacker = cands[1].miss <= 0.001;
  } else {
    missing.nextAttacker = W.nextAttacker * (hand.includes('regidrago-v') ? 0.8 : 1);
    present.nextAttacker = false;
  }
  // 借り先の厚み (借り手の体についたどうぐまで辿った合成)
  const bestBorrow = composedBestBorrow(field, trashDefs, roles,
    obs.opponent.active ? CARD_DEFS.get(obs.opponent.active.def) : null).total;
  present.borrowDepth = bestBorrow >= 200;
  missing.borrowDepth = W.borrowDepth * (1 - Math.min(1, bestBorrow / 250));
  // バトル場がその局面の姿どおり
  const act = self.active;
  const readyBody = cands.find(c => c.miss <= 0.001);
  if (readyBody) {
    present.front = !!act && cands.some(c => c.miss <= 0.001 && c.pv.inst === act.inst);
    missing.front = present.front ? 0 : W.front;
  } else if (!act) { present.front = false; missing.front = W.front; }
  else if (roles.frontBodies.has(act.def)) { present.front = true; missing.front = 0; }
  else if (!BASE_REGI_DEFS.has(act.def) && !roles.isSupply(act.def)) {
    // Mirror of the beings reader: a 2-prize body that is
    // neither an attacker candidate nor a front-seat body nor
    // supply (a support being) in front is fully off-shape.
    const actDef = CARD_DEFS.get(act.def);
    const actIsCand = cands.some(c => c.pv.inst === act.inst);
    present.front = false;
    missing.front = (!actIsCand && actDef && (actDef.prizes ?? 1) >= 2) ? W.front : W.front / 2;
  }
  else { present.front = false; missing.front = W.front; }
  // バトル場のポケモンが動ける
  if (!act) { present.unstick = false; missing.unstick = W.unstick; }
  else if (cands.some(c => c.miss <= 0.001 && c.pv.inst === act.inst)) { present.unstick = true; missing.unstick = 0; }
  else if (live && self.retreated) {
    // The retreat right is the player's, not the body's:
    // already retreated this turn, the Active cannot move
    // again however payable its cost is.
    present.unstick = false; missing.unstick = W.unstick;
  }
  else {
    const d = CARD_DEFS.get(act.def);
    const cost = d ? (d.retreat ?? 0) : 0;
    const free = cost === 0
      || (!!d && d.stage === 'basic' && field.some(p => p.def === 'latias-ex' && !abilityClosedByWorld(obs, p.def)));
    if (free) { present.unstick = true; missing.unstick = 0; }
    else {
      const units = act.energies.reduce((a, e) => a + (e === 'double-dragon-energy' ? 2 : 1), 0);
      missing.unstick = W.unstick * Math.max(0, cost - units) / cost;
      present.unstick = units >= cost;
    }
  }
  // サイドを取り切る形 (残りのサイドそのものが距離)
  missing.prize = W.prize * self.prizesCount;
  present.prize = self.prizesCount === 0;
  // 相手のバトル場を倒すところまで迫っている
  const oa = obs.opponent.active;
  if (oa && oa.hp > 0) {
    missing.oppProgress = W.oppProgress * ((oa.hp - oa.damage) / oa.hp);
    present.oppProgress = oa.damage >= oa.hp;
  } else { missing.oppProgress = 0; present.oppProgress = false; }
  // 相手に倒されない形 (サイクルC): バトル場と場の
  // レジドラゴが、相手の場の打てるワザで倒されうるか。
  {
    const oppBeings = readOpponentBeings(obs).beings;
    const targets = [];
    if (act) targets.push({ exposure: OPP_EXPOSURE.active, threat: threatAgainst(act, oppBeings, true) });
    for (const c of cands) {
      if (c.regi && (!act || c.pv.inst !== act.inst)) {
        targets.push({ exposure: OPP_EXPOSURE.benchRegi, threat: threatAgainst(c.pv, oppBeings, false) });
      }
    }
    const share = threatenedShare(targets);
    missing.threatened = W.threatened * share;
    present.threatened = targets.length > 0 && share === 0;
  }
  // 相手の次の番の手札からの動きを封じている (beings 側と
  // 同じ項目。読み替えの照合がずれないよう両方に置く)。
  // グッズ封じ (noItemsFromHand) は独立の項目 oppItemLocked
  // に分け、こちらの項目はそれ以外の封じを読む。
  present.oppLocked = (obs.opponent.locks || []).some(k => k !== ITEM_LOCK.kind);
  missing.oppLocked = present.oppLocked ? 0 : W.oppLocked;
  // グッズ封じ: 重さは宣言 (ITEM_LOCK) の辿り方で付ける。
  present.oppItemLocked = (obs.opponent.locks || []).includes(ITEM_LOCK.kind);
  missing.oppItemLocked = present.oppItemLocked ? 0
    : itemLockMissing({ locks: obs.opponent.locks, turn: obs.turn, oppBeings: readOpponentBeings(obs).beings });
  // 追加の番がある (beings 側と同じ項目)。
  present.extraTurn = !!obs.extraTurnPending;
  missing.extraTurn = present.extraTurn ? 0 : W.extraTurn;
  // レガシースターが残っている形 (beings 側と同じ項目。
  // 読み替えの照合がずれないよう両方に置く)。
  present.vstarRight = !self.vstarUsed;
  missing.vstarRight = present.vstarRight ? 0 : W.vstarRight;
  // 場が続く形 (サイクル27、beings 側と同じ項目。読み替えの
  // 照合がずれないよう両方に置く)。
  present.benchBehind = self.bench.length > 0;
  missing.benchBehind = present.benchBehind ? 0 : W.benchBehind;
  // 場が一度に崩れない形 (サイクル30、beings 側と同じ項目。
  // 読み替えの照合がずれないよう両方に置く)。
  {
    if (self.bench.length === 0) { present.benchDepth = false; missing.benchDepth = 0; }
    else if (self.bench.length >= 2) { present.benchDepth = true; missing.benchDepth = 0; }
    else {
      const oppBeings = readOpponentBeings(obs).beings;
      const benchFalls = threatAgainst(self.bench[0], oppBeings, false).state === 'falls';
      const actFalls = !!act && threatAgainst(act, oppBeings, true).state === 'falls';
      missing.benchDepth = benchFalls && actFalls ? W.benchDepth : benchFalls ? W.benchDepth * 0.5 : 0;
      present.benchDepth = missing.benchDepth === 0;
    }
  }
  // 山札を残す形
  missing.deckReserve = GAME_SHAPE.deckReserve.perCard
    * Math.max(0, GAME_SHAPE.deckReserve.floor - self.deckCount);
  present.deckReserve = self.deckCount > GAME_SHAPE.deckReserve.floor;
  // プレイヤーの権利 (手貼り権・決め手に使えるサポート権・
  // おつかいダッシュ権。beings 側と同じ項目 — 読み替えの
  // 照合がずれないよう両方に置く)
  const rights = rightsMissing(cands, {
    attach: live ? (self.energyAttached ? 'spent' : 'can') : 'notLive',
    supporter: live ? (self.supporterUsed ? 'spent' : 'can') : 'notLive',
    digSupporters: hand.filter(d => BASE_REFRESH_SUPPORTERS.has(d)).length,
    dash: !live || !self.active
      || !(CARD_DEFS.get(self.active.def)?.abilities || []).some(a => a.name === DASH_PRESENCE.ability)
      ? 'notLive'
      : (self.active.abilitiesUsed || []).includes(DASH_PRESENCE.ability) ? 'spent' : 'can',
  }, W);
  missing.attachRight = rights.attachRight;
  present.attachRight = rights.attachRightPresent;
  missing.supporterRight = rights.supporterRight;
  present.supporterRight = rights.supporterRightPresent;
  missing.dashRight = rights.dashRight;
  present.dashRight = rights.dashRightPresent;
  const total = Object.values(missing).reduce((a, b) => a + b, 0);
  return { total, missing, present };
}

// ---------- 読み替え (translation): 盤面 -> 存在の並び ----------
// The Be form (Ken, 2026-12-02): the policy never asks the raw
// board "can it pay? can it retreat?" — those questions are
// asked in exactly one place, here, where the board is
// translated into what each Pokémon IS right now:
//   技が打てるレジドラゴ / あと1つで技が打てるレジドラゴ /
//   育成中のレジドラゴ / 技が打てる攻撃手 / あと1つで技が
//   打てる攻撃手 / 育成中の攻撃手 / 逃げられる壁 /
//   逃げられない壁 / 場に出た供給役 / サポート役.
// Each being declares its own next becomings and what is
// still missing; the scoring below reads only beings, never
// the raw state.
//
// The player is a being too (Ken, 2026-12-02): the
// translation also derives the player's own state — this
// turn's hand-attach right, Supporter right and retreat
// right, and the game-long GX / VSTAR rights — from the
// turn state at every reading, in the same derive-don't-
// keep way. A body's retreat declaration folds the
// player's retreat right in: a body whose cost is payable
// still cannot retreat once the player has retreated this
// turn. Rights are live only on the player's own turn
// (the used-flags describe the current turn only then);
// the GX / VSTAR rights are game-long and always read.
//
// Places are held by the field side, never as a mark on
// the Pokémon (Ken, 2026-12-02): the Active spot and the
// bench are places, and a Pokémon is CONNECTED to a place.
// The translation returns the connections (places.active /
// places.bench); a being carries no position mark. This
// keeps an owner for "the Active spot holds exactly one"
// — the place side — instead of a flag every reader would
// have to re-ask and nobody would catch drifting. A
// retreat or a switch is a re-connection: the next reading
// simply derives the new connection, with no mark to
// update. What the Active spot's occupant IS as a front
// is likewise synthesized on the place side (places.
// frontKind), from the place × the being connected to it.
//
// No logical flags (Ken, 2026-12-02): a boolean is a fact
// whose owner was never decided, stuck onto whatever was
// nearest, and every reader re-asks it. So beings carry
// no boolean marks: a thing's state is its kind, a
// relation is a connection, a fact about a place lives on
// the place side. (The deck-role relations — front seat, supply
// — live in the roles dictionary and are read here, in
// the translation, when a kind or a place synthesis needs
// them; they are not copied onto beings.)
//
// Beings are DERIVED, never kept (Ken, 2026-12-02): nothing
// remembers events or updates a being incrementally. Every
// reading translates the current board from scratch, so
// anything that happened to the board — an energy stripped
// by the opponent, an attack's own cost discarding energy
// (トライフロスト), a retreat payment — is reflected in the
// next reading with no change-list to maintain anywhere.
// The cross-check that this translation never drifts from
// the board (including on boards right after an energy was
// stripped) is tests/crosscheck-beings.mjs.
//
// becomingDistance above is the pre-Be reader, kept only so
// the cross-check can hold the two readers against each
// other on real positions.

export function translateBoard(obs, roles, opts = {}) {
  const self = obs.self;
  const hand = self.hand.map(c => c.def);
  const trashDefs = self.trash.map(c => c.def);
  const reach = viaReachAnswers(obs, roles);
  const ctx = {
    hand,
    trashSupply: trashDefs.some(d => roles.isSupply(d)),
    handSupply: hand.some(d => roles.isSupply(d)),
    reachVstar: reach.vstar,
    reachSupply: reach.supply,
    // エネルギーの欠けへの届き方 (VIA_SEARCH)。opts.viaEnergy
    // === false で届き方を数えない読みに戻る (測り分け用)。
    reachEnergy: opts.viaEnergy === false ? false : reach.energy,
    // 攻撃手の立つ条件 (ATTACKER_STANDING): 自分のデッキの
    // 構成から導いた「払える見込み」。opts.payableCandidate
    // === false で条件を課さない読みに戻る (測り分け用)。
    canPay: (opts.payableCandidate === false || !roles.canEverPay)
      ? null : (def, atk) => roles.canEverPay(def, atk),
  };
  const live = obs.current === obs.you;
  const handEnergies = handEnergyDefs(hand);
  // ラティアスexの「スカイライン」は、場にいることではなく
  // 特性が開いていることで効く。世界の条件 (スタジアムの
  // レンズ) を通して読む — 雪道の下では閉じる。
  const latiasInPlay = [self.active, ...self.bench].filter(Boolean)
    .some(pv => pv.def === 'latias-ex' && !abilityClosedByWorld(obs, pv.def));

  // What one attacker body is, from its missing share and the
  // shape of what is missing. regi = the Regidrago line
  // (りゅうむそう reading); otherwise a printed attacker.
  function attackerBeing(pv, regi) {
    const miss = regi ? regiAttackMissing(pv, ctx) : printedAttackMissing(pv, ctx.canPay);
    if (miss === null) return null;
    const lacks = [];
    let lackKinds = 0, oneStep = true;
    if (regi) {
      const prog = costProgressFor(pv.energies, 'dragon', BECOME_RYUMU_COST);
      if (pv.def !== 'regidrago-vstar') {
        lackKinds++;
        const inHand = hand.includes('regidrago-vstar');
        if (!inHand) oneStep = false;
        lacks.push({ what: '進化', detail: inHand ? '進化先が手札にある' : '進化先が手札にない' });
      }
      if (prog < 3) {
        lackKinds++;
        if (3 - prog !== 1) oneStep = false;
        lacks.push({ what: 'エネルギー', count: 3 - prog });
      }
      if (!ctx.trashSupply) {
        lackKinds++;
        if (!ctx.handSupply) oneStep = false;
        lacks.push({ what: '借り先', detail: ctx.handSupply ? '供給役が手札にある' : '供給役が場のどこにもない' });
      }
    } else {
      const d = CARD_DEFS.get(pv.def);
      let bestShort = null;
      for (const a of d.attacks) {
        if ((a.damage || 0) < 150 || !Array.isArray(a.cost) || !a.cost.length) continue;
        const short = a.cost.length - costProgressFor(pv.energies, d.type, a.cost);
        if (bestShort === null || short < bestShort) bestShort = short;
      }
      if (bestShort > 0) {
        lackKinds = 1;
        oneStep = bestShort === 1;
        lacks.push({ what: 'エネルギー', count: bestShort });
      }
    }
    const tier = miss <= 0.001 ? 'ready' : (lackKinds === 1 && oneStep) ? 'oneAway' : 'growing';
    const kind = regi
      ? (tier === 'ready' ? 'readyRegi' : tier === 'oneAway' ? 'oneAwayRegi' : 'growingRegi')
      : (tier === 'ready' ? 'readyAttacker' : tier === 'oneAway' ? 'oneAwayAttacker' : 'growingAttacker');
    const label = tier === 'ready' ? `技が打てる${pv.name}`
      : tier === 'oneAway' ? `あと1つで技が打てる${pv.name}` : `育成中の${pv.name}`;
    const next = tier === 'ready' ? []
      : tier === 'oneAway' ? [regi ? 'readyRegi' : 'readyAttacker']
      : [regi ? 'oneAwayRegi' : 'oneAwayAttacker', regi ? 'readyRegi' : 'readyAttacker'];
    // The traces the player's rights follow: what one
    // hand attach of each energy in hand would remove from
    // this being's missing, and how much of the missing a
    // draw can reach.
    const attachSteps = attachStepShares(pv, ctx, handEnergies, regi);
    const drawShare = drawShareOf(pv, ctx, regi);
    return { kind, label, attackMissing: miss, lacks, next, attachSteps, drawShare };
  }

  function makeBeing(pv) {
    const d = CARD_DEFS.get(pv.def);
    // にげるの宣言: what this body is, retreat-wise. The
    // retreat right belongs to the player, not the body:
    // once the player has retreated this turn, no body can
    // retreat again, however payable its cost is.
    const cost = d ? (d.retreat ?? 0) : 0;
    const units = pv.energies.reduce((a, e) => a + (e === 'double-dragon-energy' ? 2 : 1), 0);
    const freeRetreat = cost === 0 || (!!d && d.stage === 'basic' && latiasInPlay);
    const rightSpent = live && self.retreated;
    const retreat = {
      cost, units,
      state: rightSpent ? 'spent' : (freeRetreat || units >= cost) ? 'can' : 'short',
      short: rightSpent ? cost : Math.max(0, cost - units),
    };
    let being;
    if (BASE_REGI_DEFS.has(pv.def)) {
      being = attackerBeing(pv, true);
    } else if (printedAttackMissing(pv, ctx.canPay) !== null) {
      being = attackerBeing(pv, false);
    } else if (roles.frontBodies && roles.frontBodies.has(pv.def)) {
      const can = retreat.state === 'can';
      const spent = retreat.state === 'spent';
      being = {
        kind: can ? 'frontFree' : 'frontStuck',
        label: can ? '逃げられる前の席の体' : '逃げられない前の席の体',
        attackMissing: null,
        lacks: can ? [] : spent ? [{ what: 'にげる権利', detail: 'このターンはもうにげた' }]
          : [{ what: 'にげるエネルギー', count: retreat.short }],
        next: can || spent ? [] : ['frontFree'],
      };
    } else if (roles.isSupply(pv.def)) {
      being = { kind: 'supplyOut', label: '場に出た供給役', attackMissing: null, lacks: [], next: [] };
    } else {
      being = { kind: 'support', label: 'サポート役', attackMissing: null, lacks: [], next: [] };
    }
    return {
      inst: pv.inst, def: pv.def, name: pv.name,
      hp: pv.hp, remain: pv.hp - pv.damage,
      prizes: d ? (d.prizes ?? 1) : 1,
      abilitiesUsed: pv.abilitiesUsed || [],
      // 居場所の申告のうち「訪れる体」かどうか (PLACES の
      // visitOnPlay)。居残りのコストの読みが使う。
      visit: roles.isVisit ? roles.isVisit(pv.def) : false,
      retreat,
      ...being,
    };
  }
  // 場所は場の側が持つ: the places and their connections.
  // A being is built the same wherever it stands; which
  // place it is connected to is the places' fact, not the
  // being's.
  const activeBeing = self.active ? makeBeing(self.active) : null;
  const benchBeings = self.bench.map(pv => makeBeing(pv));
  const beings = [activeBeing, ...benchBeings].filter(Boolean);
  // 相手側の読み (サイクルC): 相手の場も存在として読み、
  // 自分の各存在に「相手の場に倒されうるか」を宣言させる。
  // 読みは相手の場に見えている事実だけから作る (宣言は
  // src/relations.mjs の GAME_SHAPE の相手側の項目)。
  const opponent = readOpponentBeings(obs);
  const pvByInst = new Map([self.active, ...self.bench].filter(Boolean).map(pv => [pv.inst, pv]));
  for (const b of beings) {
    b.threat = threatAgainst(pvByInst.get(b.inst), opponent.beings, !!self.active && b.inst === self.active.inst);
  }
  // バトル場の合成: what the Active spot's occupant IS as
  // a front, synthesized from the place × the being
  // connected to it. The deck-role relations (front seat, supply)
  // are read here, once, for this synthesis.
  const anyReady = beings.some(b => b.attackMissing !== null && b.attackMissing <= 0.001);
  let frontKind;
  if (anyReady) {
    frontKind = (activeBeing && activeBeing.attackMissing !== null && activeBeing.attackMissing <= 0.001) ? 'ready' : 'blocked';
  } else if (!activeBeing) frontKind = 'empty';
  else if (roles.frontBodies && roles.frontBodies.has(activeBeing.def)) frontKind = 'front';
  else if (roles.isSupply(activeBeing.def)
    || activeBeing.kind === 'readyRegi' || activeBeing.kind === 'oneAwayRegi' || activeBeing.kind === 'growingRegi') frontKind = 'line';
  else if (activeBeing.kind === 'support' && activeBeing.prizes >= 2) frontKind = 'heavy';
  else frontKind = 'other';

  const bestBorrowComposed = composedBestBorrow(
    [self.active, ...self.bench].filter(Boolean), trashDefs, roles,
    obs.opponent.active ? CARD_DEFS.get(obs.opponent.active.def) : null);
  const bestBorrow = bestBorrowComposed.total;
  const oa = obs.opponent.active;
  return {
    beings,
    places: { active: activeBeing, bench: benchBeings, frontKind },
    hand: {
      // 掘る順序の決め手: hand-refresh dig supporters still
      // in hand (alpha's digOrder set; キバナ/アカマツ are
      // finishers themselves and never counted here).
      digSupporters: hand.filter(x => BASE_REFRESH_SUPPORTERS.has(x)).length,
      beings: [
        ...(hand.includes('regidrago-v') ? [{ is: '手札のレジドラゴV', def: 'regidrago-v' }] : []),
        ...(hand.includes('regidrago-vstar') ? [{ is: '手札のレジドラゴVSTAR', def: 'regidrago-vstar' }] : []),
        ...(ctx.handSupply ? [{ is: '手札の供給役' }] : []),
      ],
    },
    trash: { bestBorrow, bestBorrowParts: bestBorrowComposed.parts },
    opponentActive: (oa && oa.hp > 0)
      ? { inst: oa.inst, remainShare: (oa.hp - oa.damage) / oa.hp, damage: oa.damage, hp: oa.hp }
      : null,
    // 相手の存在の並びと、見えていない部分の答え。
    opponent,
    // 相手の次の番を覆う封じ (ワザで付けられたもの。封じの
    // 種類の並びそのものが事実で、印は持たない)。
    oppLocks: [...(obs.opponent.locks || [])],
    // 追加の番 (ワザの効果でもう1回自分の番を行う)。
    extraTurn: !!obs.extraTurnPending,
    // 全体のターン数 (公開情報)。グッズ封じの重さが
    // 「封じが覆う番の早さ」を辿るために使う。
    turn: obs.turn,
    prizes: self.prizesCount,
    deck: self.deckCount,
    // プレイヤー自身の存在: the player's own state,
    // derived from the turn state at this reading. This
    // turn's rights read 'can' / 'spent' only on my turn;
    // on the opponent's turn they read 'notLive' — the
    // state kind itself says whether the right is live,
    // so no separate live flag is held. The GX and VSTAR
    // rights are game-long.
    player: {
      attach: live ? (self.energyAttached ? 'spent' : 'can') : 'notLive',
      supporter: live ? (self.supporterUsed ? 'spent' : 'can') : 'notLive',
      retreat: live ? (self.retreated ? 'spent' : 'can') : 'notLive',
      gx: self.gxUsed ? 'spent' : 'can',
      vstar: self.vstarUsed ? 'spent' : 'can',
      // おつかいダッシュ権 (2026-12-05、ベータ型ループ
      // サイクル13で名づけた。宣言は src/relations.mjs の
      // DASH_PRESENCE): バトル場にその特性を持つ体がいる
      // 間だけ立つ、自分の番に1回の権利。権利そのものは
      // プレイヤーの状態として読む。
      // 「この番に使ったか」は、名前単位の番1回制限の記録
      // (エンジンが合法判定に使う、プレイヤー自身の公開
      // 記録) から読む。observe() はこの記録を出していない
      // (ポケモン単位の abilitiesUsed だけ) ので、状態を
      // 持つ呼び出し側が opts.dashUsed で渡す。渡されなけ
      // れば abilitiesUsed で代替する (ダッシュについては
      // 常に空になる — RESULTS.md の別枠の記録を参照)。
      dash: !live || !activeBeing
        || !(CARD_DEFS.get(activeBeing.def)?.abilities || []).some(a => a.name === DASH_PRESENCE.ability)
        ? 'notLive'
        : (typeof (opts && opts.dashUsed) === 'boolean'
          ? opts.dashUsed
          : (activeBeing.abilitiesUsed || []).includes(DASH_PRESENCE.ability)) ? 'spent' : 'can',
    },
  };
}

// The winning shape (GAME_SHAPE) read off beings only. No raw
// state, no card table, no cost matcher is touched here —
// what a thing is has already been declared by the
// translation above.
export function becomingDistanceFromBeings(tr, opts = {}) {
  const W = Object.fromEntries(GAME_SHAPE.items.map(i => [i.id, i.weight]));
  const missing = {}, present = {};
  const attackers = tr.beings.filter(b => b.attackMissing !== null)
    .sort((a, b) => a.attackMissing - b.attackMissing);
  // 「手札にレジドラゴVがいる」は、手札の存在の並びから
  // 読む (印として別に持たない)。
  const hasV = tr.hand.beings.some(b => b.def === 'regidrago-v');
  // 今の攻撃手が立っている
  if (attackers.length) {
    missing.attacker = W.attacker * attackers[0].attackMissing;
    present.attacker = attackers[0].attackMissing <= 0.001;
  } else {
    missing.attacker = W.attacker * (hasV ? 0.75 : 1);
    present.attacker = false;
  }
  // 次の攻撃手が育っている
  if (attackers.length >= 2) {
    missing.nextAttacker = W.nextAttacker * attackers[1].attackMissing;
    present.nextAttacker = attackers[1].attackMissing <= 0.001;
  } else {
    missing.nextAttacker = W.nextAttacker * (hasV ? 0.8 : 1);
    present.nextAttacker = false;
  }
  // 借り先の厚み
  present.borrowDepth = tr.trash.bestBorrow >= 200;
  missing.borrowDepth = W.borrowDepth * (1 - Math.min(1, tr.trash.bestBorrow / 250));
  // バトル場がその局面の姿どおり: the synthesis lives on
  // the place side (places.frontKind, made in the
  // translation from the place × the connected being);
  // here only the share of the weight is read off it.
  // 'heavy' is アルファのバトル場の読みの翻訳: a 2-prize
  // support body in front is fully off-shape (the first
  // beta run charged only half and such bodies camped in
  // the Active spot).
  const act = tr.places.active;
  const FRONT_SHARE = { ready: 0, front: 0, blocked: 1, empty: 1, line: 1, heavy: 1, other: 0.5 };
  missing.front = W.front * FRONT_SHARE[tr.places.frontKind];
  present.front = tr.places.frontKind === 'ready' || tr.places.frontKind === 'front';
  // バトル場のポケモンが動ける
  if (!act) { present.unstick = false; missing.unstick = W.unstick; }
  else if (act.attackMissing !== null && act.attackMissing <= 0.001) { present.unstick = true; missing.unstick = 0; }
  else if (act.retreat.state === 'can') { present.unstick = true; missing.unstick = 0; }
  else if (act.retreat.state === 'spent') {
    // The player has already retreated this turn: the
    // Active cannot move again, the full weight is missing.
    present.unstick = false; missing.unstick = W.unstick;
  }
  else {
    present.unstick = false;
    missing.unstick = W.unstick * act.retreat.short / act.retreat.cost;
  }
  // サイドを取り切る形
  missing.prize = W.prize * tr.prizes;
  present.prize = tr.prizes === 0;
  // 相手のバトル場を倒すところまで迫っている
  if (tr.opponentActive) {
    missing.oppProgress = W.oppProgress * tr.opponentActive.remainShare;
    present.oppProgress = tr.opponentActive.damage >= tr.opponentActive.hp;
  } else { missing.oppProgress = 0; present.oppProgress = false; }
  // 相手のベンチが倒されるところまで迫っている (2026-12-05、
  // ベータ型ループのサイクル3で名づけた): バトル場は上の
  // oppProgress が読むが、ベンチの体の倒れ具合はどの項目も
  // 読んでいなかった。そのためファントムダイブのダメカンの
  // のせ先は、倒し切る置き方 (あと数個で倒れる先) も含めて
  // 全部が同じ距離に評価され、配分の判断が沈黙していた
  // (数え上げでは配分411判断中156件が沈黙。倒せる先があった
  // 配分5件すべてで、ベータは無事な体に全てのせて気絶を
  // 取り逃がしていた)。読み方: ベンチの体の中で一番倒れる
  // のに近い体の残りHPを、ダメカン3回分 (180) の物差しで
  // 読む。残り180以下で効き始め、残りが減るほど満ちる。
  // 倒せばサイドに届くのは prize の項目が読む。
  {
    const bench = tr.opponent.beings.filter(b => !tr.opponentActive || b.inst !== tr.opponentActive.inst);
    let progress = 0;
    for (const b of bench) progress = Math.max(progress, Math.min(1, Math.max(0, (180 - b.remain) / 180)));
    missing.oppBenchSetup = W.oppBenchSetup * (1 - progress);
    present.oppBenchSetup = bench.some(b => b.remain <= 60);
  }
  // 相手に倒されない形 (サイクルC): 対象と重みの付け方は
  // 読み替え側の宣言どおり (バトル場はそのまま、ベンチの
  // レジドラゴは半分)。各存在の「倒されうるか」は読み替え
  // が相手の場から宣言済みで、ここでは数えるだけ。
  {
    const REGI_KINDS = new Set(['readyRegi', 'oneAwayRegi', 'growingRegi']);
    const targets = [];
    if (act) targets.push({ exposure: OPP_EXPOSURE.active, threat: act.threat });
    for (const b of tr.beings) {
      if (REGI_KINDS.has(b.kind) && (!act || b.inst !== act.inst)) {
        targets.push({ exposure: OPP_EXPOSURE.benchRegi, threat: b.threat });
      }
    }
    // 訪れる体の居残り (PLACES の visitOnPlay、2026-12-05
    // の棚卸し): 居残ることは引き受けたコストで、倒され
    // うる場面ではベンチのレジドラゴと同じ半分の重みで
    // 数える。opts.visitExposure === false で数えない読み
    // に戻る (測り分け用)。
    if (opts.visitExposure !== false) {
      for (const b of tr.beings) {
        if (b.visit && (!act || b.inst !== act.inst)) {
          targets.push({ exposure: OPP_EXPOSURE.benchRegi, threat: b.threat });
        }
      }
    }
    const share = threatenedShare(targets);
    missing.threatened = W.threatened * share;
    present.threatened = targets.length > 0 && share === 0;
  }
  // 相手の次の番の手札からの動きを封じている (分岐で確かめた
  // ドミネートエコーの価値: 封じは、ファントムダイブとの
  // ダメージの差 8.6 を上回る。重さ 30 は数字のまま)。
  // グッズ封じ (noItemsFromHand) は独立の項目に分け、
  // こちらの項目はそれ以外の封じを読む。
  present.oppLocked = tr.oppLocks.some(k => k !== ITEM_LOCK.kind);
  missing.oppLocked = present.oppLocked ? 0 : W.oppLocked;
  // グッズ封じ: 重さは宣言 (ITEM_LOCK) の辿り方で付ける
  // (覆う番の早さ × 相手の場の出来具合 × 天井30)。
  present.oppItemLocked = tr.oppLocks.includes(ITEM_LOCK.kind);
  missing.oppItemLocked = present.oppItemLocked ? 0
    : itemLockMissing({ locks: tr.oppLocks, turn: tr.turn, oppBeings: tr.opponent.beings });
  // 追加の番がある (分岐で確かめたタイムレスGXの価値:
  // 封じだけでは、追加の番のある場面188で封じのワザが
  // 選ばれて分岐で負けた。追加の番を封じより上に置く。
  // 重さ 60 は数字のまま)。
  present.extraTurn = tr.extraTurn;
  missing.extraTurn = present.extraTurn ? 0 : W.extraTurn;
  // レガシースターが残っている形 (資料パス6・ナツメ:
  // 基本は温存。残すこと自体が保険と圧と選択肢になる。
  // 権利の状態は読み替えが宣言済みで、ここでは数えるだけ)。
  present.vstarRight = tr.player.vstar !== 'spent';
  missing.vstarRight = present.vstarRight ? 0 : W.vstarRight;
  // 場が続く形 (サイクル27): バトル場が倒されても場が
  // 空かないよう、ベンチに体がいるか。場所は場の側が持つ
  // ので、読み替えのベンチの並びから読む。
  // opts.benchBehind === false で数えない読みに戻る
  // (測り分け用)。
  present.benchBehind = tr.places.bench.length > 0;
  missing.benchBehind = (present.benchBehind || opts.benchBehind === false) ? 0 : W.benchBehind;
  // 場が一度に崩れない形 (サイクル30): ベンチが1体のとき
  // だけ語る。その1体が倒されうる読みなら半分欠け、
  // バトル場も倒されうるなら全部欠ける (宣言は
  // src/relations.mjs の GAME_SHAPE の benchDepth)。
  // opts.benchDepth === false で数えない読みに戻る
  // (測り分け用)。
  {
    const bench = tr.places.bench;
    if (bench.length === 0) { present.benchDepth = false; missing.benchDepth = 0; }
    else if (bench.length >= 2) { present.benchDepth = true; missing.benchDepth = 0; }
    else {
      const benchFalls = !!bench[0].threat && bench[0].threat.state === 'falls';
      const actFalls = !!act && !!act.threat && act.threat.state === 'falls';
      missing.benchDepth = opts.benchDepth === false ? 0
        : benchFalls && actFalls ? W.benchDepth
        : benchFalls ? W.benchDepth * 0.5 : 0;
      present.benchDepth = missing.benchDepth === 0;
    }
  }
  // 山札を残す形
  missing.deckReserve = GAME_SHAPE.deckReserve.perCard
    * Math.max(0, GAME_SHAPE.deckReserve.floor - tr.deck);
  present.deckReserve = tr.deck > GAME_SHAPE.deckReserve.floor;
  // プレイヤーの権利 (手貼り権・決め手に使えるサポート権・
  // おつかいダッシュ権)
  const rights = rightsMissing(attackers, {
    attach: tr.player.attach,
    supporter: tr.player.supporter,
    digSupporters: tr.hand.digSupporters,
    dash: tr.player.dash,
  }, W);
  missing.attachRight = rights.attachRight;
  present.attachRight = rights.attachRightPresent;
  missing.supporterRight = rights.supporterRight;
  present.supporterRight = rights.supporterRightPresent;
  missing.dashRight = rights.dashRight;
  present.dashRight = rights.dashRightPresent;
  const total = [
    missing.attacker, missing.nextAttacker, missing.borrowDepth, missing.front,
    missing.unstick, missing.prize, missing.oppProgress, missing.oppBenchSetup, missing.deckReserve,
    missing.attachRight, missing.supporterRight, missing.dashRight, missing.threatened, missing.oppLocked,
    missing.oppItemLocked, missing.extraTurn, missing.vstarRight, missing.benchBehind, missing.benchDepth,
  ].reduce((a, b) => a + b, 0);
  return { total, missing, present };
}

// ============================================================
// この番に届く連なり — 盤面からの読み (アダプタ)
// (2026-12-08、申告は src/relations.mjs の ROUTE_CHAIN_USE、
// 道の申告と辿りは src/route-chains.mjs)
//
// 実際の盤面から、試作 (route-chains) の抽象入力を作る。
// 攻撃手は場のレジドラゴVSTAR (りゅうむそう [草草炎] が
// 欠けの物差し)。読むのはドライバーが正当に知りうる情報
// だけ: 自分の手札・トラッシュ・場、権利の残り、前の
// 相手の番に自分のポケモンがきぜつしたか (エンジン自身の
// 読み evalCondition)、山札に基本草が残っている可能性
// (山札の答え mayRemain)。レガシースターの送りで増える
// トラッシュの中身は知りえないので legacyMillBasics は
// 渡さない (回収の枝だけが立つ)。てんのさけびは運に
// 懸かる道なので canTenNoSakebi は false (駆動に使わない)。
// 戻り値: { attackers: [{inst, def, active, missing, trace,
// sit}], best } — best は「届く」連なりの中で、攻撃まで
// 届くもの → バトル場の攻撃手 → 手数の少ないもの、の順で
// 一番のもの。届く連なりが無ければ best は null。
// ============================================================
const ROUTE_COST_RYUMU = ['grass', 'grass', 'fire'];

export function basicEnergyTypeOf(def) {
  const d = CARD_DEFS.get(def);
  return d && d.kind === 'basicEnergy' ? d.energyType : null;
}

export function readRouteChainBoard(state, seat, roles, options) {
  if (!state || state.phase !== 'main') return null;
  const obs = observe(state, seat);
  const P = state.players[seat];
  const field = [obs.self.active, ...obs.self.bench].filter(Boolean);
  const vstars = field.filter(pv => pv.def === 'regidrago-vstar');
  if (!vstars.length) return null;
  let deckHasGrass = false;
  try { deckHasGrass = readZones(obs, deckTotalsFor(state, seat), roles).deck.mayRemain('basic-grass-energy'); } catch { /* 山札の答えが読めない場面では false */ }
  const handBasics = [], trashBasics = [];
  let handDde = 0, trashDde = 0;
  for (const c of obs.self.hand) {
    const t = basicEnergyTypeOf(c.def);
    if (t) handBasics.push(t);
    else if (c.def === 'double-dragon-energy') handDde++;
  }
  for (const c of obs.self.trash) {
    const t = basicEnergyTypeOf(c.def);
    if (t) trashBasics.push(t);
    else if (c.def === 'double-dragon-energy') trashDde++;
  }
  let knockedOutLastTurn = false;
  try { knockedOutLastTurn = evalCondition(state, seat, 'fx:condition.ownPokemonKOduringOppPrevTurn'); } catch { /* 読めない場面では false */ }
  // リーフィアVの特性がこの番まだ使えるか: 場にいて、合法手に
  // 特性が出ていること (合法手が手渡しされていない読みでは
  // 場にいることだけで読む)。
  const leafeonOnField = field.some(pv => pv.def === 'leafeon-v')
    && (!options || options.some(o => o.kind === 'useAbility' && o.ability === 'りょくかさいぼう'));
  // レガシースターがこの番ほんとうに使えるか: VSTARパワーの
  // 権利が残っていても、頂への雪道で特性が消えている場面では
  // 合法手に出ない。りょくかさいぼうと同じ作法で、合法手が
  // 手渡しされている読みでは合法手に出ていることで読む
  // (2026-12-10、種20200053 手数82 の実例で切り分け)。
  const legacyStarUsable = !options || options.some(o => o.kind === 'useAbility' && o.ability === 'レガシースター');
  const baseSit = {
    cost: ROUTE_COST_RYUMU,
    handBasics, handDde, deckHasGrass, trashBasics, trashDde,
    knockedOutLastTurn,
    rights: {
      attach: !P.energyAttached,
      supporter: !P.supporterUsed,
      vstar: !P.vstarUsed && P.deck.length > 0 && legacyStarUsable,
    },
    attackerIsDragon: true,
    canTenNoSakebi: false,
    kibanaInHand: obs.self.hand.some(c => c.def === 'raihan'),
    leafeonOnField,
    kiaiAvailable: obs.self.active?.def === 'squawkabilly-ex',
  };
  const attackers = vstars.map(pv => {
    const units = unitsFromEnergyDefs(pv.energies.map(d => CARD_DEFS.get(d)), 'dragon');
    const sit = { ...baseSit, attachedUnits: units, attackerInActive: obs.self.active?.inst === pv.inst };
    const trace = traceRouteChain(sit);
    return { inst: pv.inst, def: pv.def, active: sit.attackerInActive, missing: trace.missing, trace, sit };
  });
  // 「届く連なり」の対象は、欠けのある攻撃手だけ (既に完成
  // している攻撃手は連なりを必要としない — その攻撃手が
  // いると、欠けのある攻撃手の連なりが覆い隠されてしまう)。
  const complete = attackers.filter(a => a.trace.kind === '届く' && a.missing.length > 0);
  complete.sort((a, b) =>
    (b.trace.attackAfter - a.trace.attackAfter)
    || (b.active - a.active)
    || (a.trace.chain.length - b.trace.chain.length));
  return { attackers, best: complete[0] || null };
}

// 選んだ手が、連なりに入っている手かどうか (数え上げ用。
// ドライバーの駆動の判定とは別に、宣言の側の事実として
// 読む)。entry は readRouteChainBoard の attackers の要素。
export function routeStepMatches(option, state, entry) {
  if (!option || !entry) return false;
  const steps = entry.trace.chain;
  if (!steps.length) return option.kind === 'attack' && option.poke === entry.inst;
  return steps.some(st => {
    switch (st.route) {
      case 'attach-basic': {
        const t = basicEnergyTypeOf(state.cards[option.card]?.def);
        return option.kind === 'attachEnergy' && option.poke === entry.inst && !!t && entry.trace.missing.includes(t);
      }
      case 'attach-dde':
        return option.kind === 'attachEnergy' && option.poke === entry.inst
          && state.cards[option.card]?.def === 'double-dragon-energy';
      case 'kibana':
        return option.kind === 'playTrainer' && state.cards[option.card]?.def === 'raihan';
      case 'legacy-star':
        return option.kind === 'useAbility' && option.ability === 'レガシースター';
      case 'leafeon-ability':
        return option.kind === 'useAbility' && option.ability === 'りょくかさいぼう';
      case 'kiai-wo-ireru':
        return option.kind === 'attack' && option.attackName === 'きあいをいれる';
      default: return false;
    }
  });
}

// ============================================================
// 次の番に届く連なり (計画) — 盤面からの読み (アダプタ)
// (2026-12-10、申告は src/relations.mjs の ROUTE_PLAN_USE、
// 道の申告と辿りは src/cross-turn-chains.mjs の tracePlan、
// 設計メモ files/cross-turn-route-design.md)
//
// readRouteChainBoard の攻撃手の読み (sit) に、計画の辿りが
// 要る3点を足して tracePlan を辿る:
//   - attackerHp: 攻撃手の残りHP (場の公開情報)
//   - opponentThreatDamage: 相手のバトル場が払えるワザの
//     ダメージの最大 (readOpponentBeings の読み — 相手の場と
//     トラッシュは公開情報。自分のバトル場に対する合成
//     ダメージで読む)。壊れやすさの判定にだけ使う。
//   - canSwitchActive: この番にバトル場を引っ込める交代が
//     できるか (合法手のにげると、グズマ/プライム
//     キャッチャーの使用から読む)
//   - benchAttacker: バトル場の攻撃手に対する、ベンチの
//     予備のレジドラゴVSTAR (欠けの少ない方)
// 読むのはドライバーが正当に知りうる情報だけ (相手の
// 手札の中身・山札の順番は読まない。次の番の引きにも
// 依存させない — tracePlan の側の約束)。
// 戻り値: { attackers: [{...entry, plan, planTargetInst,
// planTargetMissing}], best } — best は「次の番に届く」
// 計画の中で、壊れにくいもの → バトル場の攻撃手 →
// 手数の少ないもの、の順で一番のもの。計画が無ければ
// best は null。rcPre に readRouteChainBoard の結果を
// 渡すと、その読みを使い回す (この番に届く連なりが
// ある場面では、計画は数えない)。
// ============================================================
export function readPlanBoard(state, seat, roles, options, rcPre = null) {
  const rc = rcPre || readRouteChainBoard(state, seat, roles, options);
  if (!rc) return null;
  if (rc.best) return { attackers: [], best: null, thisTurnChain: true };
  const obs = observe(state, seat);
  let threat = 0;
  try {
    const oppBeings = readOpponentBeings(obs);
    const oppActive = oppBeings.beings.find(b => b.inst === obs.opponent.active?.inst);
    if (oppActive) threat = Math.max(0, ...oppActive.attacks.map(a => {
      const v = a.damageVsActive && typeof a.damageVsActive === 'object' ? a.damageVsActive.total : a.damageVsActive;
      return Number.isFinite(v) ? v : (a.damage || 0);
    }));
  } catch { /* 相手の読みが立たない場面では脅威は 0 (壊れやすさは数えない側) */ }
  let canSwitchActive = false;
  if (options) {
    canSwitchActive = options.some(o => o.kind === 'retreat'
      || (o.kind === 'playTrainer' && (state.cards[o.card]?.def === 'guzma' || state.cards[o.card]?.def === 'prime-catcher')));
  }
  const views = new Map([obs.self.active, ...obs.self.bench].filter(Boolean).map(p => [p.inst, p]));
  const attackers = rc.attackers.map(entry => {
    const pv = views.get(entry.inst);
    const sit = {
      ...entry.sit,
      attackerHp: pv ? pv.hp - pv.damage : undefined,
      opponentThreatDamage: threat,
      canSwitchActive,
    };
    let reserve = null;
    if (entry.active) {
      reserve = rc.attackers.filter(a => !a.active && a.inst !== entry.inst)
        .sort((a, b) => a.missing.length - b.missing.length)[0] || null;
      if (reserve) {
        const rpv = views.get(reserve.inst);
        sit.benchAttacker = {
          attachedUnits: [...(reserve.sit.attachedUnits || [])],
          attackerIsDragon: true,
          hp: rpv ? rpv.hp - rpv.damage : undefined,
        };
      }
    }
    const plan = tracePlan(sit);
    const planTargetInst = plan.kind === '次の番に届く'
      ? (plan.plan.target === 'bench' && reserve ? reserve.inst : entry.inst) : null;
    const planTargetMissing = plan.kind === '次の番に届く'
      ? (plan.plan.target === 'bench' && reserve ? reserve.missing : plan.missing) : null;
    return { ...entry, planSit: sit, plan, planTargetInst, planTargetMissing };
  });
  const plans = attackers.filter(a => a.plan.kind === '次の番に届く' && a.missing.length > 0);
  plans.sort((a, b) =>
    ((a.plan.plan.fragility.fragile ? 1 : 0) - (b.plan.plan.fragility.fragile ? 1 : 0))
    || (b.active - a.active)
    || ((a.plan.plan.thisTurnSteps.length + a.plan.plan.nextTurnSteps.length)
      - (b.plan.plan.thisTurnSteps.length + b.plan.plan.nextTurnSteps.length)));
  return { attackers, best: plans[0] || null, thisTurnChain: false };
}

// 選んだ手が、計画の「この番に進める一手」に入っている手か
// どうか (数え上げ用。ドライバーの駆動の判定とは別に、
// 宣言の側の事実として読む)。entry は readPlanBoard の
// attackers の要素 (best)。
export function planStepMatches(option, state, entry) {
  if (!option || !entry || entry.plan?.kind !== '次の番に届く') return false;
  const steps = entry.plan.plan.thisTurnSteps;
  const target = entry.planTargetInst;
  const missing = entry.planTargetMissing || [];
  return steps.some(st => {
    switch (st.route) {
      case 'attach-basic': {
        const t = basicEnergyTypeOf(state.cards[option.card]?.def);
        return option.kind === 'attachEnergy' && option.poke === target && !!t && missing.includes(t);
      }
      case 'attach-dde':
        return option.kind === 'attachEnergy' && option.poke === target
          && state.cards[option.card]?.def === 'double-dragon-energy';
      case 'kibana':
        return option.kind === 'playTrainer' && state.cards[option.card]?.def === 'raihan';
      case 'legacy-star':
        return option.kind === 'useAbility' && option.ability === 'レガシースター';
      case 'leafeon-ability':
        return option.kind === 'useAbility' && option.ability === 'りょくかさいぼう';
      case 'kiai-wo-ireru':
        return option.kind === 'attack' && option.attackName === 'きあいをいれる';
      case 'switch-active':
        return (option.kind === 'retreat' && option.poke === target)
          || (option.kind === 'playTrainer' && (state.cards[option.card]?.def === 'guzma' || state.cards[option.card]?.def === 'prime-catcher'));
      default: return false;
    }
  });
}

// ============================================================
// バトル場を守る手 — 盤面からの読み (アダプタ)
// (2026-12-10、申告は src/relations.mjs の ACTIVE_GUARD_USE、
// 第1周の観戦レビュー「言葉がなかった」の塊2)
//
// バトル場の体が次の相手の番に倒される見込みかどうかを、
// 公開情報だけで読む:
//   - 脅威: 相手のバトル場が払えるワザの最大ダメージ
//     (readOpponentBeings の読み — 相手の場とトラッシュは
//     公開情報。自分のバトル場に対する合成ダメージ)。
//     相手のベンチの攻撃手は数えない (前に出る手段と
//     次の番の引きに依存する)。
//   - その体のワザでは相手のバトル場を倒せないこと:
//     自分のバトル場が払えるワザ (レジドラゴVSTAR は
//     りゅうむそうの借り先を含む) の最大ダメージが、
//     相手のバトル場の残りHPに届かない。
// 形が立つのは: バトル場の体がサイド2枚以上、脅威が
// 残りHP以上、その体では相手を倒せない、ベンチに下げる
// 先がいる、にげる手が合法手に残っている場面。
// 戻り値: 形が立てば { activeInst, activeDef, remain,
// threat, threatAttack, maxDamage, oppRemain }、
// 立たなければ null。
// ============================================================
export function readGuardBoard(state, seat, options) {
  const obs = observe(state, seat);
  const A = obs.self.active;
  if (!A) return null;
  const aDef = CARD_DEFS.get(A.def);
  if (!aDef || (aDef.prizes || 1) < 2) return null;
  if (!obs.self.bench.length) return null;
  if (!options || !options.some(o => o.kind === 'retreat')) return null;
  const oppA = obs.opponent.active;
  if (!oppA) return null;
  // 脅威 (相手のバトル場が払えるワザの最大ダメージ)
  const oppBeings = readOpponentBeings(obs);
  const oppActive = oppBeings.beings.find(b => b.inst === oppA.inst);
  if (!oppActive || !oppActive.attacks.length) return null;
  let threat = 0, threatAttack = null;
  for (const a of oppActive.attacks) {
    const v = a.damageVsActive && typeof a.damageVsActive === 'object' ? a.damageVsActive.total : a.damageVsActive;
    const dmg = Number.isFinite(v) ? v : (a.damage || 0);
    if (dmg > threat) { threat = dmg; threatAttack = a.name; }
  }
  const remain = A.hp - A.damage;
  if (!(threat > 0 && threat >= remain)) return null;
  // 自分のバトル場が払えるワザの最大ダメージ (相手の
  // バトル場に対して)。倒せるなら脅威は攻撃で消えるので
  // 守りは立たない。
  const d = CARD_DEFS.get(A.def);
  const oppActiveDef = CARD_DEFS.get(oppA.def);
  const us = unitsFromEnergyDefs((A.energies || []).map(e => CARD_DEFS.get(e)), d.type);
  let maxDamage = 0;
  for (const a of d.attacks || []) {
    if (a.gx && obs.self.gxUsed) continue;
    if (!matchCostUnits(us, a.cost || [])) continue;
    maxDamage = Math.max(maxDamage, composeAttackDamage(A, a, oppActiveDef).total);
  }
  if (A.def === 'regidrago-vstar' && matchCostUnits(us, BECOME_RYUMU_COST)) {
    for (const t of obs.self.trash) {
      const dd = CARD_DEFS.get(t.def);
      if (dd && dd.kind === 'pokemon' && dd.type === 'dragon') {
        for (const a of dd.attacks || []) {
          if (a.gx && obs.self.gxUsed) continue;
          maxDamage = Math.max(maxDamage, composeAttackDamage(A, a, oppActiveDef).total);
        }
      }
    }
  }
  const oppRemain = oppActive.remain;
  if (maxDamage >= oppRemain) return null;
  return {
    activeInst: A.inst, activeDef: A.def, remain, threat, threatAttack,
    maxDamage, oppRemain,
  };
}

// 選んだ手が、守りの手 (バトル場を引っ込めるにげる) か
// どうか (数え上げ用。宣言の側の事実として読む)。
export function guardStepMatches(option, state, reading) {
  if (!option || !reading) return false;
  return option.kind === 'retreat';
}

export function becomingPolicyAgent(variant = {}) {
  const SAMPLES = variant.samples ?? 3;
  const EPS = 1.5;
  const sampleRng = { a: (variant.seed ?? 246813579) | 0 };
  const roleCache = new Map(); // seat -> { ev, roles }
  const stats = { decisions: 0, silent: 0, attackTies: 0, multiAttackTies: 0, exceptions: 0, chainDrove: 0, chainSpoke: 0, useDrove: 0, chainLaterDrove: 0, useAvoided: 0, leadDrove: 0 };
  // サイクルB (2026-12-02): 供給側の鎖をベータに繋ぐ。
  // 繋ぎ方の形: 判断のたびに、まず鎖 (src/chain-prototype.mjs の
  // SUPPLY_CHAIN) を今の場面で辿る。鎖が全部成り立っている場面と、
  // 鎖が進める手を何も返さない場面では、従来どおり距離の物差しが
  // 決める。鎖が「一番手前の未成立のつながりを進める手」を返した
  // 場面では、その手の集まりの中だけで距離の物差しに選ばせる
  // (供給側の判断は鎖が駆動する)。鎖の側に点数は付けない — 鎖は
  // 手の集まりを決めるだけで、集まりの中の順番は距離の物差しが
  // 付け、点数を足して混ぜることはしない。
  // variant.chainDrive === false で繋ぐ前のベータに戻る。
  const chainDriveOn = variant.chainDrive !== false;
  // C-2 の棚卸し (2026-12-05) で足した読みの測り分け:
  // trOpts は読み替え (攻撃手の立つ条件)、distOpts は距離
  // (訪れる体の居残りの重み) へ渡す。どちらも既定で有効。
  // viaEnergy は既定で切る: 経由サーチのエネルギーの欠けは
  // 宣言としては残すが、凍結物差しでの切り分け (2026-12-05、
  // RESULTS.md の Phase 5) で、C-1 側の山札切れ負けを増やす
  // ことが分かったため、ベータの既定では辿らない。
  // variant.viaEnergy === true で明示的に有効にできる。
  const trOpts = { payableCandidate: variant.payableCandidate !== false, viaEnergy: variant.viaEnergy === true };
  const distOpts = { visitExposure: variant.visitExposure !== false, benchBehind: variant.benchBehind !== false, benchDepth: variant.benchDepth !== false };
  // サイクル31 (2026-12-07): りょくかさいぼうの申告に山札の
  // 答え (基本草が残っている可能性) を結ぶ。variant.leafDeck
  // === false で名づける前のベータに戻る (分岐検証用)。
  // サイクル32 (2026-12-07): 鎖の側に「草で払える枠が増える
  // 先があるときだけ進める」(variant.leafCover) を足し、
  // ドライバーの側にも使いどころの申告 (LEAFEON_ABILITY_USE、
  // variant.leafUse) を辿る行を足した。
  // サイクル41 (2026-12-07): 鎖のエネルギーのつながりに
  // 「トラッシュから取る選び」(レガシースターの取り戻し等)
  // を足した (variant.legacyTake)。
  // サイクル42 (2026-12-07): 鎖のエネルギーのつながりの
  // 手貼りの答えに「その1枚で払えるようになる進化した主力が
  // いる場面では、別の先への手貼りは進めない」を足した
  // (variant.completeFirst)。
  const chainOpts = { leafDeck: variant.leafDeck !== false, leafCover: variant.leafCover !== false, legacyTake: variant.legacyTake !== false, completeFirst: variant.completeFirst !== false, leafHandFirst: variant.leafHandFirst !== false, leafOrder: variant.leafOrder !== false, leafOneShort: variant.leafOneShort !== false };
  const FINISH_KINDS = new Set(['selectFinish', 'setupBenchDone', 'bonusDone', 'heavyPass']);

  function rolesFor(state, seat) {
    const ev = state.log.find(e => e.type === 'game.setup');
    if (!ev) return null;
    const hit = roleCache.get(seat);
    if (hit && hit.ev === ev) return hit.roles;
    const totals = new Map();
    for (const inst of ev.instances) if (inst.owner === seat) totals.set(inst.def, (totals.get(inst.def) || 0) + 1);
    const roles = openingRoles(totals);
    roleCache.set(seat, { ev, roles });
    return roles;
  }

  function cloneForEval(state) {
    return {
      ...state,
      log: [],
      rng: { a: state.rng.a },
      players: structuredClone(state.players),
      pokes: structuredClone(state.pokes),
      cards: state.cards,
      stack: [...state.stack],
      fxStack: structuredClone(state.fxStack),
      pending: state.pending ? structuredClone(state.pending) : null,
      mulliganBonus: state.mulliganBonus ? [...state.mulliganBonus] : state.mulliganBonus,
      turnOwners: { ...state.turnOwners },
    };
  }

  function sanitize(c, seat) {
    const P = c.players[seat];
    const nP = P.prizes.length;
    const pool = [...P.deck, ...P.prizes];
    shuffleInPlace(sampleRng, pool);
    P.prizes = pool.slice(0, nP);
    P.deck = pool.slice(nP);
    shuffleInPlace(sampleRng, c.players[1 - seat].deck);
    c.rng.a = Math.floor(rngNext(sampleRng) * 4294967296) | 0;
  }

  function settle(c, seat, roles) {
    for (let i = 0; i < 10; i++) {
      if (c.phase === 'over') return;
      const pd = c.pending;
      if (!pd || pd.seat !== seat) return;
      const opts = legalOptions(c);
      if (!opts.length) return;
      let bestOpt = null, bestD = Infinity;
      for (const o of opts) {
        const cc = cloneForEval(c);
        try { applyOption(cc, o.id); } catch { continue; }
        const d = becomingDistanceFromBeings(translateBoard(observe(cc, seat), roles, { ...trOpts, dashUsed: dashUsedNow(cc, seat) }), distOpts).total - (FINISH_KINDS.has(o.kind) ? 0.01 : 0);
        if (d < bestD - 1e-9) { bestD = d; bestOpt = o; }
      }
      if (!bestOpt) return;
      try { applyOption(c, bestOpt.id); } catch { return; }
    }
  }

  function evaluateOption(state, option, seat, roles) {
    const canSanitize = !state.pending || state.pending.kind === 'bonusDraw';
    const K = canSanitize ? SAMPLES : 1;
    let sum = 0;
    for (let s = 0; s < K; s++) {
      const c = cloneForEval(state);
      if (canSanitize) sanitize(c, seat);
      try { applyOption(c, option.id); } catch { return Infinity; }
      settle(c, seat, roles);
      sum += becomingDistanceFromBeings(translateBoard(observe(c, seat), roles, { ...trOpts, dashUsed: dashUsedNow(c, seat) }), distOpts).total;
    }
    return sum / K;
  }

  const agentFn = (state, options, seat) => {
    try {
      const roles = rolesFor(state, seat);
      if (!roles) return options[0];
      // 鎖を辿る (実物の場面で1回だけ。山札の答えは「残っている
      // 可能性」までで、中身は覗かない — 試作の読み方そのまま)。
      let chainIds = null;
      let chainBlockedBy = null;
      if (chainDriveOn && state.phase !== 'setup') {
        try {
          const res = traceChain(state, seat, roles, deckTotalsFor(state, seat), chainOpts);
          if (!res.goalMet && res.moves.length) {
            let moves = res.moves;
            // 山札を残す形との境目: 残りの山札が形の宣言の境目
            // (GAME_SHAPE.deckReserve.floor) 以下では、手札を
            // 入れ替える掘るサポートは鎖の駆動から外す。掘る手は
            // 鎖を「進めうる」だけで、山札が薄い場面で繰り返すと
            // 山札切れに直結する (サイクルBの最初の計測で、山札
            // 切れの負けが 54 件から 77 件に増えた)。外した結果、
            // 鎖が何も言わなくなれば距離の物差しが決める。
            if (state.players[seat].deck.length <= GAME_SHAPE.deckReserve.floor) {
              moves = moves.filter(m => !(m.kind === 'playTrainer'
                && BASE_REFRESH_SUPPORTERS.has(state.cards[m.card]?.def)));
            }
            if (moves.length) {
              chainIds = new Set(moves.map(m => m.id));
              stats.chainSpoke++;
            } else {
              // 申告同士の先後 (サイクル11): 鎖の答えが全部、
              // 山札を残す形の境目で外れた。
              chainBlockedBy = 'reserveOverChain';
            }
          }
          // 次の欠けへの答えを辿る (2026-12-05、ベータ型ループ
          // サイクル8で採用): 探す取りで、一番手前に届く取りが
          // 無いときは、鎖が申告する「後ろのつながりで最初に
          // 届くもの」への取りを駆動する。申告は鎖の側が持つ
          // (traceChain の laterMoves)。他の判断では辿らない
          // (一番手前の規律が優先する)。
          if (!chainIds && !res.goalMet && state.pending?.kind === 'selectCards'
            && state.pending.purpose === 'searchDeck' && res.laterMoves?.length) {
            chainIds = new Set(res.laterMoves.map(m => m.id));
            stats.chainSpoke++;
            stats.chainLaterDrove++;
          }
        } catch { chainIds = null; }
      }
      // 供給役をベンチに出さない (2026-12-05 採用、判断構造の物差し;
      // 同日、宣言を辿る形へ移行): 供給役の居場所はトラッシュだ —
      // という申告は存在の側が持つ (宣言は src/relations.mjs の
      // PLACES、entry は supplyTrash)。ここでは申告を辿るだけ:
      // ベンチに出す手について、出そうとする存在の申告した
      // 居場所を聞き、行き先が申告と矛盾するなら、その手は
      // 物差しにかける前の手の集まりに入らない。根拠は Kenさんの
      // 原則 (P19: 必要がない時はベンチに出さない) と、その実測
      // (C-2×ベータ 200戦で、ベンチに出た供給役173回のうち技を
      // 打ったのは12回だけ)。辿る経路は2つ: (a) 手札からの
      // playBasic、(b) 山札から直接ベンチに出る探す選び
      // (searchDeck で dest='bench')。例外は宣言の側に名前がある
      // 場面だけ: benchoutInsurance (ベンチが空で他に出せる
      // たねポケモンがないとき — 場切れ負けの回避) と
      // searchMinimum (供給役なしでは探す選びの最低枚数を
      // 満たせないとき)。セットアップの配置は対象外 (宣言の
      // scope)。採用時の計測: 未使用の体 2.30→1.77体/戦
      // (アルファは1.80)、供給役の未使用 153→40 (残りは
      // セットアップ配置の分)、物差し1600戦 49.8% (変更前
      // 48.9%、同種ペア)。variant.noSupplyBench === false で
      // 採用前のベータに戻る (残るスイッチはこれだけ)。
      // 移行前のドライバー側絞り込み (roles.isSupply を条件に
      // 使う形) は、合意の計測 (影の照合415判断・対象200件で
      // 不一致0、対戦の指紋72/72、物差し1600戦が移行前後で
      // 同数852勝) が済んだので外した。経緯は RESULTS.md の
      // 「居場所の宣言への移行」の節。
      let pool = options;
      if (variant.noSupplyBench !== false) {
        // 居場所の宣言を辿る: この手で場に出る存在が申告する
        // 居場所が、行き先 (ベンチ) と矛盾するかどうか。
        const benchContradicts = (o) => {
          if (o.card == null) return false;
          const e = traceDeclaredPlace(state.cards[o.card]?.def, roles);
          return !!e && e.contradicts.includes('bench');
        };
        if (state.phase === 'main' && !state.pending) {
          const basics = options.filter(o => o.kind === 'playBasic');
          const insuranceOnly = state.players[seat].bench.length === 0
            && basics.length > 0 && basics.every(benchContradicts);
          if (!insuranceOnly) pool = options.filter(o => !(o.kind === 'playBasic' && benchContradicts(o)));
        } else if (state.phase === 'setup') {
          // 用意の場面のベンチ配置にも居場所の申告を辿る
          // (2026-12-05、ベータ型ループ サイクル4で supplyTrash の
          // 範囲を広げ、visitOnPlay の用意専用の矛盾を足した)。
          // バトル場への配置 (setupActive) は対象外 — 前に立つ
          // 体が要るため。例外は場切れ保険だけ: ベンチが空で、
          // 出せるたね全部が矛盾するときは絞らない。
          const setupContradicts = (o) => {
            if (o.card == null) return false;
            // 用意の場面では、申告された居場所のどれか1つでも
            // ベンチと矛盾すれば、その配置は申告と矛盾する
            // (場面が読み方を決める — 訪れる体の申告は、登場時の
            // 特性が働かない用意の場面ではベンチと両立しない)。
            return traceDeclaredPlaces(state.cards[o.card]?.def, roles)
              .some(e => e.contradicts.includes('bench') || e.setupBenchContradicts);
          };
          const places = options.filter(o => o.kind === 'setupBench');
          const insuranceOnly = state.players[seat].bench.length === 0
            && places.length > 0 && places.every(setupContradicts);
          if (!insuranceOnly) pool = options.filter(o => !(o.kind === 'setupBench' && setupContradicts(o)));
        } else if (state.pending?.kind === 'selectCards' && state.pending.purpose === 'searchDeck' && state.pending.dest === 'bench') {
          const picks = options.filter(o => o.kind === 'selectPick');
          const okPicks = picks.filter(o => !benchContradicts(o));
          if (okPicks.length >= (state.pending.min ?? 0)) {
            pool = options.filter(o => !(o.kind === 'selectPick' && benchContradicts(o)));
          }
        }
        if (!pool.length) pool = options;
      }
      // 居場所の申告で手の集まりから外れた手を覚えておく
      // (申告同士の先後の記録のため — サイクル11)。
      const placeRemovedIds = new Set(options.filter(o => !pool.includes(o)).map(o => o.id));
      // 用意のバトル場に立つ体の申告を辿る (2026-12-05、
      // ベータ型ループ サイクル10で採用): 申告は存在の側が
      // 持つ (src/relations.mjs の SETUP_LEAD)。軸の系列も、
      // 前の席に入る体も選択肢に無いときだけ、前に立つ体を
      // 「取られるサイドが一番少ない体」に限る。どちらかが
      // ある場面は形の側の申告が決めるので、ここでは触らない。
      let leadDrove = false;
      if (state.pending?.kind === 'setupActive' && SETUP_LEAD) {
        const leadOpts = pool.filter(o => o.kind === 'setupActive');
        const hasRoleBody = leadOpts.some(o => {
          const def = state.cards[o.card]?.def;
          return def === 'regidrago-v' || (roles.frontBodies && roles.frontBodies.has(def));
        });
        if (!hasRoleBody && leadOpts.length > 1) {
          const prizeOf = (o) => CARD_DEFS.get(state.cards[o.card]?.def)?.prizes ?? 1;
          const minP = Math.min(...leadOpts.map(prizeOf));
          const narrowed = pool.filter(o => o.kind !== 'setupActive' || prizeOf(o) === minP);
          if (narrowed.length && narrowed.length < pool.length) {
            pool = narrowed;
            leadDrove = true;
          }
        }
      }
      // スタジアムの向きの申告を辿る (2026-12-05、ベータ型
      // ループ サイクル14で採用。宣言は src/relations.mjs の
      // STADIUM_FACING): パラレルシティを出すときの向きは、
      // 青面 (ベンチ上限) を相手に向ける。エンジンの選択肢
      // では「赤い面を自分に向ける (stadiumSideRed)」が
      // 青を相手に向ける手に当たる。
      let facingDrove = false;
      if (state.pending?.kind === 'stadiumSide' && STADIUM_FACING) {
        const narrowed = pool.filter(o => o.kind === 'stadiumSideRed');
        if (narrowed.length) {
          pool = narrowed;
          facingDrove = true;
          stats.facingDrove = (stats.facingDrove || 0) + 1;
        }
      }
      // ポケモンレンジャーの使いどころの申告を辿る
      // (2026-12-05、ベータ型ループ サイクル16で採用。宣言は
      // src/relations.mjs の RANGER_USE): 消せるワザの効果が
      // 場に無い場面では、レンジャーを出す手の集まりから
      // 外す (サポート権の空費いをしない)。
      let rangerHeld = false;
      if (RANGER_USE && state.phase === 'main' && !state.pending
        && pool.some(o => o.kind === 'playTrainer' && state.cards[o.card]?.def === RANGER_USE.card)
        && !erasableEffectExists(state)) {
        const narrowed = pool.filter(o => !(o.kind === 'playTrainer' && state.cards[o.card]?.def === RANGER_USE.card));
        if (narrowed.length) {
          pool = narrowed;
          rangerHeld = true;
          stats.rangerHeld = (stats.rangerHeld || 0) + 1;
        }
      }
      // りょくかさいぼうの使いどころの申告を辿る
      // (2026-12-07、ベータ型ループ サイクル32で採用。宣言は
      // src/relations.mjs の LEAFEON_ABILITY_USE): 山札が
      // 基本草エネルギーをまだ渡せる可能性が無い場面では、
      // 特性を使う手を集まりから外す (特性はつけずに番を
      // 終えるだけになる)。サイクル31の名づけは鎖の申告の
      // 中だけに届き、鎖が駆動しない判断では距離が特性を
      // 選び続けていた (サイクル32の分類: 「山札に無いこと
      // が分かる」空振り83回は全て鎖が駆動していない判断)。
      // 使いどころは特性一般の申告なので、鎖の外側でも辿る。
      let leafHeld = false;
      if (LEAFEON_ABILITY_USE && variant.leafUse !== false && state.phase === 'main' && !state.pending
        && pool.some(o => o.kind === 'useAbility' && o.ability === LEAFEON_ABILITY_USE.ability)) {
        try {
          const obsL = observe(state, seat);
          const zonesL = readZones(obsL, deckTotalsFor(state, seat), roles);
          if (!zonesL.deck.mayRemain(LEAFEON_ABILITY_USE.energy)) {
            const narrowed = pool.filter(o => !(o.kind === 'useAbility' && o.ability === LEAFEON_ABILITY_USE.ability));
            if (narrowed.length) {
              pool = narrowed;
              leafHeld = true;
              stats.leafHeld = (stats.leafHeld || 0) + 1;
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      // りょくかさいぼうの使いどころの申告の続きを辿る
      // (2026-12-07、ベータ型ループ サイクル46で採用。宣言は
      // src/relations.mjs の LEAFEON_ABILITY_USE の
      // ruleHandFirst): 手貼りでレジドラゴVSTARを完成させ
      // られる手が合法手にある場面では、特性を使う手を
      // 集まりから外す。特性は使うと番が終わるので、手貼り
      // で完成させればその番の攻撃が残る。鎖の側にも同じ
      // 条件を足してある (chain-prototype のエネルギーの
      // つながり、variant.leafHandFirst)。
      let leafHandHeld = false;
      if (LEAFEON_ABILITY_USE && variant.leafHandFirst !== false && state.phase === 'main' && !state.pending
        && pool.some(o => o.kind === 'useAbility' && o.ability === LEAFEON_ABILITY_USE.ability)) {
        try {
          const obsH = observe(state, seat);
          const pokesH = new Map([obsH.self.active, ...obsH.self.bench].filter(Boolean).map(p => [p.inst, p]));
          const payableH = (pv, extraDef) => {
            const es = extraDef ? [...pv.energies, extraDef] : pv.energies;
            const us = unitsFromEnergyDefs(es.map(d => CARD_DEFS.get(d)), 'dragon');
            return matchCostUnits(us, ['grass', 'grass', 'fire']);
          };
          const handCompletes = pool.some(o => {
            if (o.kind !== 'attachEnergy') return false;
            const t = pokesH.get(o.poke);
            return !!t && t.def === 'regidrago-vstar' && !payableH(t)
              && payableH(t, state.cards[o.card]?.def);
          });
          if (handCompletes) {
            const narrowed = pool.filter(o => !(o.kind === 'useAbility' && o.ability === LEAFEON_ABILITY_USE.ability));
            if (narrowed.length) {
              pool = narrowed;
              leafHandHeld = true;
              stats.leafHandHeld = (stats.leafHandHeld || 0) + 1;
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      // この番に届く連なりの使いどころの申告を辿る
      // (2026-12-08、設計メモ winning-route-vocabulary から
      // 組み込み。宣言は src/relations.mjs の ROUTE_CHAIN_USE、
      // 道の申告と辿りは src/route-chains.mjs、盤面の読みは
      // readRouteChainBoard): この番に攻撃手の欠けを
      // 埋め切る連なりがある場面では、連なりの最初の手を
      // 集まりに残す。連なりの最後が番を終える道の場面では、
      // その道より前の手だけをここで決める (最初の手が
      // 特性そのものの場面では辿らない — 特性の使いどころは
      // 従来の申告が決める)。攻撃まで届く連なりがある場面
      // では、この駆動は下の rulePass より先に立つ (申告の
      // 先後は ROUTE_CHAIN_USE に宣言してある)。
      // variant.routeChain === false で組み込み前のベータに
      // 戻る (分岐検証用)。
      let routeDrove = false;
      let routeChainReading = null;
      if (ROUTE_CHAIN_USE && variant.routeChain !== false && state.phase === 'main' && !state.pending) {
        try {
          routeChainReading = readRouteChainBoard(state, seat, roles, options);
          const best = routeChainReading?.best;
          const first = best?.trace.chain[0];
          if (best && first && first.route !== 'leafeon-ability' && first.route !== 'kiai-wo-ireru') {
            let narrowed = null;
            if (first.route === 'attach-basic') {
              narrowed = pool.filter(o => o.kind === 'attachEnergy' && o.poke === best.inst
                && !!basicEnergyTypeOf(state.cards[o.card]?.def)
                && best.trace.missing.includes(basicEnergyTypeOf(state.cards[o.card]?.def)));
            } else if (first.route === 'attach-dde') {
              narrowed = pool.filter(o => o.kind === 'attachEnergy' && o.poke === best.inst
                && state.cards[o.card]?.def === 'double-dragon-energy');
            } else if (first.route === 'kibana') {
              narrowed = pool.filter(o => o.kind === 'playTrainer' && state.cards[o.card]?.def === 'raihan');
            } else if (first.route === 'legacy-star') {
              narrowed = pool.filter(o => o.kind === 'useAbility' && o.ability === 'レガシースター');
            }
            if (narrowed && narrowed.length && narrowed.length < pool.length) {
              pool = narrowed;
              routeDrove = true;
              stats.routeDrove = (stats.routeDrove || 0) + 1;
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      // 次の番に届く連なり (計画) の使いどころの申告を辿る
      // (2026-12-10、設計メモ cross-turn-route-design から
      // 組み込み。宣言は src/relations.mjs の ROUTE_PLAN_USE、
      // 道の申告と辿りは src/cross-turn-chains.mjs の
      // tracePlan、盤面の読みは readPlanBoard): この番に
      // 届く連なりが無い場面で、計画 (次の番に届く連なり)
      // がある場面では、計画の「この番に進める一手」の
      // 最初の手を集まりに残す。計画同士の先後は tracePlan
      // の側で壊れにくい順に並んでいる (readPlanBoard の
      // best がその先頭)。計画の最初の一手が番を終える道
      // (りょくかさいぼう・きあいをいれる) の場面では
      // 辿らない — その手の使いどころは従来の申告が決める
      // (連なりの組み込みと同じ扱い)。
      // variant.plan === false で組み込み前のベータに戻る
      // (分岐検証用)。
      let planDrove = false;
      let planReading = null;
      if (ROUTE_PLAN_USE && variant.plan !== false && !routeDrove && state.phase === 'main' && !state.pending) {
        try {
          planReading = readPlanBoard(state, seat, roles, options, routeChainReading);
          const best = planReading?.best;
          const first = best?.plan.plan.thisTurnSteps[0];
          if (best && first && first.route !== 'leafeon-ability' && first.route !== 'kiai-wo-ireru') {
            const target = best.planTargetInst;
            const missing = best.planTargetMissing || [];
            let narrowed = null;
            if (first.route === 'attach-basic') {
              narrowed = pool.filter(o => o.kind === 'attachEnergy' && o.poke === target
                && !!basicEnergyTypeOf(state.cards[o.card]?.def)
                && missing.includes(basicEnergyTypeOf(state.cards[o.card]?.def)));
            } else if (first.route === 'attach-dde') {
              narrowed = pool.filter(o => o.kind === 'attachEnergy' && o.poke === target
                && state.cards[o.card]?.def === 'double-dragon-energy');
            } else if (first.route === 'kibana') {
              narrowed = pool.filter(o => o.kind === 'playTrainer' && state.cards[o.card]?.def === 'raihan');
            } else if (first.route === 'legacy-star') {
              narrowed = pool.filter(o => o.kind === 'useAbility' && o.ability === 'レガシースター');
            } else if (first.route === 'switch-active') {
              narrowed = pool.filter(o => (o.kind === 'retreat' && o.poke === target)
                || (o.kind === 'playTrainer' && (state.cards[o.card]?.def === 'guzma' || state.cards[o.card]?.def === 'prime-catcher')));
            }
            if (narrowed && narrowed.length && narrowed.length < pool.length) {
              pool = narrowed;
              planDrove = true;
              stats.planDrove = (stats.planDrove || 0) + 1;
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      // バトル場を守る手の申告を辿る (2026-12-10、ループ
      // 再開・第1周の観戦レビュー塊2から組み込み。宣言は
      // src/relations.mjs の ACTIVE_GUARD_USE、盤面の読みは
      // readGuardBoard): バトル場の体 (サイド2枚以上) が
      // 次の相手の番に倒される見込みで、その体のワザでは
      // 相手のバトル場を倒せない場面では、その体で攻撃する
      // 手と番を終える手を集まりから外す。用意は残るので、
      // 番の用意を済ませてから引っ込める形になる (にげる
      // だけに絞る形は、番の最初の判断で発動して用意を
      // 潰すことが分岐の確かめで分かったため取らない)。
      // 連なりと計画が先に立つ (そのどちらも駆動して
      // いない場面でだけ辿る)。
      // variant.guard === false で組み込み前のベータに戻る
      // (分岐検証用)。
      let guardDrove = false;
      if (ACTIVE_GUARD_USE && variant.guard !== false && !routeDrove && !planDrove && state.phase === 'main' && !state.pending) {
        try {
          const guard = readGuardBoard(state, seat, options);
          if (guard) {
            const narrowed = pool.filter(o => o.kind !== 'attack' && o.kind !== 'endTurn');
            if (narrowed.length && narrowed.length < pool.length) {
              pool = narrowed;
              guardDrove = true;
              stats.guardDrove = (stats.guardDrove || 0) + 1;
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      // りょくかさいぼうの使いどころの申告の続きを辿る
      // (2026-12-08、ベータ型ループ サイクル51で採用。宣言は
      // src/relations.mjs の LEAFEON_ABILITY_USE の rulePass):
      // その番に残っている手が番を終えるもの (番を終える・
      // この特性・レガシースター) だけの場面では、未完成の
      // レジドラゴの払える枠が特性の基本草で増える限り、
      // 特性を使う手だけを集まりに残す。何もせず番を終える
      // ことを選ばせない。山札が基本草を渡せる可能性が無い
      // 場面では、上の leafUse の絞り込みで特性自体が
      // 集まりから外れている。
      let leafPassDrove = false;
      if (LEAFEON_ABILITY_USE && variant.leafPass !== false && !routeDrove && !planDrove && state.phase === 'main' && !state.pending
        && pool.some(o => o.kind === 'useAbility' && o.ability === LEAFEON_ABILITY_USE.ability)) {
        try {
          const onlyEnders = pool.every(o => o.kind === 'endTurn'
            || (o.kind === 'useAbility' && (o.ability === LEAFEON_ABILITY_USE.ability || o.ability === 'レガシースター')));
          if (onlyEnders) {
            const obsP = observe(state, seat);
            const zonesP = readZones(obsP, deckTotalsFor(state, seat), roles);
            if (zonesP.deck.mayRemain(LEAFEON_ABILITY_USE.energy)) {
              const coveredP = (es) => {
                const us = unitsFromEnergyDefs(es.map(d => CARD_DEFS.get(d)), 'dragon');
                const used = new Array(us.length).fill(false);
                let m = 0;
                for (const c of ['grass', 'grass', 'fire']) {
                  let ix = us.findIndex((u, i2) => !used[i2] && u === c);
                  if (ix < 0) ix = us.findIndex((u, i2) => !used[i2] && u === '*');
                  if (ix < 0) continue;
                  used[ix] = true; m++;
                }
                return m;
              };
              const grows = [obsP.self.active, ...obsP.self.bench].filter(Boolean)
                .some(pv => (pv.def === 'regidrago-v' || pv.def === 'regidrago-vstar')
                  && coveredP(pv.energies) < 3
                  && coveredP([...pv.energies, 'basic-grass-energy']) > coveredP(pv.energies));
              if (grows) {
                const narrowed = pool.filter(o => o.kind === 'useAbility' && o.ability === LEAFEON_ABILITY_USE.ability);
                if (narrowed.length) {
                  pool = narrowed;
                  leafPassDrove = true;
                  stats.leafPassDrove = (stats.leafPassDrove || 0) + 1;
                }
              }
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      // りょくかさいぼうの使いどころの申告の順序を辿る
      // (2026-12-07、ベータ型ループ サイクル49で採用。宣言は
      // src/relations.mjs の LEAFEON_ABILITY_USE の
      // ruleOrder): 特性は使うと番が終わるので、その番の
      // 最後に使う手。番を終えない用意 (進化・手貼り・
      // グッズやサポート・ベンチに出す・どうぐ・にげる・
      // 他の特性) が合法手に残っている場面では、特性を使う
      // 手を集まりから外す。用意が済んだ後の判断では特性が
      // 集まりに戻る。鎖の側にも同じ条件を足してある
      // (chain-prototype のエネルギーのつながり、
      // variant.leafOrder)。
      let leafOrderHeld = false;
      if (LEAFEON_ABILITY_USE && variant.leafOrder !== false && state.phase === 'main' && !state.pending
        && pool.some(o => o.kind === 'useAbility' && o.ability === LEAFEON_ABILITY_USE.ability)) {
        // サイクル50 (2026-12-07) で名づけた使いどころ
        // (LEAFEON_ABILITY_USE の ruleOneShort): あと1単位で
        // 払えるレジドラゴVSTARがいて特性の基本草で完成する
        // 場面では、特性は順序の外 — この絞り込みはしない。
        // 手貼りで完成させられる場面は上の leafHandFirst の
        // 絞り込みが既に特性を外している。
        let oneShortScene = false;
        if (variant.leafOneShort !== false) {
          try {
            const obsO = observe(state, seat);
            const payableO = (pv, extraDef) => {
              const es = extraDef ? [...pv.energies, extraDef] : pv.energies;
              const us = unitsFromEnergyDefs(es.map(d => CARD_DEFS.get(d)), 'dragon');
              return matchCostUnits(us, ['grass', 'grass', 'fire']);
            };
            oneShortScene = [obsO.self.active, ...obsO.self.bench].filter(Boolean)
              .some(pv => pv.def === 'regidrago-vstar' && !payableO(pv) && payableO(pv, 'basic-grass-energy'));
          } catch { /* 申告が読めない場面では辿らない */ }
        }
        const PREP_KINDS = new Set(['evolve', 'attachEnergy', 'playTrainer', 'playPokemon', 'attachTool', 'retreat']);
        const hasPrep = !oneShortScene && pool.some(o => PREP_KINDS.has(o.kind)
          || (o.kind === 'useAbility' && o.ability !== LEAFEON_ABILITY_USE.ability));
        if (hasPrep) {
          const narrowed = pool.filter(o => !(o.kind === 'useAbility' && o.ability === LEAFEON_ABILITY_USE.ability));
          if (narrowed.length) {
            pool = narrowed;
            leafOrderHeld = true;
            stats.leafOrderHeld = (stats.leafOrderHeld || 0) + 1;
          }
        }
      }
      // 手札の使い道の申告を辿る (2026-12-05、ベータ型ループ
      // サイクル7で採用): コストの取りで、手札のカードが
      // 「もう使えない」と申告しているカードが選択肢にあるなら、
      // 払うのはそのカードからにする。申告は存在の側が持つ
      // (src/chain-prototype.mjs の HAND_USE_DECLARATIONS —
      // 手札という存在が、カード1枚ずつのこれからの使い道を
      // 申告する)。ここでは申告を辿るだけ。根拠はサイクル4の
      // 分類: コストの取りの沈黙場面では「手札のどのカードが、
      // もう要らないか」を言う語彙が無かった。
      // 例外: 鎖がこの取りに答えている場面 (chainIds がある)
      // では鎖が優先する (供給役をコストに払って借り先の
      // つながりを進める等、鎖の答えを上書きしない)。
      // 「今は使えない」の段は申告として宣言してあるが、盤面が
      // 変われば使い道が戻るので、この辿りでは使わない。
      let useDrove = false;
      if (state.pending?.kind === 'selectCards' && state.pending.purpose === 'playCost' && !chainIds) {
        try {
          const obsU = observe(state, seat);
          const usesU = declareHandUses(obsU, readZones(obsU, deckTotalsFor(state, seat), roles), state, seat);
          const deadIds = new Set(pool
            .filter(o => o.kind === 'selectPick' && usesU.get(o.card)?.grade === 'dead')
            .map(o => o.id));
          if (deadIds.size) {
            const narrowed = pool.filter(o => o.kind !== 'selectPick' || deadIds.has(o.id));
            if (narrowed.length && narrowed.length < pool.length) {
              pool = narrowed;
              useDrove = true;
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      // 戻す取りでも使い道の申告を辿る (2026-12-05、ベータ型
      // ループ サイクル9で採用): トラッシュから手札に戻す取り
      // では、申告は逆向きに働く — 「もう使えない」と申告された
      // 候補は、他に候補がある限り戻さない。根拠はサイクル9の
      // 分類: 戻す取り252場面のうち、期限切れのバトルVIPパスが
      // 候補にあった場面45、そのうちベータが実際にそれを
      // 戻していた場面7 (他に候補が無い場面は0)。鎖が答えて
      // いる取りは鎖が優先する (その取りは外さない)。
      let useAvoided = false;
      if (state.pending?.kind === 'selectCards' && state.pending.purpose === 'selectFromZone') {
        try {
          const obsU = observe(state, seat);
          const totalsU = deckTotalsFor(state, seat);
          const deadIds = new Set(pool
            .filter(o => o.kind === 'selectPick' && !(chainIds && chainIds.has(o.id))
              && declareCandidateUse(obsU, totalsU, state, seat, roles, { inst: o.card, def: state.cards[o.card]?.def })?.grade === 'dead')
            .map(o => o.id));
          if (deadIds.size) {
            const narrowed = pool.filter(o => o.kind !== 'selectPick' || !deadIds.has(o.id));
            const canStillPick = narrowed.some(o => o.kind === 'selectPick') || pool.some(o => o.kind === 'selectFinish');
            if (canStillPick && narrowed.length && narrowed.length < pool.length) {
              pool = narrowed;
              useAvoided = true;
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      // バトルサーチャーで取るサポートの使いどころの申告を辿る
      // (2026-12-07、ベータ型ループ サイクル47で採用。宣言は
      // src/relations.mjs の SEARCHER_PICK_USE): トラッシュから
      // サポートだけを取る選び (候補が全てサポートの取り) では、
      // その番に使う条件が満たされていないサポートを取る手を
      // 集まりから外す。使う条件はカード自身の印刷とエンジン
      // 自身の読みに合わせる (playableWhen と、対象ゾーンに
      // 必要なカードがあることの requires)。他の候補が残る
      // 場面だけに働く (取る手が何も残らない場面では辿らない)。
      let searcherPickHeld = false;
      if (SEARCHER_PICK_USE && variant.searcherPickUse !== false
        && state.pending?.kind === 'selectCards' && state.pending.purpose === 'selectFromZone'
        && state.pending.zone === 'trash' && (state.pending.dest || 'hand') === 'hand'
        && pool.some(o => o.kind === 'selectPick')) {
        try {
          const candDefs = (state.pending.candidates || []).map(c => state.cards[c]?.def).filter(Boolean);
          const allSupporters = candDefs.length > 0
            && candDefs.every(d => CARD_DEFS.get(d)?.kind === 'supporter');
          if (allSupporters) {
            const unusable = (o) => {
              if (o.kind !== 'selectPick') return false;
              const d = CARD_DEFS.get(state.cards[o.card]?.def);
              if (!d || d.kind !== 'supporter') return false;
              if (d.playableWhen?.fx && !evalCondition(state, seat, d.playableWhen.fx)) return true;
              if (d.requires?.fx === 'fx:condition.zoneHasCard' && d.requires.zone && d.requires.filter?.kind) {
                const zoneCards2 = state.players[seat][d.requires.zone === 'trash' ? 'trash' : d.requires.zone] || [];
                if (!zoneCards2.some(c => CARD_DEFS.get(state.cards[c]?.def)?.kind === d.requires.filter.kind)) return true;
              }
              return false;
            };
            if (pool.some(unusable)) {
              const narrowed = pool.filter(o => !unusable(o));
              const canStillPick = narrowed.some(o => o.kind === 'selectPick') || pool.some(o => o.kind === 'selectFinish');
              if (canStillPick && narrowed.length && narrowed.length < pool.length) {
                pool = narrowed;
                searcherPickHeld = true;
                stats.searcherPickHeld = (stats.searcherPickHeld || 0) + 1;
              }
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      // つける先の選びでも連なりを辿る (2026-12-08、
      // ROUTE_CHAIN_USE): キバナ・アカマツ・特性などで
      // エネルギーをつける先の選びでは、その1枚で完成する
      // レジドラゴVSTARが候補にいれば、その体への手だけを
      // 集まりに残す。鎖がこの選びに答えている場面でも、
      // 完成する体への手は鎖の答えと両立する範囲で残る
      // (集まりを完成する体への手に絞った上で、鎖の駆動は
      // その内側で働く)。
      let routeTargetDrove = false;
      if (ROUTE_CHAIN_USE && variant.routeChain !== false
        && state.pending?.kind === 'selectPoke' && state.pending.purpose === 'attachTarget') {
        try {
          const cardsT = state.pending.attachCards || (state.pending.attachCard ? [state.pending.attachCard] : []);
          const energyDefT = cardsT.length ? state.cards[cardsT[0]]?.def : null;
          if (energyDefT) {
            const obsT = observe(state, seat);
            const viewsT = new Map([obsT.self.active, ...obsT.self.bench].filter(Boolean).map(p => [p.inst, p]));
            const payableT = (pv, extraDef) => {
              const es = extraDef ? [...pv.energies, extraDef] : pv.energies;
              const us = unitsFromEnergyDefs(es.map(d => CARD_DEFS.get(d)), 'dragon');
              return matchCostUnits(us, ROUTE_COST_RYUMU);
            };
            const completing = pool.filter(o => {
              if (o.kind !== 'selectPick') return false;
              const pv = viewsT.get(o.poke);
              return !!pv && pv.def === 'regidrago-vstar' && !payableT(pv) && payableT(pv, energyDefT);
            });
            if (completing.length && completing.length < pool.length) {
              pool = completing;
              routeTargetDrove = true;
              stats.routeTargetDrove = (stats.routeTargetDrove || 0) + 1;
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      // つける先の選びでも計画を辿る (2026-12-10、
      // ROUTE_PLAN_USE): この番に届く連なりが無く (上の
      // routeTargetDrove が立たなかった場面)、計画の
      // 攻撃手が候補にいて、つけるエネルギーがその体の
      // 欠けに合う場面では、計画の攻撃手への手だけを
      // 集まりに残す (付け先の先取り — 設計メモ §3)。
      let planTargetDrove = false;
      if (ROUTE_PLAN_USE && variant.plan !== false && !routeTargetDrove
        && state.pending?.kind === 'selectPoke' && state.pending.purpose === 'attachTarget') {
        try {
          const cardsPT = state.pending.attachCards || (state.pending.attachCard ? [state.pending.attachCard] : []);
          const energyDefPT = cardsPT.length ? state.cards[cardsPT[0]]?.def : null;
          if (energyDefPT) {
            const rpPT = readPlanBoard(state, seat, roles, options);
            const bestPT = rpPT?.best;
            if (bestPT) {
              const tPT = basicEnergyTypeOf(energyDefPT);
              const serves = energyDefPT === 'double-dragon-energy' || (!!tPT && (bestPT.planTargetMissing || []).includes(tPT));
              if (serves) {
                const narrowed = pool.filter(o => o.kind === 'selectPick' && o.poke === bestPT.planTargetInst);
                if (narrowed.length && narrowed.length < pool.length) {
                  pool = narrowed;
                  planTargetDrove = true;
                  stats.planTargetDrove = (stats.planTargetDrove || 0) + 1;
                }
              }
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      // レガシースターの取り戻しでも連なりを辿る
      // (2026-12-08、ROUTE_CHAIN_USE): トラッシュから手札に
      // 戻す選びで、候補にサポート以外のカードが混ざって
      // いる場面 (= バトルサーチャーの選びではない) では、
      // 戻したエネルギーで連なりが届くようになる取りを
      // 優先する。既に選んだ分で連なりが届いている場面
      // では辿らない。
      let routePickDrove = false;
      if (ROUTE_CHAIN_USE && variant.routeChain !== false
        && state.pending?.kind === 'selectCards' && state.pending.purpose === 'selectFromZone'
        && state.pending.zone === 'trash' && (state.pending.dest || 'hand') === 'hand') {
        try {
          const candDefsP = (state.pending.candidates || []).map(c => state.cards[c]?.def).filter(Boolean);
          const notSearcher = candDefsP.some(d => CARD_DEFS.get(d)?.kind !== 'supporter');
          if (notSearcher) {
            const rcP = readRouteChainBoard(state, seat, roles, options);
            const targetP = (rcP?.attackers || [])
              .filter(a => a.trace.kind !== '届く')
              .sort((a, b) => a.missing.length - b.missing.length || (b.active - a.active))[0];
            if (targetP) {
              const chosenDefsP = (state.pending.chosen || []).map(c => state.cards[c]?.def).filter(Boolean);
              const testTrace = (extraDefs) => {
                const sit = {
                  ...targetP.sit,
                  handBasics: [...targetP.sit.handBasics],
                  trashBasics: [...targetP.sit.trashBasics],
                  rights: { ...targetP.sit.rights, vstar: false },
                };
                for (const d of extraDefs) {
                  const t = basicEnergyTypeOf(d);
                  if (t) {
                    sit.handBasics.push(t);
                    const ix = sit.trashBasics.indexOf(t);
                    if (ix >= 0) sit.trashBasics.splice(ix, 1);
                  } else if (d === 'double-dragon-energy') sit.handDde += 1;
                }
                return traceRouteChain(sit);
              };
              if (testTrace(chosenDefsP).kind !== '届く') {
                const completingPicks = pool.filter(o => {
                  if (o.kind !== 'selectPick') return false;
                  const d = state.cards[o.card]?.def;
                  if (!basicEnergyTypeOf(d) && d !== 'double-dragon-energy') return false;
                  return testTrace([...chosenDefsP, d]).kind === '届く';
                });
                if (completingPicks.length) {
                  pool = completingPicks;
                  routePickDrove = true;
                  stats.routePickDrove = (stats.routePickDrove || 0) + 1;
                }
              }
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      // レガシースターの取り戻しでも計画を辿る
      // (2026-12-10、ROUTE_PLAN_USE): この番に届く連なりが
      // 戻す取りでは立たない場面 (上の routePickDrove が
      // 立たなかった場面) では、戻したエネルギーで次の番に
      // 届く連なり (計画) が立つ取りを優先する。既に選んだ
      // 分で計画が立っている場面では辿らない。
      let planPickDrove = false;
      if (ROUTE_PLAN_USE && variant.plan !== false && !routePickDrove
        && state.pending?.kind === 'selectCards' && state.pending.purpose === 'selectFromZone'
        && state.pending.zone === 'trash' && (state.pending.dest || 'hand') === 'hand') {
        try {
          const candDefsPP = (state.pending.candidates || []).map(c => state.cards[c]?.def).filter(Boolean);
          const notSearcherPP = candDefsPP.some(d => CARD_DEFS.get(d)?.kind !== 'supporter');
          if (notSearcherPP) {
            const rpPP = readPlanBoard(state, seat, roles, options);
            const entriesPP = (rpPP?.attackers || []).filter(a => a.planSit);
            if (entriesPP.length) {
              const chosenDefsPP = (state.pending.chosen || []).map(c => state.cards[c]?.def).filter(Boolean);
              const testPlan = (entry, extraDefs) => {
                const sit = {
                  ...entry.planSit,
                  handBasics: [...entry.planSit.handBasics],
                  trashBasics: [...entry.planSit.trashBasics],
                  handDde: entry.planSit.handDde || 0,
                  trashDde: entry.planSit.trashDde || 0,
                  rights: { ...entry.planSit.rights, vstar: false },
                };
                for (const d of extraDefs) {
                  const t = basicEnergyTypeOf(d);
                  if (t) {
                    sit.handBasics.push(t);
                    const ix = sit.trashBasics.indexOf(t);
                    if (ix >= 0) sit.trashBasics.splice(ix, 1);
                  } else if (d === 'double-dragon-energy') { sit.handDde += 1; if (sit.trashDde > 0) sit.trashDde -= 1; }
                }
                return tracePlan(sit);
              };
              const planStands = (extraDefs) => entriesPP.some(e => testPlan(e, extraDefs).kind !== '届かない');
              if (!planStands(chosenDefsPP)) {
                const planPicks = pool.filter(o => {
                  if (o.kind !== 'selectPick') return false;
                  const d = state.cards[o.card]?.def;
                  if (!basicEnergyTypeOf(d) && d !== 'double-dragon-energy') return false;
                  return planStands([...chosenDefsPP, d]);
                });
                if (planPicks.length) {
                  pool = planPicks;
                  planPickDrove = true;
                  stats.planPickDrove = (stats.planPickDrove || 0) + 1;
                }
              }
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      // キバナでつけるエネルギーの選びでも連なりを辿る
      // (2026-12-08、ROUTE_CHAIN_USE): トラッシュの基本
      // エネルギーからつける1枚を選ぶ場面では、攻撃手の
      // 欠けに合うタイプを優先する。
      let routeKibanaPickDrove = false;
      if (ROUTE_CHAIN_USE && variant.routeChain !== false
        && state.pending?.kind === 'selectCards' && state.pending.purpose === 'attachFromTrash') {
        try {
          const rcK = readRouteChainBoard(state, seat, roles, options);
          const targetK = (rcK?.attackers || [])
            .filter(a => a.missing.length)
            .sort((a, b) => a.missing.length - b.missing.length || (b.active - a.active))[0];
          if (targetK) {
            const matching = pool.filter(o => o.kind === 'selectPick'
              && !!basicEnergyTypeOf(state.cards[o.card]?.def)
              && targetK.missing.includes(basicEnergyTypeOf(state.cards[o.card]?.def)));
            if (matching.length && matching.length < pool.length) {
              pool = matching;
              routeKibanaPickDrove = true;
              stats.routeKibanaPickDrove = (stats.routeKibanaPickDrove || 0) + 1;
            }
          }
        } catch { /* 申告が読めない場面では辿らない */ }
      }
      const scored = pool.map(o => ({ o, d: evaluateOption(state, o, seat, roles) }));
      const bestD = Math.min(...scored.map(s => s.d));
      if (!Number.isFinite(bestD)) return options[0];
      let tied = scored.filter(s => s.d <= bestD + EPS);
      let drove = false;
      if (chainIds) {
        const chainPool = scored.filter(s => chainIds.has(s.o.id));
        if (chainPool.length) {
          const bestChainD = Math.min(...chainPool.map(s => s.d));
          tied = chainPool.filter(s => s.d <= bestChainD + EPS);
          drove = true;
        } else if ([...chainIds].every(id => placeRemovedIds.has(id))) {
          // 申告同士の先後 (サイクル11): 鎖の答えが全部、
          // 居場所の申告で手の集まりから外れていた。
          chainBlockedBy = 'placeOverChain';
        }
      }
      stats.decisions++;
      if (drove) stats.chainDrove++;
      if (useDrove) stats.useDrove++;
      if (useAvoided) stats.useAvoided++;
      if (leadDrove) stats.leadDrove++;
      const cur = becomingDistanceFromBeings(translateBoard(observe(state, seat), roles, { ...trOpts, dashUsed: dashUsedNow(state, seat) }), distOpts).total;
      // 沈黙は「物差しが何も言わず、鎖も何も言わなかった場面」
      // だけを数える。鎖が駆動した判断は沈黙ではない。
      const isSilent = !drove && bestD >= cur - EPS && scored.every(s => s.d <= cur + EPS);
      if (isSilent) stats.silent++;
      const tiedAttacks = tied.filter(s => s.o.kind === 'attack');
      const chosen = tiedAttacks[0]
        || tied.find(s => s.o.kind !== 'endTurn')
        || tied[0];
      if (chosen.o.kind === 'attack' && tied.some(s => s.o.kind !== 'attack')) {
        stats.attackTies++;
        if (tiedAttacks.length >= 2) stats.multiAttackTies++;
      }
      // おつかいダッシュの先後 (サイクル13、宣言は
      // src/relations.mjs の DASH_PRESENCE.precedence):
      // 番を終える手が選ばれた場面で、ダッシュの権利が
      // まだ使えて山札に余りがあれば、そちらを先に使う。
      // 番を終える手には、使ったあと番が終わる特性
      // (定義に endsTurn を持つもの) も含む。
      let finalChoice = chosen.o;
      let dashDrove = false;
      const chosenEndsTurn = finalChoice.kind === 'attack' || finalChoice.kind === 'endTurn'
        || (finalChoice.kind === 'useAbility' && (() => {
          const pk = state.pokes[finalChoice.poke];
          if (!pk) return false;
          const d = CARD_DEFS.get(state.cards[pk.stack[pk.stack.length - 1]].def);
          return (d?.abilities || []).some(a => a.name === finalChoice.ability && a.endsTurn);
        })());
      // バトル場の体が替わる手 (にげる・グズマ) も、替わった
      // 時点で権利が消える点では番を終える手と同じ (サイクル
      // 15で先後の申告を拡張)。
      const chosenChangesActive = finalChoice.kind === 'retreat'
        || (finalChoice.kind === 'playTrainer' && state.cards[finalChoice.card]?.def === 'guzma');
      if ((chosenEndsTurn || chosenChangesActive) && !dashUsedNow(state, seat)) {
        const dashOpt = options.find(o => o.kind === 'useAbility' && o.ability === DASH_PRESENCE.ability);
        const deckCount = state.players[seat].deck.length;
        if (dashOpt && deckCount > GAME_SHAPE.deckReserve.floor) {
          finalChoice = dashOpt;
          dashDrove = true;
          stats.dashDrove = (stats.dashDrove || 0) + 1;
        }
      }
      // 段2の数え上げ用の読み出し口 (振る舞いは変えない):
      // この判断で「進められる」と答えた手の集まりと、選んだ手。
      agentFn.lastDecision = { tied: tied.map(s => s.o.id), chosen: finalChoice.id, drove, silent: isSilent, useDrove, useAvoided, leadDrove, chainBlockedBy, dashDrove, facingDrove, rangerHeld, leafHeld,
        routeChain: routeChainReading ? {
          exists: !!routeChainReading.best,
          kind: routeChainReading.best ? routeChainReading.best.trace.kind : null,
          attackAfter: routeChainReading.best ? routeChainReading.best.trace.attackAfter : null,
          firstRoute: routeChainReading.best?.trace.chain[0]?.route || null,
          chosenInChain: routeChainReading.best ? routeStepMatches(finalChoice, state, routeChainReading.best) : false,
          drove: routeDrove,
        } : null,
        plan: planReading ? {
          exists: !!planReading.best,
          fragile: planReading.best ? planReading.best.plan.plan.fragility.fragile : null,
          firstRoute: planReading.best?.plan.plan.thisTurnSteps[0]?.route || null,
          chosenAdvances: planReading.best ? planStepMatches(finalChoice, state, planReading.best) : false,
          drove: planDrove,
        } : null };
      return finalChoice;
    } catch {
      stats.exceptions++;
      return options[0];
    }
  };
  agentFn.stats = stats;
  return agentFn;
}

// The expert-behaviour revision of the base policy (see the
// expertRev flag comment inside basePolicyAgent): the same score
// sheet with the four materials-sourced rows on. The pre-revision
// base stays reproducible as basePolicyAgent({}).
export function expertPolicyAgent(variant = {}) {
  return basePolicyAgent({ ...variant, expertRev: true });
}

export function runGame({ seed = 1, agents = [randomAgent({ a: 1000 }), randomAgent({ a: 2000 })], maxSteps = 4000, checkEveryStep = true } = {}) {
  const state = createGame(deckJson, deckJson, seed);
  let steps = 0;
  const violations = [];
  while (state.phase !== 'over' && steps < maxSteps) {
    const options = legalOptions(state);
    if (!options.length) { violations.push(`no legal options at step ${steps} (pending=${JSON.stringify(state.pending)})`); break; }
    const seat = state.pending ? state.pending.seat : state.current;
    const choice = agents[seat](state, options, seat);
    applyOption(state, choice.id);
    steps++;
    if (checkEveryStep) {
      const v = checkInvariants(state);
      if (v.length) { violations.push(`step ${steps}: ${v.join('; ')}`); break; }
    }
  }
  const finished = state.phase === 'over';
  let replayDiffs = null;
  try {
    replayDiffs = diffProjections(projectState(state), replayLog(state.log));
  } catch (e) {
    replayDiffs = ['replay threw: ' + e.message];
  }
  return {
    seed, finished, winner: state.winner, winReason: state.winReason,
    steps, turns: state.turnCount, violations, replayDiffs,
    events: state.log.length,
  };
}

if (typeof process !== 'undefined' && process.argv?.[1] && import.meta.url === `file://${process.argv[1]}`) {
  const mode = process.argv[2] || 'random';
  const agents = mode === 'heuristic' ? [heuristicAgent(), heuristicAgent()] : undefined;
  const r = runGame({ seed: Number(process.argv[3] || 1), agents });
  console.log(JSON.stringify(r, null, 1));
}
