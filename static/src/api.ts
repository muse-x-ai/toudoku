// Local in-browser replacement for the Space version's RPC client.
// The whole game (engine + the CPU driver — beta, fixed) runs in this page: the
// functions below call the verified playable bundle's session layer
// (../../playable/game-server.mjs) directly, in the player's browser.
// There is no server session — a game lives in this tab's memory, so a
// server restart can never lose a game in progress (a page reload does).
//
// The exported `api` object mirrors the Space server's action surface
// (get_meta / start_game / get_state / play_move) so App.tsx is unchanged
// apart from this import.

import {
  startGame,
  gameView,
  playMove,
  CARD_INFO,
  DECK_LIST as SESSION_DECK_LIST,
} from "../../playable/game-server.mjs";

// Selectable decks for both seats, driven by the session layer's
// DECK_LIST (single source). The start screen renders both pickers
// from this list, so a deck added in game-server.mjs shows up here
// with no UI changes.
export const DECK_LIST: { id: string; label: string; note: string }[] =
  SESSION_DECK_LIST.map((d) => ({ id: d.id, label: d.label, note: d.note }));

// Def ids that have a Japanese card image bundled with the client
// (src/assets/cards/<def>.jpg). Defs not listed here render as styled
// text tiles on the client — never a broken image. (Same list as the
// Space version's server actions.)
const CARD_IMAGE_DEFS = [
  "akamatsu",
  "basic-fire-energy",
  "basic-grass-energy",
  "battle-compressor",
  "battle-vip-pass",
  "budew",
  "carmine",
  "counter-catcher",
  "crobat-v",
  "dedenne-gx",
  "dialga-gx",
  "double-dragon-energy",
  "dragapult-ex",
  "guzma",
  "hisuian-goodra-vstar",
  "hisuian-heavy-ball",
  "iono",
  "koraidon-ex",
  "kyurem",
  "latias-ex",
  "leafeon-v",
  "marnie",
  "marshadow",
  "mega-dragonite-ex",
  "mega-kangaskhan-ex",
  "megaton-blower",
  "muscle-band",
  "mysterious-treasure",
  "noivern-ex",
  "noivern-gx",
  "oricorio-gx",
  "parallel-city",
  "path-to-the-peak",
  "pokemon-ranger",
  "prime-catcher",
  "professor-research",
  "professor-sycamore",
  "quick-ball",
  "raihan",
  "regidrago-v",
  "regidrago-vstar",
  "sky-field",
  "squawkabilly-ex",
  "stormy-mountains",
  "sudowoodo",
  "super-rod",
  "tapu-lele-gx",
  "ultra-ball",
  "vs-seeker",
  "wobbuffet",
  "reshiram",
  "fezandipiti-ex",
  "thorton",
  "field-blower",
  "night-stretcher",
  "poke-stop",
];

function buildMeta() {
  const cardImages: Record<string, string> = {};
  for (const def of CARD_IMAGE_DEFS) cardImages[def] = `${def}.jpg`;
  return { cardInfo: CARD_INFO, cardImages };
}

export const api = {
  async get_meta(_args: Record<string, never>) {
    return buildMeta();
  },

  async start_game(args: {
    order: "first" | "second";
    playerDeck: string;
    cpuDeck: string;
  }) {
    // No driver argument: the CPU is always beta. The session layer's
    // startGame() locks the driver to 'beta' as well, so a stale client
    // that still passes a driver choice has it ignored.
    const payload = startGame({
      order: args.order,
      playerDeck: args.playerDeck,
      cpuDeck: args.cpuDeck,
    });
    return { ...payload, meta: buildMeta() };
  },

  async get_state(args: { gameId: string }) {
    try {
      return gameView(args.gameId);
    } catch {
      throw new Error("対戦が見つかりませんでした。最初からやり直してください。");
    }
  },

  async play_move(args: { gameId: string; optionId: string }) {
    try {
      return playMove(args.gameId, args.optionId);
    } catch {
      throw new Error("その手は選べませんでした。最新の盤面に更新します。");
    }
  },
};

// Type-level mirror of the Space SDK's ApiResponse helper: for an api
// method K, the awaited return type. Used by App.tsx for its view types.
export type ApiResponse<T, K extends keyof T> =
  T[K] extends (...args: never[]) => Promise<infer R> ? R : never;
export type ApiRequest = unknown;
