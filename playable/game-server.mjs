// Playable-match session layer for the Extra engine (human vs CPU).
//
//   seat 0 = human, seat 1 = CPU — BOTH seats pick a deck from DECK_LIST
//   below ('c1' = C-1 コンプレッサー型, 'c2' = C-2 VIPパス型,
//   'video' = 動画のレジドラゴVSTAR型（トレカキャンプエクストラch）,
//   'reshiram' = レシラムドラゴ型（ツワブキ杯2026本戦 優勝・準優勝）,
//   'training' = 訓練デッキ（コライドンex型）; defaults
//   human 'c1', CPU 'c2'). Picking the same deck on both seats is a
//   mirror match. Adding a deck later is a data addition to DECK_LIST
//   (plus its deck data in decks.mjs), not a code change.
//   CPU driver: FIXED to 'beta' (becomingPolicyAgent) for players —
//   Kenさん's instruction 2026-12-05. newSession still accepts a driver
//   parameter ('alpha' = basePolicyAgent, 'beta' = becomingPolicyAgent)
//   for the verification tooling (verify.mjs), but the player-facing
//   entry point startGame() below locks the driver to 'beta', so no
//   client-supplied choice is honored.
//
// Only the declared engine protocol is used (createGame / legalOptions /
// applyOption / observe). Sessions live in memory: one driver instance
// per session (the drivers keep incremental per-game state, e.g. the
// prize tracker walks state.log with a cursor, so a session's driver
// must not be recreated mid-game).
import { createGame, legalOptions, applyOption, observe } from './engine.mjs';
import { CARD_DEFS } from './cards.mjs';
import { basePolicyAgent, becomingPolicyAgent } from './harness.mjs';
import { DECK_C1, DECK_C2, DECK_TRAINING, DECK_VIDEO, DECK_RESHIRAM } from './decks.mjs';

export const HUMAN = 0;
export const CPU = 1;

// Selectable decks for both seats — the single deck list for the whole
// playable layer. The start screen renders its choices from this list
// (id -> label/note, carried to the client via api.ts), so a new deck
// appears on both seats' pickers by adding one entry here.
export const DECK_LIST = [
  { id: 'c1', deck: DECK_C1, label: 'C-1 コンプレッサー型', note: 'トラッシュに龍をためて、ワザを借りて戦う組み立て型' },
  { id: 'c2', deck: DECK_C2, label: 'C-2 VIPパス型', note: 'VIPパスでベンチを一気にそろえる速攻型' },
  { id: 'video', deck: DECK_VIDEO, label: '動画のレジドラゴVSTAR型', note: 'トレカキャンプエクストラchのビリュー使用リスト（メガトンブロアー型）' },
  { id: 'reshiram', deck: DECK_RESHIRAM, label: 'レシラムドラゴ型', note: 'ツワブキ杯2026本戦の優勝・準優勝リスト。コライドンで殴り始める2軸型' },
  { id: 'training', deck: DECK_TRAINING, label: '訓練デッキ（コライドンex型）', note: 'ツワブキ杯TOP4の型。最初に鍛えた、コライドンex入りのデッキ' },
];
export const DECKS = Object.fromEntries(DECK_LIST.map(d => [d.id, d]));
const MAX_AUTO_STEPS = 2000; // safety cap for one CPU auto-play stretch

// ---- card display info for the UI (def id -> static facts) ----
export const CARD_INFO = {};
for (const d of CARD_DEFS.values()) {
  CARD_INFO[d.id] = {
    id: d.id, name: d.name, kind: d.kind, stage: d.stage ?? null,
    hp: d.hp ?? null, type: d.type ?? null, energyType: d.energyType ?? null,
    retreat: d.retreat ?? null, rule: d.rule ?? null, prizes: d.prizes ?? null,
    evolvesFrom: d.evolvesFrom ?? null,
    attacks: (d.attacks || []).map(a => ({ name: a.name, cost: a.cost || [], damage: a.damage ?? 0 })),
    abilities: (d.abilities || []).map(a => ({ name: a.name, kind: a.kind })),
    text: d.text || '',
  };
}

const seatToAct = (state) => (state.pending ? state.pending.seat : state.current);
const seatName = (seat) => (seat === HUMAN ? 'あなた' : 'CPU');

function eventLines(state, from) {
  const lines = [];
  for (let i = from; i < state.log.length; i++) {
    const e = state.log[i];
    if (e.type === 'turn.start') lines.push({ kind: 'turn', text: `―― ターン${e.turn}：${seatName(e.seat)}の番` });
    else if (e.type === 'pokemon.knockedOut') {
      const def = state.cards[e.poke] ? CARD_DEFS.get(state.cards[e.poke].def) : null;
      lines.push({ kind: 'ko', text: `${seatName(e.seat)}の ${def ? def.name : 'ポケモン'} がきぜつ` });
    } else if (e.type === 'player.mulligan') lines.push({ kind: 'info', text: `${seatName(e.seat)}はマリガン（${e.count}回）` });
    else if (e.type === 'game.end') lines.push({ kind: 'end', text: state.winner === HUMAN ? 'あなたの勝ち' : state.winner === CPU ? 'CPUの勝ち' : '引き分け' });
  }
  return lines;
}

