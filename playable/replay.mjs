// Replayer: rebuilds the canonical projection purely from the event log.
// The shadow state locates cards by searching every zone (event `src` is
// treated as documentation, not truth), so any engine/log divergence in
// ordering or placement shows up as a projection diff.
export function replayLog(log) {
  const S = {
    cards: {}, pokes: {}, stack: [], stadium: null, stadiumSide: null,
    players: [0, 1].map(() => ({ deck: [], hand: [], prizes: [], trash: [], lostZone: [], active: null, bench: [], vstarUsed: false, gxUsed: false })),
    turn: 0, current: 0, winner: null,
  };
  const removeFromZones = (inst) => {
    const owner = S.cards[inst].owner;
    const P = S.players[owner];
    for (const z of ['deck', 'hand', 'prizes', 'trash', 'lostZone']) {
      const i = P[z].indexOf(inst);
      if (i >= 0) { P[z].splice(i, 1); return z; }
    }
    const si = S.stack.indexOf(inst);
    if (si >= 0) { S.stack.splice(si, 1); return 'stack'; }
    if (S.stadium === inst) { S.stadium = null; return 'stadium'; }
    if (P.active === inst) { P.active = null; return 'active'; }
    const bi = P.bench.indexOf(inst);
    if (bi >= 0) { P.bench.splice(bi, 1); return 'bench'; }
    for (const pk of Object.values(S.pokes)) {
      if (pk.tool === inst) { pk.tool = null; return 'attached'; }
      const ei = pk.energies.indexOf(inst);
      if (ei >= 0) { pk.energies.splice(ei, 1); return 'attached'; }
      if (pk.inst !== inst) {
        const ui = pk.stack.indexOf(inst);
        if (ui >= 0) { pk.stack.splice(ui, 1); return 'under'; }
      }
    }
    throw new Error('replay: card not found anywhere: ' + inst);
  };
  for (const ev of log) {
    switch (ev.type) {
      case 'game.setup':
        for (const { id, def, owner } of ev.instances) {
          S.cards[id] = { id, def, owner };
          S.players[owner].deck.push(id);
        }
        S.current = ev.firstPlayer;
        break;
      case 'deck.shuffle':
        S.players[ev.seat].deck = [...ev.order];
        break;
      case 'prizes.shuffle':
        S.players[ev.seat].prizes = [...ev.order];
        break;
      case 'card.move': {
        const P = S.players[S.cards[ev.card].owner];
        const wasPoke = !!S.pokes[ev.card];
        const wasStadium = S.stadium === ev.card;
        removeFromZones(ev.card);
        if (wasStadium && ev.dest !== 'stadium') S.stadiumSide = null;
        // leaving play sheds damage counters and special conditions (physical rule)
        if (wasPoke && ['hand', 'trash', 'deck', 'lostZone'].includes(ev.dest)) {
          S.pokes[ev.card].damage = 0;
          S.pokes[ev.card].status = null;
        }
        if (ev.dest === 'deck') { P.deck.push(ev.card); if (wasPoke) S.pokes[ev.card].dead = true; }
        else if (ev.dest === 'hand') { P.hand.push(ev.card); if (wasPoke) S.pokes[ev.card].dead = true; }
        else if (ev.dest === 'prizes') P.prizes.push(ev.card);
        else if (ev.dest === 'trash') {
          P.trash.push(ev.card);
          if (wasPoke) S.pokes[ev.card].dead = true; // attached parts move in later events
        } else if (ev.dest === 'lostZone') {
          P.lostZone.push(ev.card);
          if (wasPoke) S.pokes[ev.card].dead = true; // attached parts move in later events
        } else if (ev.dest === 'stack') S.stack.push(ev.card);
        else if (ev.dest === 'stadium') S.stadium = ev.card;
        else if (ev.dest === 'attached') {
          const pk = S.pokes[ev.onto];
          if (ev.asTool) pk.tool = ev.card;
          else pk.energies.push(ev.card);
        } else if (ev.dest === 'under') {
          S.pokes[ev.onto].stack.push(ev.card);
        } else if (ev.dest === 'active' || ev.dest === 'bench') {
          if (!S.pokes[ev.card]) {
            S.pokes[ev.card] = { inst: ev.card, stack: [ev.card], damage: 0, energies: [], tool: null, status: null, dead: false };
          }
          S.pokes[ev.card].dead = false;
          if (ev.dest === 'active') P.active = ev.card; else P.bench.push(ev.card);
        }
        break;
      }
      case 'pokemon.switch': {
        const P = S.players[ev.seat];
        const bi = P.bench.indexOf(ev.into);
        if (bi >= 0) P.bench.splice(bi, 1);
        if (P.active != null) P.bench.push(P.active);
        P.active = ev.into;
        break;
      }
      case 'pokemon.swapWithTrash': {
        // ネジキ: the in-play record (damage / status / energies / tool)
        // is inherited by the Pokémon coming from the trash; the one
        // going out (and anything under it) goes to the trash.
        const P = S.players[ev.seat];
        const rec = S.pokes[ev.out];
        const ti = P.trash.indexOf(ev.into);
        if (ti >= 0) P.trash.splice(ti, 1);
        for (const c of rec.stack) P.trash.push(c);
        rec.stack = [ev.into];
        rec.inst = ev.into;
        rec.dead = false;
        delete S.pokes[ev.out];
        S.pokes[ev.into] = rec;
        if (ev.spot === 'active') P.active = ev.into;
        else P.bench[P.bench.indexOf(ev.out)] = ev.into;
        break;
      }
      case 'pokemon.evolve':
        // stack order already fixed by the preceding card.move; def follows stack top
        break;
      case 'pokemon.knockedOut':
        break; // the following card.move events carry the actual movement
      case 'counter.set':
        if (S.pokes[ev.poke]) S.pokes[ev.poke].damage = ev.value;
        break;
      case 'status.set':
        if (S.pokes[ev.poke]) S.pokes[ev.poke].status = ev.status;
        break;
      case 'stadium.side':
        S.stadiumSide = ev.side;
        break;
      case 'marker.set':
        if (ev.marker === 'vstarUsed') S.players[ev.seat].vstarUsed = ev.value;
        if (ev.marker === 'gxUsed') S.players[ev.seat].gxUsed = ev.value;
        break;
      case 'turn.start':
        S.turn = ev.turn; S.current = ev.seat;
        break;
      case 'game.end':
        S.winner = ev.winner;
        break;
      default:
        break; // attack.declare / lock.set / player.mulligan / turn.end: no state
    }
  }
  const pokes = {};
  for (const inst of Object.keys(S.pokes).sort()) {
    const pk = S.pokes[inst];
    if (pk.dead) continue;
    pokes[inst] = {
      def: S.cards[pk.stack[pk.stack.length - 1]].def, stack: [...pk.stack], damage: pk.damage,
      energies: [...pk.energies], tool: pk.tool, status: pk.status == null ? [] : [...pk.status],
    };
  }
  return {
    players: S.players.map(P => ({
      deck: [...P.deck], hand: [...P.hand], prizes: [...P.prizes], trash: [...P.trash], lostZone: [...P.lostZone],
      active: P.active, bench: [...P.bench], vstarUsed: P.vstarUsed, gxUsed: P.gxUsed,
    })),
    pokes, stadium: S.stadium, stadiumSide: S.stadiumSide, turn: S.turn, current: S.current, winner: S.winner,
  };
}

export function diffProjections(a, b, path = '') {
  const diffs = [];
  if (JSON.stringify(a) === JSON.stringify(b)) return diffs;
  if (typeof a !== typeof b || a == null || b == null || typeof a !== 'object') {
    diffs.push(`${path}: engine=${JSON.stringify(a)} replay=${JSON.stringify(b)}`);
    return diffs;
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (JSON.stringify(a[k]) === JSON.stringify(b[k])) continue;
    if (a[k] && b[k] && typeof a[k] === 'object' && typeof b[k] === 'object') {
      diffs.push(...diffProjections(a[k], b[k], path + '/' + k));
    } else {
      diffs.push(`${path}/${k}: engine=${JSON.stringify(a[k])} replay=${JSON.stringify(b[k])}`);
    }
  }
  return diffs;
}
