// Verifies the STATIC client's execution path end to end: it drives
// src/api.ts — the exact module the browser runs (in-browser session
// layer over ../../playable/game-server.mjs) — with scripted human
// policies, and requires every game to finish legally with a winner
// and no decision point offering zero options.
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
  driver: "alpha" | "beta",
  order: "first" | "second",
  policy: (o: Opt[]) => Opt,
  label: string,
  playerDeck: string = "c1",
  cpuDeck: string = "c2",
) {
  const start = await api.start_game({ driver, order, playerDeck, cpuDeck });
  let view = start.view;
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
  driver: "alpha" | "beta",
  order: "first" | "second",
  name: string,
  policy: (o: Opt[]) => Opt,
  playerDeck: string,
  cpuDeck: string,
) {
  const label = `${driver}/${playerDeck}v${cpuDeck}/${order}/${name}`;
  try {
    await playGame(driver, order, policy, label, playerDeck, cpuDeck);
  } catch (e) {
    failures++;
    console.error(`${label}: FAILED —`, e instanceof Error ? e.message : e);
  }
}
// Deck-choice matrix: BOTH seats pick from the deck list, so all four
// combinations (C-1×C-1, C-1×C-2, C-2×C-1, C-2×C-2) must complete at
// least one full legal game. Greedy covers the four; random/second adds
// spread on two of them, and beta gets the cross pairings too.
for (const [p, c] of [["c1", "c1"], ["c1", "c2"], ["c2", "c1"], ["c2", "c2"]] as const) {
  await run("alpha", "first", "greedy", pickGreedy, p, c);
}
await run("beta", "first", "greedy", pickGreedy, "c2", "c1");
await run("beta", "second", "random", pickRandom, "c1", "c2");
await run("alpha", "second", "random", pickRandom, "c2", "c2");
// Training-deck matrix (added 2026-12-05): the retired original deck
// （訓練デッキ（コライドンex型）) must complete full legal games in the
// player's seat vs C-1 and vs C-2, in the CPU's seat vs C-1, and in a
// mirror — with both drivers across the set.
await run("alpha", "first", "greedy", pickGreedy, "training", "c1");
await run("alpha", "first", "greedy", pickGreedy, "training", "c2");
await run("beta", "first", "greedy", pickGreedy, "c1", "training");
await run("beta", "first", "greedy", pickGreedy, "training", "training");
console.log(failures ? `FAILURES: ${failures}` : "all client-path games completed legally");
process.exit(failures ? 1 : 0);