// Advance the CPU until the human is to act (or the game ends).
// Fills s.frames (board snapshot after every applied option) and
// s.lines (readable move log) — both are drained by takePayload().
function advance(s) {
  const state = s.state;
  let steps = 0;
  while (state.phase !== 'over' && seatToAct(state) !== HUMAN) {
    const options = legalOptions(state);
    if (!options.length) throw new Error(`stuck: no legal options (phase=${state.phase}, pending=${JSON.stringify(state.pending)})`);
    if (++steps > MAX_AUTO_STEPS) throw new Error('stuck: CPU auto-play exceeded step cap');
    const choice = s.agent(state, options, CPU);
    if (!choice || !options.some(o => o.id === choice.id)) throw new Error('driver returned an illegal option: ' + (choice && choice.id));
    s.lines.push({ kind: 'move', seat: CPU, text: `CPU：${choice.label || choice.kind}` });
    applyOption(state, choice.id);
    s.frames.push(observe(state, HUMAN));
    s.lines.push(...eventLines(state, s.logCursor));
    s.logCursor = state.log.length;
  }
}

export function newSession({ driver = 'beta', order = 'second', seed, playerDeck = 'c1', cpuDeck = 'c2' } = {}) {
  if (driver !== 'alpha' && driver !== 'beta') throw new Error('driver must be alpha or beta');
  const pDeck = DECKS[playerDeck];
  if (!pDeck) throw new Error('playerDeck must be one of: ' + Object.keys(DECKS).join(', '));
  const cDeck = DECKS[cpuDeck];
  if (!cDeck) throw new Error('cpuDeck must be one of: ' + Object.keys(DECKS).join(', '));
  const agent = driver === 'beta' ? becomingPolicyAgent() : basePolicyAgent();
  const wantFirst = order === 'first' ? HUMAN : CPU;
  const base = seed ?? Math.floor(Math.random() * 1e9);
  let state = null, usedSeed = base;
  // firstPlayer is decided by the engine's own coin flip at createGame;
  // pick the first seed whose flip matches the human's chosen order.
  for (let i = 0; i < 500 && !state; i++) {
    const st = createGame(pDeck.deck, cDeck.deck, base + i);
    if (st.firstPlayer === wantFirst) { state = st; usedSeed = base + i; }
  }
  if (!state) { state = createGame(pDeck.deck, cDeck.deck, base); usedSeed = base; }
  const s = {
    id: 'g' + usedSeed.toString(36) + '-' + driver + '-' + playerDeck + 'v' + cpuDeck,
    state, agent, driver, seed: usedSeed, playerDeck, cpuDeck,
    logCursor: state.log.length, frames: [], lines: [],
  };
  s.lines.push({ kind: 'info', text: `対戦開始：あなた（${pDeck.label}） vs CPU・${driver === 'beta' ? 'ベータ' : 'アルファ'}（${cDeck.label}）${playerDeck === cpuDeck ? '。ミラーマッチ' : ''}。${state.firstPlayer === HUMAN ? 'あなたが先攻' : 'CPUが先攻'}。` });
  advance(s);
  return s;
}

export function currentView(s) {
  const state = s.state;
  const over = state.phase === 'over';
  const yourTurn = !over && seatToAct(state) === HUMAN;
  return {
    gameId: s.id, driver: s.driver, playerDeck: s.playerDeck, cpuDeck: s.cpuDeck,
    phase: state.phase, turn: state.turnCount, current: state.current,
    firstPlayer: state.firstPlayer,
    yourTurn, pendingKind: state.pending ? state.pending.kind : null,
    obs: observe(state, HUMAN),
    options: yourTurn
      ? legalOptions(state).map(o => ({ id: o.id, kind: o.kind, label: o.label || o.kind, card: o.card ?? null, poke: o.poke ?? null }))
      : [],
    over, winner: state.winner, winReason: state.winReason,
  };
}

export function takePayload(s) {
  const payload = { view: currentView(s), frames: s.frames, lines: s.lines };
  s.frames = []; s.lines = [];
  return payload;
}

export function applyHuman(s, optionId) {
  const state = s.state;
  if (state.phase === 'over') throw new Error('game is over');
  if (seatToAct(state) !== HUMAN) throw new Error('not the human\'s decision');
  const options = legalOptions(state);
  const pick = options.find(o => o.id === optionId);
  if (!pick) throw new Error('illegal option: ' + optionId);
  s.lines.push({ kind: 'move', seat: HUMAN, text: `あなた：${pick.label || pick.kind}` });
  applyOption(state, optionId);
  s.frames.push(observe(state, HUMAN));
  s.lines.push(...eventLines(state, s.logCursor));
  s.logCursor = state.log.length;
  advance(s);
  return takePayload(s);
}

// Session registry (server memory).
const sessions = new Map();
export function startGame(opts = {}) {
  // Player-facing entry: the CPU driver is locked to 'beta' here, at the
  // session layer, whatever the client passes (a stale client offering a
  // driver choice cannot pick 'alpha'). newSession's driver parameter
  // remains only for the verification tooling.
  const s = newSession({ ...opts, driver: 'beta' });
  sessions.set(s.id, s);
  return takePayload(s);
}
export function gameView(gameId) {
  const s = sessions.get(gameId);
  if (!s) throw new Error('unknown game: ' + gameId);
  return { view: currentView(s), frames: [], lines: [] };
}
export function playMove(gameId, optionId) {
  const s = sessions.get(gameId);
  if (!s) throw new Error('unknown game: ' + gameId);
  return applyHuman(s, optionId);
}
