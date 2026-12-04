// Playable-match session layer for the Extra engine (human vs CPU).
//
//   seat 0 = human, deck chosen on the start screen: 'c1' = C-1
//     コンプレッサー型 (decks/regidrago-c1-a1.json) or 'c2' = C-2
//     VIPパス型 (decks/regidrago-c2-vip.json) — picking 'c2' is a mirror.
//   seat 1 = CPU,   deck C-2 VIPパス型, FIXED (the main machine)
//   CPU driver: 'alpha' = basePolicyAgent, 'beta' = becomingPolicyAgent
//
// Only the declared engine protocol is used (createGame / legalOptions /
// applyOption / observe). Sessions live in memory: one driver instance
// per session (the drivers keep incremental per-game state, e.g. the
// prize tracker walks state.log with a cursor, so a session's driver
// must not be recreated mid-game).
import { createGame, legalOptions, applyOption, observe } from './engine.mjs';
import { CARD_DEFS } from './cards.mjs';
import { basePolicyAgent, becomingPolicyAgent } from './harness.mjs';
import { DECK_C1, DECK_C2 } from './decks.mjs';

export const HUMAN = 0;
export const CPU = 1;

// Player-selectable decks (CPU is always C-2).
export const PLAYER_DECKS = {
  c1: { deck: DECK_C1, label: 'C-1 コンプレッサー型' },
  c2: { deck: DECK_C2, label: 'C-2 VIPパス型' },
};
export const CPU_DECK_LABEL = 'C-2 VIPパス型';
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

export function newSession({ driver = 'alpha', order = 'second', seed, playerDeck = 'c1' } = {}) {
  if (driver !== 'alpha' && driver !== 'beta') throw new Error('driver must be alpha or beta');
  const pDeck = PLAYER_DECKS[playerDeck];
  if (!pDeck) throw new Error('playerDeck must be c1 or c2');
  const agent = driver === 'beta' ? becomingPolicyAgent() : basePolicyAgent();
  const wantFirst = order === 'first' ? HUMAN : CPU;
  const base = seed ?? Math.floor(Math.random() * 1e9);
  let state = null, usedSeed = base;
  // firstPlayer is decided by the engine's own coin flip at createGame;
  // pick the first seed whose flip matches the human's chosen order.
  for (let i = 0; i < 500 && !state; i++) {
    const st = createGame(pDeck.deck, DECK_C2, base + i);
    if (st.firstPlayer === wantFirst) { state = st; usedSeed = base + i; }
  }
  if (!state) { state = createGame(pDeck.deck, DECK_C2, base); usedSeed = base; }
  const s = {
    id: 'g' + usedSeed.toString(36) + '-' + driver + '-' + playerDeck,
    state, agent, driver, seed: usedSeed, playerDeck,
    logCursor: state.log.length, frames: [], lines: [],
  };
  s.lines.push({ kind: 'info', text: `対戦開始：あなた（${pDeck.label}） vs CPU・${driver === 'beta' ? 'ベータ' : 'アルファ'}（${CPU_DECK_LABEL}）${playerDeck === 'c2' ? '。ミラーマッチ' : ''}。${state.firstPlayer === HUMAN ? 'あなたが先攻' : 'CPUが先攻'}。` });
  advance(s);
  return s;
}

export function currentView(s) {
  const state = s.state;
  const over = state.phase === 'over';
  const yourTurn = !over && seatToAct(state) === HUMAN;
  return {
    gameId: s.id, driver: s.driver, playerDeck: s.playerDeck,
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
export function startGame(opts) {
  const s = newSession(opts);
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
