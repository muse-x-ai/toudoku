// Verifies the STATIC client's execution path end to end: it drives
// src/api.ts — the exact module the browser runs (in-browser session
// layer over ../../playable/game-server.mjs) — with scripted human
// policies, and requires every game to finish legally with a winner
// and no decision point offering zero options.
//
// The CPU driver is FIXED to beta (Kenさん's instruction 2026-12-05):
// api.start_game takes no driver argument, and every game's view must
// report driver === 'beta'. (Alpha remains reachable only through the
// session layer's newSession parameter, exercised by
// playable/verify.mjs — never through this client path.)
//
// Run: bun run verify-client.ts   (from this directory)

import { api } from "./src/api";

type View = Awaited<ReturnType<typeof api.get_state>>["view"];
type Opt = View["options"][number];

function pickGreedy(options: Opt[]): Opt {
  // Prefer acting over passing: the last-resort option kinds sink.
  const rank = (o: Opt) => {
    if (o.kind === "endTurn" || o.kind === "pass") return 3;
    if (o.kind === "attack") return 0;
    return 1;
  };
  return [...options].sort((a, b) => rank(a) - rank(b))[0]!;
}

let rngState = 123456789;
function pickRandom(options: Opt[]): Opt {
  rngState = (rngState * 1103515245 + 12345) % 2147483648;
  return options[rngState % options.length]!;
}

async function playGame(
  order: "first" | "second",
  policy: (o: Opt[]) => Opt,
  label: string,
  playerDeck: string = "c1",
  cpuDeck: string = "c2",
) {
  const start = await api.start_game({ order, playerDeck, cpuDeck });
  let view = start.view;
  if (view.driver !== "beta") throw new Error(`${label}: CPU driver is ${view.driver}, expected beta (fixed)`);
  let decisions = 0;
  while (!view.over) {
    if (!view.yourTurn) throw new Error(`${label}: payload returned when not human's turn and not over`);
    if (!view.options.length) throw new Error(`${label}: decision point with zero options (turn ${view.turn}, phase ${view.phase})`);
    if (++decisions > 3000) throw new Error(`${label}: exceeded 3000 human decisions`);
    const pick = policy(view.options);
    const payload = await api.play_move({ gameId: view.gameId, optionId: pick.id });
    view = payload.view;
  }
  console.log(
    `${label}: OK — winner=${view.winner === 0 ? "human" : "CPU"} reason=${view.winReason} turns=${view.turn} humanDecisions=${decisions}`,
  );
  return view;
}

let failures = 0;
async function run(
  order: "first" | "second",
  name: string,
  policy: (o: Opt[]) => Opt,
  playerDeck: string,
  cpuDeck: string,
) {
  const label = `beta/${playerDeck}v${cpuDeck}/${order}/${name}`;
  try {
    await playGame(order, policy, label, playerDeck, cpuDeck);
  } catch (e) {
    failures++;
    console.error(`${label}: FAILED —`, e instanceof Error ? e.message : e);
  }
}
// Representative beta matrix (2026-12-05, driver fixed to beta): every
// deck appears in the CPU seat at least once (c1, c2, training), the
// player's seat varies across all three decks, and a training mirror
// is included.
await run("first", "greedy", pickGreedy, "c2", "c1");
await run("first", "greedy", pickGreedy, "c1", "c2");
await run("first", "greedy", pickGreedy, "c1", "training");
await run("second", "random", pickRandom, "training", "c2");
await run("first", "greedy", pickGreedy, "training", "training");
console.log(failures ? `FAILURES: ${failures}` : "all client-path games completed legally");
process.exit(failures ? 1 : 0);
