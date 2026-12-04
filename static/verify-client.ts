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
  playerDeck: "c1" | "c2" = "c1",
) {
  const start = await api.start_game({ driver, order, playerDeck });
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
  playerDeck: "c1" | "c2",
) {
  const label = `${driver}/${playerDeck}/${order}/${name}`;
  try {
    await playGame(driver, order, policy, label, playerDeck);
  } catch (e) {
    failures++;
    console.error(`${label}: FAILED —`, e instanceof Error ? e.message : e);
  }
}
// Deck-choice matrix: the player picks C-1 or C-2 (mirror); the CPU is
// always C-2. Both drivers get a greedy game on each deck, plus the
// original order/policy spread on C-1 and a mirror game going second.
for (const driver of ["alpha", "beta"] as const) {
  await run(driver, "first", "greedy", pickGreedy, "c1");
  await run(driver, "first", "greedy", pickGreedy, "c2");
  await run(driver, "second", "random", pickRandom, "c1");
}
await run("beta", "second", "random", pickRandom, "c2");
console.log(failures ? `FAILURES: ${failures}` : "all client-path games completed legally");
process.exit(failures ? 1 : 0);
