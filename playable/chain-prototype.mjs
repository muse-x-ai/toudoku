// 供給側の鎖 — 試作 (2026-12-02)
//
// ベータ (becomingPolicyAgent) の盤面の読み替え (translateBoard) は、
// 存在として読んでいるのは主に場のポケモン1体ずつと、プレイヤーの
// 権利だけ。手札・山札・トラッシュ・サイドは存在ではなく、読み取り
// 関数の途中で生の並びとして扱われている:
//   - 手札は「掘るサポートの枚数」と「レジドラゴV/VSTAR/供給役が
//     あるか」だけが数えられ、「何がある状態か」を答えない。
//   - 山札は枚数だけ (deckReserve)。探す手で何に届くかは答えない。
//   - トラッシュは「借りられる一番強いワザのダメージ」だけ。
//     エネルギーが何枚あるか等は答えない。
//   - サイドは残り枚数だけ。土台ポリシーにはサイドの地図 (推定の
//     装置) があるが、ベータは使っていない。
//   - 相手はバトル場の残りHPの割合だけ。ベンチは読まれていない。
// そのため「手札にエネルギーがある × 手貼り権が残っている →
// ポケモンにエネルギーが付く → 技が打てるレジドラゴ」という鎖は、
// regiAttackMissing や attachStepShares の中の途中計算としてしか
// 存在せず、宣言されたつながりとして名指せない (つながりが切れて
// いる)。
//
// この試作は、その鎖を宣言として表す:
//   1. 手札・山札・トラッシュ・サイド・相手も「答える存在」とし、
//      自分の状態を名前のある言葉で答える。サイドと相手の見えて
//      いない部分は「見えていない」と答え、サイドは地図の推定を
//      根拠つきで答える。
//   2. 鎖はデータとして宣言する (SUPPLY_CHAIN)。各つながりは
//      「成り立っているかを誰の答えで読むか」と「どの手がその
//      つながりを進めるか」を一緒に持つ。関数の途中計算にはしない。
//   3. 辿り方 (traceChain): プレイヤーは「技が打てるレジドラゴが
//      場にいる」というなりたい形を宣言するだけ。鎖を手前から
//      辿り、まだ成り立っていない一番手前のつながりを特定して、
//      今の合法手の中でそのつながりを進める手を答えとして返す。
//
// これは試作で、アルファ・ベータ本体・M36 には接続していない。
// 点数は付けない。進み具合 (progress) は、そのつながり自身の
// 事実の数え方 (場にいる/手札にある/届いている) であって、
// 重みではない。

import { legalOptions, observe, unitsFromEnergyDefs, evalCondition, benchLimit } from './engine.mjs';
import { CARD_DEFS } from './cards.mjs';
import { translateBoard, openingRoles } from './harness.mjs';

const REGI_LINE = new Set(['regidrago-v', 'regidrago-vstar']);
const RYUMU_COST = ['grass', 'grass', 'fire'];
// 山札を探すグッズと、それぞれが連れてこられる範囲 (各カードの
// 印刷テキストが根拠)。範囲を宣言しておかないと、探す手が
// 進められないつながりまで「進める」と言ってしまう:
//   クイックボール / バトルVIPパス — たねポケモンだけ
//   ハイパーボール — ポケモンなら何でも
//   ミステリートレジャー — ドラゴン (と超) ポケモン
// (シークレットボックスはポケモンを探せないので含めない。)
const SEARCH_SCOPE = {
  'quick-ball': ['basic'],
  'battle-vip-pass': ['basic'],
  'ultra-ball': ['basic', 'evolution'],
  'mysterious-treasure': ['basic', 'evolution'],
};
const SEARCH_GOODS = new Set(Object.keys(SEARCH_SCOPE));
// 手札を入れ替える掘るサポート (土台の掘る順序と同じ集合)。
const REFRESH_SUPPORTERS = new Set([
  'professor-sycamore', 'professor-research', 'carmine',
  'iono', 'marnie', 'n', 'lillie-determination',
]);
// コストで手札をトラッシュに送る探すグッズ。供給役が手札に
// あるとき、そのコストが借り先のつながりを進められる。
const DISCARD_COST_GOODS = new Set(['ultra-ball', 'quick-ball', 'mysterious-treasure']);

const nameToDef = new Map([...CARD_DEFS.values()].map(d => [d.name, d.id]));

// りゅうむそうの要求のうち、いま付いているエネルギーで
// 何枠ぶん払えるか (エンジンの突き合わせと同じ数え方)。
function coveredSlots(energyDefs) {
  const us = unitsFromEnergyDefs(energyDefs.map(d => CARD_DEFS.get(d)), 'dragon');
  const used = new Array(us.length).fill(false);
  let matched = 0;
  for (const c of RYUMU_COST) {
    let idx = us.findIndex((u, i) => !used[i] && u === c);
    if (idx < 0) idx = us.findIndex((u, i) => !used[i] && u === '*');
    if (idx < 0) continue;
    used[idx] = true; matched++;
  }
  return matched;
}

// 自分のデッキの内訳 (セットアップの記録から、自分の分だけ)。
// サイドの地図と同じ出どころで、相手の分は読まない。
export function deckTotalsFor(state, seat) {
  const ev = state.log.find(e => e.type === 'game.setup');
  if (!ev) return null;
  const totals = new Map();
  for (const inst of ev.instances) {
    if (inst.owner !== seat) continue;
    totals.set(inst.def, (totals.get(inst.def) || 0) + 1);
  }
  return totals;
}

// いま見えている自分のカードの数え上げ (手札・場・トラッシュ・
// ロストゾーン)。場の進化ポケモンの下にある進化前の体は、場に
// 出ている以上かならず存在するので、進化元も見えている数に入れる
// (サイドの推定が過大にならないための、表に出ている事実)。
function seenCounts(obs) {
  const seen = new Map();
  const add = (def, n = 1) => { if (def) seen.set(def, (seen.get(def) || 0) + n); };
  const self = obs.self;
  for (const c of self.hand) add(c.def);
  for (const c of self.trash) add(c.def);
  for (const c of self.lostZone) add(c.def);
  for (const pv of [self.active, ...self.bench].filter(Boolean)) {
    add(pv.def);
    for (const e of pv.energies) add(e);
    if (pv.tool) add(pv.tool);
    let d = CARD_DEFS.get(pv.def);
    while (d && d.evolvesFrom) {
      const pre = nameToDef.get(d.evolvesFrom);
      if (!pre) break;
      add(pre);
      d = CARD_DEFS.get(pre);
    }
  }
  return seen;
}

// ============================================================
// 答える存在 — 手札・山札・トラッシュ・サイド・相手
// どれも「いま何であるか」を、名前のある状態の言葉と、
// 根拠になる事実の組で答える。点数は答えない。
// ============================================================

export function handAnswer(obs) {
  const defs = obs.self.hand.map(c => c.def);
  const energies = defs.filter(d => {
    const k = CARD_DEFS.get(d)?.kind;
    return k === 'basicEnergy' || k === 'specialEnergy';
  });
  const states = [];
  if (energies.length) states.push('エネルギーがある');
  if (defs.includes('regidrago-v')) states.push('レジドラゴVがある');
  if (defs.includes('regidrago-vstar')) states.push('進化先のレジドラゴVSTARがある');
  if (defs.some(d => REFRESH_SUPPORTERS.has(d))) states.push('掘るサポートがある');
  return {
    is: '手札',
    states,
    defs,
    energies,
    has: (def) => defs.includes(def),
    countOf: (def) => defs.filter(d => d === def).length,
  };
}

export function deckAnswer(obs, totals, seen) {
  const count = obs.self.deckCount;
  // まだ見えていないカード = 山札 + サイド の中にある。
  // 「探す手で届くか」は、見えていない枚数が上限として答える
  // (サイドにいる分は探しても届かないので、届くとは言わない)。
  const unseen = new Map();
  if (totals) {
    for (const [def, n] of totals) {
      const rest = n - (seen.get(def) || 0);
      if (rest > 0) unseen.set(def, rest);
    }
  }
  return {
    is: '山札',
    states: count > 0 ? [`${count}枚ある`] : ['空'],
    count,
    unseen,
    // そのカードが山札に残っている可能性があるか (上限の答え)。
    mayRemain: (def) => (unseen.get(def) || 0) > 0,
    unseenCount: (def) => unseen.get(def) || 0,
  };
}

export function trashAnswer(obs, roles) {
  const defs = obs.self.trash.map(c => c.def);
  const supply = [];
  for (const def of new Set(defs.filter(d => roles.isSupply(d)))) {
    const d = CARD_DEFS.get(def);
    const best = Math.max(0, ...(d.attacks || []).map(a => a.damage || 0));
    supply.push({ def, name: d.name, bestDamage: best });
  }
  supply.sort((a, b) => b.bestDamage - a.bestDamage);
  const basicEnergies = defs.filter(d => CARD_DEFS.get(d)?.kind === 'basicEnergy');
  const states = [];
  if (supply.length) states.push('借りられるワザがある');
  if (basicEnergies.length) states.push('基本エネルギーがある');
  return {
    is: 'トラッシュ',
    states,
    defs,
    supply,
    basicEnergies,
    has: (def) => defs.includes(def),
  };
}

export function prizesAnswer(obs, totals, seen) {
  const count = obs.self.prizesCount;
  const deckCount = obs.self.deckCount;
  // 推定 (根拠つき): まだ見えていない同名カードが k 枚あり、
  // 山札は deckCount 枚しか入らない。入りきらない分は
  // サイドにしか置けない — その分は「サイドにあると分かる」。
  const mustBe = new Map();
  const unseenList = [];
  if (totals) {
    for (const [def, n] of totals) {
      const rest = n - (seen.get(def) || 0);
      if (rest <= 0) continue;
      unseenList.push({ def, name: CARD_DEFS.get(def)?.name || def, count: rest });
      const over = rest - deckCount;
      if (over > 0) mustBe.set(def, over);
    }
  }
  return {
    is: 'サイド',
    states: ['見えていない'],
    count,
    unseen: unseenList,
    // サイドにあると分かるもの (名前と最低枚数と根拠)。
    mustBe,
    ground: '見えていない枚数が山札の残り枚数を超える分は、サイドにしか置けない',
  };
}

export function opponentAnswer(obs) {
  const o = obs.opponent;
  const field = [o.active, ...o.bench].filter(Boolean).map(pv => ({
    def: pv.def, name: pv.name,
    remainHp: pv.hp - pv.damage,
    prizes: CARD_DEFS.get(pv.def)?.prizes ?? 1,
  }));
  return {
    is: '相手',
    states: ['場だけが見える'],
    field,
    active: field.length ? { ...field[0] } : null,
    // 見えていない部分は、枚数だけが分かり、中身は答えない。
    unseen: { hand: o.hand, deck: o.deckCount, prizes: o.prizesCount },
    unseenAnswer: '見えていない',
  };
}

export function readZones(obs, totals, roles) {
  const seen = seenCounts(obs);
  return {
    hand: handAnswer(obs),
    deck: deckAnswer(obs, totals, seen),
    trash: trashAnswer(obs, roles),
    prizes: prizesAnswer(obs, totals, seen),
    opponent: opponentAnswer(obs),
  };
}

// ============================================================
// 手札の使い道の申告 (2026-12-05、ベータ型ループ サイクル7で
// 名づけた) — 手札のカードは1枚ずつ、自分の「これからの
// 使い道」を申告する。コストの取り (ハイパーボール等のコストに
// どのカードを払うか) で、ベータには申告が無かった: サイクル4の
// 分類で「手札のどのカードが、もう要らないか」は、この語彙が
// 無いと宣言できないと切り分けていた (語彙の欠けとして記録)。
//
// 申告は2つの段:
//   - もう使えない (dead): その対戦では二度と使えないことが、
//     カード自身の印刷と盤面の事実から言えるもの。
//   - 今は使えない (notNow): この瞬間は出せないが、盤面が
//     変われば使い道が戻るもの。
// 根拠はカードの印刷とエンジン自身の読みに合わせる (サイクル2の
// キバナと同じ作法)。言えないものは申告しない (「使える」とも
// 言わない — 申告が無いカードは、使い道を問い直す対象として
// 残る)。
// ============================================================

export const HAND_USE_DECLARATIONS = [
  {
    id: 'vipAfterFirstTurn',
    grade: 'dead',
    label: 'バトルVIPパスは最初の自分の番にしか使えない',
    applies(def, ctx) {
      if (def !== 'battle-vip-pass') return null;
      // 印刷「このカードは、最初の自分の番にしか使えない」。
      // エンジン自身の読みも turnsTaken !== 1 では出せない。
      if (ctx.state.players[ctx.seat].turnsTaken < 2) return null;
      return '最初の自分の番は終わっている';
    },
  },
  {
    id: 'evolutionNoFuture',
    grade: 'dead',
    label: '進化先は、進化元がどこにも残っていない',
    applies(def, ctx) {
      const d = CARD_DEFS.get(def);
      if (!d?.evolvesFrom) return null;
      const preDef = nameToDef.get(d.evolvesFrom);
      if (!preDef) return null;
      if (ctx.field.some(pv => pv.def === preDef)) return null;
      if (ctx.zones.hand.has(preDef)) return null;
      if (ctx.zones.trash.has(preDef)) return null;
      if ((ctx.zones.deck.unseen.get(preDef) || 0) > 0) return null;
      return `進化元の${d.evolvesFrom}が、場・手札・トラッシュ・山札とサイドの未見のどこにもいない`;
    },
  },
  {
    id: 'evolutionNotNow',
    grade: 'notNow',
    label: '進化先は、今は進化できる進化元が場にいない',
    applies(def, ctx) {
      const d = CARD_DEFS.get(def);
      if (!d?.evolvesFrom) return null;
      const preDef = nameToDef.get(d.evolvesFrom);
      if (!preDef) return null;
      const turn = ctx.state.turnCount;
      const canEvolve = ctx.field.some(pv => pv.def === preDef
        && pv.enteredTurn < turn && (pv.evolvedTurn ?? -1) < turn);
      if (canEvolve) return null;
      return ctx.field.some(pv => pv.def === preDef)
        ? `進化元の${d.evolvesFrom}は場にいるが、このターンはまだ進化できない`
        : `進化元の${d.evolvesFrom}が場にいない`;
    },
  },
  {
    id: 'sameStadiumInPlay',
    grade: 'notNow',
    label: '同じ名前のスタジアムが既に出ている',
    applies(def, ctx) {
      if (CARD_DEFS.get(def)?.kind !== 'stadium') return null;
      // エンジン自身の読み: 同じ名前のスタジアムは出せない。
      if (!ctx.obs.stadium || ctx.obs.stadium.def !== def) return null;
      return '同じ名前のスタジアムが出ている間は出せない';
    },
  },
  {
    id: 'seekerNoTargetInTrash',
    grade: 'notNow',
    label: 'バトルサーチャーは、トラッシュにサポートが無いと使えない',
    applies(def, ctx) {
      if (def !== 'vs-seeker') return null;
      // 定義の playableWhen: トラッシュにサポートがあること。
      if (ctx.zones.trash.defs.some(x => CARD_DEFS.get(x)?.kind === 'supporter')) return null;
      return 'トラッシュにサポートが無い';
    },
  },
  {
    id: 'rodNoTargetInTrash',
    grade: 'notNow',
    label: 'すごいつりざおは、トラッシュに戻せるカードが無いと使えない',
    applies(def, ctx) {
      if (def !== 'super-rod') return null;
      // 定義の requires: トラッシュにポケモンか基本エネルギーがあること。
      if (ctx.zones.trash.defs.some(x => {
        const k = CARD_DEFS.get(x)?.kind;
        return k === 'pokemon' || k === 'basicEnergy';
      })) return null;
      return 'トラッシュにポケモンも基本エネルギーも無い';
    },
  },
  {
    id: 'benchFullBasic',
    grade: 'notNow',
    label: 'たねポケモンは、ベンチに空きが無いと出せない',
    applies(def, ctx) {
      const d = CARD_DEFS.get(def);
      if (!d || d.kind !== 'pokemon' || d.stage !== 'basic') return null;
      if (ctx.state.players[ctx.seat].bench.length < benchLimit(ctx.state, ctx.seat)) return null;
      return 'ベンチに空きが無い';
    },
  },
  {
    id: 'toolNoTarget',
    grade: 'notNow',
    label: 'どうぐは、つけられるポケモンがいないと使えない',
    applies(def, ctx) {
      if (CARD_DEFS.get(def)?.kind !== 'tool') return null;
      if (!ctx.field.length || ctx.field.some(pv => !pv.tool)) return null;
      return '場のポケモン全員が既にどうぐを持っている';
    },
  },
];

// カード1枚について、使い道の申告を聞く。
export function declareHandUse(obs, zones, state, seat, card) {
  const field = [obs.self.active, ...obs.self.bench].filter(Boolean);
  const ctx = { obs, zones, state, seat, field };
  for (const entry of HAND_USE_DECLARATIONS) {
    const ground = entry.applies(card.def, ctx);
    if (ground) return { grade: entry.grade, entry: entry.id, ground };
  }
  return null;
}

// 手札のカードそれぞれについて、使い道の申告を集める。
// 戻り値: Map<カードの実体id, { grade, entry, ground }>
// 申告が無いカードは map に入らない。
export function declareHandUses(obs, zones, state, seat) {
  const out = new Map();
  for (const c of obs.self.hand) {
    const u = declareHandUse(obs, zones, state, seat, c);
    if (u) out.set(c.inst, u);
  }
  return out;
}

// 手札の外にある候補のカード (トラッシュから戻す取りの候補
// など) が、手札に来たとしたときの使い道の申告を聞く
// (2026-12-05、ベータ型ループ サイクル9)。候補を手札の一員に
// 加えた観測で聞く — 進化元の不在のような申告は「取った後の
// 世界」で言えるかどうかが本体だから。
export function declareCandidateUse(obs, totals, state, seat, roles, card) {
  const obs2 = { ...obs, self: { ...obs.self, hand: [...obs.self.hand, card] } };
  return declareHandUse(obs2, readZones(obs2, totals, roles), state, seat, card);
}

// ============================================================
// 鎖の宣言 — 「技が打てるレジドラゴ」までの連なり (データ)
// 並びは手前から: 体がいる → 進化している → 借り先がある →
// エネルギーが届いている。全部が成り立てば、技が打てる
// レジドラゴが場にいる (ゴール)。
// 各つながりは read (成り立っているか・進み具合・答えの言葉) と
// advances (どの手がそのつながりを進めるか) を一緒に持つ。
// ============================================================

function leadRegi(ctx) {
  // 鎖の先頭のレジドラゴ: 進化している方を優先し、次に
  // エネルギーの進み具合で選ぶ。
  let best = null;
  for (const pv of ctx.field) {
    if (!REGI_LINE.has(pv.def)) continue;
    const prog = coveredSlots(pv.energies);
    const score = (pv.def === 'regidrago-vstar' ? 10 : 0) + prog;
    if (!best || score > best.score) best = { pv, prog, score };
  }
  return best;
}

export const SUPPLY_CHAIN = {
  goal: '技が打てるレジドラゴが場にいる',
  links: [
    {
      id: 'body',
      label: 'レジドラゴVが場にいる',
      read(ctx) {
        if (ctx.field.some(pv => REGI_LINE.has(pv.def))) {
          return { met: true, progress: 1, answer: '場にいる' };
        }
        if (ctx.zones.hand.has('regidrago-v')) {
          return { met: false, progress: 0.5, answer: '手札にあるが、まだ場に出ていない' };
        }
        return { met: false, progress: 0, answer: '場にも手札にもいない' };
      },
      advances(o, ctx) {
        const def = ctx.defOfOption(o);
        if (o.kind === 'playBasic') return def === 'regidrago-v';
        // 探す取り: 手札にすでにあるなら、もう1枚連れてきても
        // このつながりの進み具合は変わらない。
        if (o.kind === 'selectPick') return def === 'regidrago-v' && !ctx.zones.hand.has('regidrago-v');
        if (o.kind === 'playTrainer') {
          if (SEARCH_GOODS.has(def) && !ctx.zones.hand.has('regidrago-v')
            && ctx.zones.deck.mayRemain('regidrago-v')) return true;
          if (def === 'hisuian-heavy-ball' && !ctx.zones.hand.has('regidrago-v')
            && ctx.zones.deck.mayRemain('regidrago-v')) return true;
          // 掘る道: 手札になく、山札に残っている可能性があるなら、
          // 手札を入れ替える手がこのつながりを進めうる。
          if (REFRESH_SUPPORTERS.has(def) && !ctx.zones.hand.has('regidrago-v')
            && ctx.zones.deck.mayRemain('regidrago-v')) return true;
        }
        return false;
      },
    },
    {
      id: 'evolve',
      label: 'レジドラゴVSTARに進化している',
      read(ctx) {
        if (ctx.field.some(pv => pv.def === 'regidrago-vstar')) {
          return { met: true, progress: 1, answer: '進化している' };
        }
        if (ctx.zones.hand.has('regidrago-vstar')) {
          const vOut = ctx.field.some(pv => pv.def === 'regidrago-v');
          // 場に出たばかりのターンなど、進化の手自体が出ていない
          // ときは、その旨を答える (このターンは進められない)。
          const canEvolveNow = vOut && ctx.options.some(o => o.kind === 'evolve'
            && ctx.defOfOption(o) === 'regidrago-vstar');
          return {
            met: false, progress: vOut ? 0.5 : 0.25,
            answer: vOut && !canEvolveNow
              ? '進化先は手札にあるが、このターンはまだ進化できない'
              : '進化先が手札にあるが、まだ進化していない',
          };
        }
        return { met: false, progress: 0, answer: '進化先が手札にない' };
      },
      advances(o, ctx) {
        const def = ctx.defOfOption(o);
        if (o.kind === 'evolve') return def === 'regidrago-vstar';
        if (o.kind === 'selectPick') {
          // 山札から直接進化させる取り (ぐんぐんシェイク等) は、
          // 手札に進化先があっても場が進む。それ以外の探す取りは、
          // 手札にないときだけ進む。
          if (ctx.pending?.purpose === 'shakeEvolve') return def === 'regidrago-vstar';
          return def === 'regidrago-vstar' && !ctx.zones.hand.has('regidrago-vstar');
        }
        if (o.kind === 'playTrainer') {
          if ((SEARCH_SCOPE[def] || []).includes('evolution')
            && !ctx.zones.hand.has('regidrago-vstar')
            && ctx.zones.deck.mayRemain('regidrago-vstar')) return true;
          if (REFRESH_SUPPORTERS.has(def) && !ctx.zones.hand.has('regidrago-vstar')
            && ctx.zones.deck.mayRemain('regidrago-vstar')) return true;
        }
        return false;
      },
    },
    {
      id: 'borrow',
      label: 'トラッシュに借りられるワザがある',
      read(ctx) {
        const s = ctx.zones.trash.supply;
        if (s.length) {
          return { met: true, progress: 1, answer: `借りられる: ${s.map(x => x.name).join('、')}` };
        }
        if (ctx.field.concat(ctx.zones.hand.defs.map(d => ({ def: d })))
          .some(pv => ctx.roles.isSupply(pv.def))) {
          return { met: false, progress: 0.5, answer: '供給役はいるが、まだトラッシュにいない' };
        }
        return { met: false, progress: 0, answer: '借りられるワザがトラッシュにない' };
      },
      advances(o, ctx) {
        const def = ctx.defOfOption(o);
        if (o.kind === 'playTrainer' && def === 'battle-compressor') return true;
        // コストで手札を送る探すグッズ: 供給役が手札にあれば、
        // そのコストでトラッシュに送れる。
        if (o.kind === 'playTrainer' && DISCARD_COST_GOODS.has(def)
          && ctx.zones.hand.defs.some(d => ctx.roles.isSupply(d))) return true;
        // コストの取りで供給役を選ぶ手。
        if (o.kind === 'selectPick' && ctx.pending?.purpose === 'playCost'
          && def && ctx.roles.isSupply(def)) return true;
        // 山札を上からトラッシュに送る手 (てんのさけび/レガシースター)。
        if (o.kind === 'attack' && o.attackName === 'てんのさけび') return true;
        if (o.kind === 'useAbility' && o.ability === 'レガシースター') return true;
        // 掘る道: 供給役が山札に残っている可能性があるなら。
        if (o.kind === 'playTrainer' && REFRESH_SUPPORTERS.has(def)
          && [...ctx.zones.deck.unseen.keys()].some(d => ctx.roles.isSupply(d))) return true;
        return false;
      },
    },
    {
      id: 'energy',
      label: 'エネルギーが届いている',
      read(ctx) {
        const lead = leadRegi(ctx);
        if (!lead) return { met: false, progress: 0, answer: '届ける先のレジドラゴがいない' };
        const met = lead.pv.def === 'regidrago-vstar' && lead.prog >= 3;
        const handE = ctx.zones.hand.energies.length > 0;
        const right = ctx.tr.player.attach;
        const answer = met
          ? '届いている'
          : `あと${3 - lead.prog}個。手札のエネルギー: ${handE ? 'ある' : 'ない'}、手貼り権: ${right === 'can' ? 'まだ出せる' : right === 'spent' ? 'もう使った' : '自分のターンではない'}`;
        return { met, progress: lead.prog / 3, answer };
      },
      advances(o, ctx) {
        const def = ctx.defOfOption(o);
        const lead = leadRegi(ctx);
        if (o.kind === 'attachEnergy') {
          // つける先のレジドラゴ自身の答えで見る: その1枚で
          // 払える枠が増える先だけが、このつながりを進める。
          const target = ctx.field.find(pv => pv.inst === o.poke);
          if (!target || !REGI_LINE.has(target.def)) return false;
          const eDef = def;
          if (!eDef) return false;
          // サイクル42 (2026-12-07) で名づけた: その1枚で
          // 払えるようになる進化した主力が場にいる場面では、
          // 手貼りを別の先に使う手は、このつながりを進めない。
          // 手貼りは1ターンに1枚だけで、その1枚が別の先に
          // 使われると、払えるようになるはずの主力はその番は
          // 払えないままになる。数え上げ (サイクル42の分類):
          // 物差し相手の組み立て200戦で、手貼り615回のうち
          // この形は37回 (付け先が進化前の体26回・進化した
          // 主力11回・それ以外はこの行より前で既に答えの外)。
          // 名づけ後の数え直しでは2回に減った。
          if (ctx.chainOpts?.completeFirst !== false) {
            const targetPays = target.def === 'regidrago-vstar'
              && coveredSlots([...target.energies, eDef]) >= 3;
            if (!targetPays && ctx.field.some(pv => pv.inst !== target.inst
              && pv.def === 'regidrago-vstar'
              && coveredSlots(pv.energies) < 3
              && coveredSlots([...pv.energies, eDef]) >= 3)) return false;
          }
          return coveredSlots([...target.energies, eDef]) > coveredSlots(target.energies);
        }
        if (o.kind === 'useAbility') {
          if (o.ability === 'りょくかさいぼう') {
            // サイクル31 (2026-12-07) で名づけた: この特性が
            // エネルギーのつながりを進めるのは、山札が基本草
            // エネルギーをまだ渡せる可能性があるときだけ。
            // 見える場所 (手札・トラッシュ・場・ロストゾーン) に
            // 基本草が全数そろっている場面では山札に草は残って
            // おらず、特性はつけずに番を終えるだけになる —
            // その使用はつながりを進めない。数え上げ
            // (サイクル31の分類): 使用242回のうち空振りが
            // 153回、うち114回はこの形だった。
            if (ctx.chainOpts?.leafDeck === false) return true;
            if (!ctx.zones.deck.mayRemain('basic-grass-energy')) return false;
            // サイクル32 (2026-12-07) で名づけた: 先のレジドラゴ
            // について、基本草で払える枠が増える場面だけが、
            // このつながりを進める。枠が既に草で埋まっている
            // 先 (りゅうむそうの残りの枠が炎だけの [草草] 等)
            // では、特性で草を重ねても攻撃には届かず、番が
            // 終わるだけになる。手貼りの答え (この advances の
            // attachEnergy の行) と、経由でリーフィアVを取りに
            // 行く答え (下の leafeon-v の行) には同じ条件が
            // 既にあったが、特性を直接使う行にだけ無かった。
            // 数え上げ (サイクル32の分類): 特性でレジドラゴに
            // ついた66回のうち、枠が増えなかったのは3回で、
            // 3回とも [草草] に草を重ねた形だった。
            if (ctx.chainOpts?.leafCover === false) return true;
            if (!lead) return false;
            // サイクル46 (2026-12-07) で名づけた: 手貼りで
            // レジドラゴVSTARを完成させられる手が合法手に
            // ある場面では、特性はこのつながりを進めない
            // (使いどころの申告 LEAFEON_ABILITY_USE の
            // ruleHandFirst と同じ線。特性は使うと番が
            // 終わるので、手貼りで完成させればその番の
            // 攻撃が残る)。
            if (ctx.chainOpts?.leafHandFirst !== false) {
              const handCompletes = (ctx.options || []).some(o2 => {
                if (o2.kind !== 'attachEnergy') return false;
                const t = ctx.field.find(pv => pv.inst === o2.poke);
                return !!t && t.def === 'regidrago-vstar'
                  && coveredSlots(t.energies) < 3
                  && coveredSlots([...t.energies, ctx.defOfOption(o2)]) >= 3;
              });
              if (handCompletes) return false;
            }
            // サイクル50 (2026-12-07) で名づけた: 先のレジドラゴ
            // VSTARがあと1単位でりゅうむそうを払えて、特性の
            // 基本草で完成する場面では、特性はその体を完成させる
            // 届けそのもので、順序の線 (サイクル49) の外で答える。
            // 残っている用意はその体を完成させない手ばかりで、
            // 順序を守っても完成は特性にしか無く、ベータは用意も
            // 特性も選ばず番を終えていた。数え上げ (サイクル50の
            // 分類): 場面83番のうち、特性を使ったのは4番、他の
            // 届けで埋まったのが16番、攻撃したのが21番で、
            // 残り42番はその体に何も届かず攻撃も無く終わった
            // (パイロット戦でも種777223011の5・7・9ターン目に
            // 同じ姿)。手貼りで完成させられる場面は手貼りが先
            // (サイクル46の線はこの行より上で既に効いている)。
            if (ctx.chainOpts?.leafOneShort !== false && lead
              && lead.pv.def === 'regidrago-vstar'
              && coveredSlots(lead.pv.energies) === 2
              && coveredSlots([...lead.pv.energies, 'basic-grass-energy']) >= 3) {
              return true;
            }
            // サイクル49 (2026-12-07) で名づけた: 番を終える
            // 特性は、その番の最後に使う手 (使いどころの申告
            // LEAFEON_ABILITY_USE の ruleOrder と同じ線)。
            // 番を終えない用意 (進化・手貼り・グッズやサポート・
            // ベンチに出す・どうぐ・にげる・他の特性) が合法手に
            // 残っている場面では、特性はまだこのつながりを
            // 進めない。用意が済んだ後の判断で、改めて答える。
            if (ctx.chainOpts?.leafOrder !== false) {
              const PREP_KINDS = new Set(['evolve', 'attachEnergy', 'playTrainer', 'playPokemon', 'attachTool', 'retreat']);
              const hasPrep = (ctx.options || []).some(o2 => o2.id !== o.id
                && (PREP_KINDS.has(o2.kind) || (o2.kind === 'useAbility' && o2.ability !== 'りょくかさいぼう')));
              if (hasPrep) return false;
            }
            return coveredSlots([...lead.pv.energies, 'basic-grass-energy']) > coveredSlots(lead.pv.energies);
          }
          return o.ability === 'みどりのまい';
        }
        if (o.kind === 'playTrainer') {
          if (def === 'akamatsu' || def === 'raihan') return true;
          // 掘る道: 手札にエネルギーがなく、手貼り権が残っていて、
          // 山札にエネルギーが残っている可能性があるなら。
          if (REFRESH_SUPPORTERS.has(def) && !ctx.zones.hand.energies.length
            && ctx.tr.player.attach === 'can'
            && [...ctx.zones.deck.unseen.keys()].some(d => {
              const k = CARD_DEFS.get(d)?.kind;
              return k === 'basicEnergy' || k === 'specialEnergy';
            })) return true;
        }
        if (o.kind === 'attack' && o.attackName === 'てんのさけび') return true;
        if (o.kind === 'attachTool' && def === 'power-hourglass') {
          const target = ctx.field.find(pv => pv.inst === o.poke);
          return !!target && !!ctx.obs.self.active && target.inst === ctx.obs.self.active.inst
            && REGI_LINE.has(target.def);
        }
        if (o.kind === 'akamatsuToHand') {
          // アカマツの割り当て (2026-12-05、ベータ型ループの
          // サイクル6で名づけた): 選んだ2枚のうち、手札へ行く
          // 1枚を決める手。もう1枚はそのままポケモンにつくので、
          // つく側が先のレジドラゴの足りない枠を埋める割り当ては
          // このつながりを進める。手札へ行く側が埋める場合は、
          // 手貼り権が残っているときだけ進める (手札に来ても、
          // このターンに届けられなければ進んだことにならない)。
          if (!lead || !def || !ctx.state) return false;
          const found = ctx.pending?.found || [];
          const other = found.find(c => c !== o.card);
          const otherDef = other != null ? ctx.state.cards[other]?.def : null;
          const covers = (d) => !!d && coveredSlots([...lead.pv.energies, d]) > coveredSlots(lead.pv.energies);
          if (covers(otherDef)) return true;
          return covers(def) && ctx.tr.player.attach === 'can';
        }
        if (o.kind === 'selectPick') {
          // アカマツ自身の取り (サイクル6で名づけた): アカマツの
          // 効果で山札から取る基本エネルギーは、1枚がそのまま
          // ポケモンにつき、もう1枚が手札に来る。先のレジドラゴの
          // 足りない枠を埋める取りはこのつながりを進める。
          // 埋める取りが既に選ばれている場合は、この取りは手札の
          // 側になるので、手貼り権が残っていることが条件。
          if (ctx.pending?.purpose === 'akamatsuSearch') {
            if (!lead || !def) return false;
            if (coveredSlots([...lead.pv.energies, def]) <= coveredSlots(lead.pv.energies)) return false;
            const chosenDefs = (ctx.pending.chosen || [])
              .map(c => ctx.state?.cards[c]?.def).filter(Boolean);
            const alreadyCovering = chosenDefs.some(d =>
              coveredSlots([...lead.pv.energies, d]) > coveredSlots(lead.pv.energies));
            if (!alreadyCovering) return true;
            return ctx.tr.player.attach === 'can';
          }
          // トラッシュから取る選び (2026-12-07、ベータ型ループの
          // サイクル41で名づけた): レガシースターの取り戻しの
          // ように、トラッシュから手札へ取る選びに出ている
          // エネルギーが、先のレジドラゴの足りない枠を埋める
          // ものなら、その取りはこのつながりを進める (サイクル1
          // の山札から取る選びと同じ作法で、手貼り権が残って
          // いることが条件 — 手札に来ても、このターンに届け
          // られなければ進んだことにならない)。埋めるエネル
          // ギーが既に選ばれている場合は、このターンの届けは
          // その1枚で担われるので、続く取りは進めない (手貼り
          // は1ターンに1枚だけ)。数え上げ (サイクル41の分類):
          // 物差し相手の組み立て200戦で、進化した主力に欠けが
          // あり手貼りが残りトラッシュにエネルギーがあった
          // レガシースターの取り戻し43場面のうち、エネルギーを
          // 1枚も取り戻さなかったのは28場面だった。
          if (ctx.pending?.purpose === 'selectFromZone' && ctx.pending?.zone === 'trash'
            && (ctx.pending?.dest || 'hand') === 'hand') {
            if (ctx.chainOpts?.legacyTake === false) return false;
            if (!lead || !def) return false;
            const k = CARD_DEFS.get(def)?.kind;
            if (k !== 'basicEnergy' && k !== 'specialEnergy') return false;
            if (ctx.tr.player.attach !== 'can') return false;
            const chosenDefs = (ctx.pending.chosen || [])
              .map(c => ctx.state?.cards[c]?.def).filter(Boolean);
            const alreadyCovering = chosenDefs.some(d => {
              const kd = CARD_DEFS.get(d)?.kind;
              return (kd === 'basicEnergy' || kd === 'specialEnergy')
                && coveredSlots([...lead.pv.energies, d]) > coveredSlots(lead.pv.energies);
            });
            if (alreadyCovering) return false;
            return coveredSlots([...lead.pv.energies, def]) > coveredSlots(lead.pv.energies);
          }
          // 山札から取る選び (2026-12-05、ベータ型ループの
          // サイクル1で名づけた): 一番手前の欠けがエネルギーの
          // 場面で、山札から取る選びに出ているエネルギーが、
          // 先のレジドラゴの足りない枠を埋めるものなら、その
          // 取りはこのつながりを進める。体の取り・進化の取りが
          // 「手札に届く」ことを一段と数えるのと同じ作法で、
          // 手貼り権が残っていることが条件 (手札に来ても、
          // このターンに届けられなければ進んだことにならない)。
          // セマンティックログの数え上げでは、この場面の沈黙が
          // 185件あり、鎖は全件で何も言わなかった (RESULTS.md
          // のベータ型ループの節)。
          if (ctx.pending?.purpose === 'searchDeck') {
            if (!lead || !def) return false;
            const k = CARD_DEFS.get(def)?.kind;
            if (k === 'basicEnergy' || k === 'specialEnergy') {
              // 直接届く取り (サイクル1で名づけた分)。
              if (ctx.tr.player.attach !== 'can') return false;
              return coveredSlots([...lead.pv.energies, def]) > coveredSlots(lead.pv.energies);
            }
            // 経由で届く取り (2026-12-05、ベータ型ループの
            // サイクル2で名づけた): 取り自体はエネルギーでは
            // ないが、そのカード自身の働きで、このターンのうちに
            // エネルギーが先のレジドラゴへ届く取り。行き先が
            // トラッシュの取りは、このターンには運べないので
            // 進めない。数え上げ (サイクル2) では、直接届く取りが
            // 無い沈黙場面152件のうち、経由が実際にあったのは
            // 36件 (アカマツ8、キバナ2、リーフィアV27、重なり
            // あり)。残りは探す範囲に届く道そのものが無かった。
            const dest = ctx.pending.dest || 'hand';
            if (dest !== 'hand' && dest !== 'bench') return false;
            // アカマツ: 自分の効果で山札から基本エネルギーを
            // 取り、1枚はそのままポケモンにつく (手貼り権は
            // 要らない)。サポート権が残っていて、先のレジドラゴ
            // の足りない枠を埋める基本エネルギーが山札に残って
            // いる可能性があるなら進める。
            if (def === 'akamatsu') {
              if (ctx.tr.player.supporter !== 'can') return false;
              return [...ctx.zones.deck.unseen.keys()].some(d =>
                CARD_DEFS.get(d)?.kind === 'basicEnergy'
                && coveredSlots([...lead.pv.energies, d]) > coveredSlots(lead.pv.energies));
            }
            // キバナ: 使える条件はエンジン自身の読みに合わせる
            // (前の相手の番に自分のポケモンがきぜつしたこと)。
            // トラッシュに基本エネルギーが要る。届き方は2つ:
            // トラッシュの基本エネルギーを先のレジドラゴに
            // つける道と、山札から届くエネルギーを取って手貼り
            // する道 (こちらは手貼り権が要る)。
            if (def === 'raihan') {
              if (ctx.tr.player.supporter !== 'can') return false;
              if (!ctx.zones.trash.basicEnergies.length) return false;
              const cond = CARD_DEFS.get('raihan')?.playableWhen?.fx;
              if (!cond || !ctx.state || !evalCondition(ctx.state, ctx.seat, cond)) return false;
              const trashRoute = ctx.zones.trash.basicEnergies.some(d =>
                coveredSlots([...lead.pv.energies, d]) > coveredSlots(lead.pv.energies));
              if (trashRoute) return true;
              if (ctx.tr.player.attach !== 'can') return false;
              return [...ctx.zones.deck.unseen.keys()].some(d => {
                const kk = CARD_DEFS.get(d)?.kind;
                return (kk === 'basicEnergy' || kk === 'specialEnergy')
                  && coveredSlots([...lead.pv.energies, d]) > coveredSlots(lead.pv.energies);
              });
            }
            // リーフィアV: 特性りょくかさいぼうで、山札から
            // 草エネルギーを先のレジドラゴにつけられる (使えば
            // 番は終わるが、このターンのうちに届く)。草の枠が
            // 足りず、場にリーフィアVがおらず、手札に取る場合は
            // ベンチに空きがあるなら進める。
            if (def === 'leafeon-v') {
              if (coveredSlots([...lead.pv.energies, 'basic-grass-energy']) <= coveredSlots(lead.pv.energies)) return false;
              // サイクル31: 経由の先も同じ申告。山札に基本草が
              // 残っている可能性がなければ、特性で届く道は無く、
              // リーフィアVを取りに行く手はこのつながりを
              // 進めない。
              if (ctx.chainOpts?.leafDeck !== false && !ctx.zones.deck.mayRemain('basic-grass-energy')) return false;
              if (ctx.field.some(pv => pv.def === 'leafeon-v')) return false;
              if (dest === 'hand' && ctx.state
                && ctx.state.players[ctx.seat].bench.length >= benchLimit(ctx.state, ctx.seat)) return false;
              return true;
            }
            // タプ・レレGX (経由の経由、2026-12-05、ベータ型
            // ループのサイクル5で名づけた): 特性ワンダータッチで
            // 山札からサポートを手札に加え、そのサポートの働きで
            // エネルギーが届く取り。条件: 行き先は手札 (手札から
            // ベンチに出して特性を使う)、ベンチに空きがある、
            // サポート権が残っている、そして届くサポート
            // (アカマツ/キバナ) が山札に残っている可能性がある。
            // 届き方の判定は、アカマツ/キバナ自身の取りの条件を
            // 「山札に残っている可能性」に読み替えて使う。
            if (def === 'tapu-lele-gx') {
              if (dest !== 'hand') return false;
              if (ctx.tr.player.supporter !== 'can') return false;
              if (!ctx.state) return false;
              if (ctx.state.players[ctx.seat].bench.length >= benchLimit(ctx.state, ctx.seat)) return false;
              const unseen = ctx.zones.deck.unseen;
              const coveringInDeck = (kinds) => [...unseen.keys()].some(d =>
                kinds.includes(CARD_DEFS.get(d)?.kind)
                && coveredSlots([...lead.pv.energies, d]) > coveredSlots(lead.pv.energies));
              if (unseen.has('akamatsu') && coveringInDeck(['basicEnergy'])) return true;
              if (unseen.has('raihan') && ctx.zones.trash.basicEnergies.length) {
                const cond = CARD_DEFS.get('raihan')?.playableWhen?.fx;
                if (cond && evalCondition(ctx.state, ctx.seat, cond)) {
                  const trashRoute = ctx.zones.trash.basicEnergies.some(d =>
                    coveredSlots([...lead.pv.energies, d]) > coveredSlots(lead.pv.energies));
                  if (trashRoute) return true;
                  if (ctx.tr.player.attach === 'can'
                    && coveringInDeck(['basicEnergy', 'specialEnergy'])) return true;
                }
              }
              return false;
            }
            return false;
          }
          // つける先の取り: レジドラゴを選ぶ手。
          if (ctx.pending?.purpose === 'attachTarget') {
            const target = ctx.field.find(pv => pv.inst === o.poke);
            return !!target && REGI_LINE.has(target.def);
          }
          // トラッシュからつけるエネルギーの取り: 先のレジドラゴの
          // 枠を埋めるエネルギーを選ぶ手。
          if (ctx.pending?.purpose === 'attachFromTrash' || ctx.pending?.purpose === 'hourglassAttach') {
            if (!lead || !def) return false;
            return coveredSlots([...lead.pv.energies, def]) > coveredSlots(lead.pv.energies);
          }
        }
        return false;
      },
    },
  ],
};

// ============================================================
// 辿り方 — なりたい形を宣言し、鎖を手前から辿る
// ============================================================

export function readChain(state, seat, roles, totals, opts = {}) {
  const obs = observe(state, seat);
  const tr = translateBoard(obs, roles);
  const zones = readZones(obs, totals, roles);
  const field = [obs.self.active, ...obs.self.bench].filter(Boolean);
  const ctx = {
    obs, tr, zones, roles, field,
    state, seat, chainOpts: opts,
    options: legalOptions(state),
    pending: state.pending || null,
    defOfOption: (o) => {
      if (o.card != null) {
        const c = state.cards[o.card];
        return c ? c.def : null;
      }
      return null;
    },
  };
  const links = SUPPLY_CHAIN.links.map(link => ({ link, ...link.read(ctx) }));
  const front = links.find(l => !l.met) || null;
  return {
    goal: SUPPLY_CHAIN.goal,
    goalMet: !front,
    links,
    front,
    zones,
    ctx,
  };
}

// 進み具合の並び (検証用の物差し): つながりの並び順に
// 進み具合を並べたもの。辞書式に比べる。
export function chainTuple(reading) {
  return reading.links.map(l => l.progress);
}

export function tupleAdvanced(before, after) {
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    const a = before[i] || 0, b = after[i] || 0;
    if (b > a + 1e-9) return true;
    if (b < a - 1e-9) return false;
  }
  return false;
}

// 宣言した形から辿る: 一番手前の未成立のつながりを特定し、
// 今の合法手の中でそのつながりを進める手を返す。
export function traceChain(state, seat, roles, totals, opts = {}) {
  const reading = readChain(state, seat, roles, totals, opts);
  const options = reading.ctx.options;
  if (!reading.front) return { ...reading, moves: [], alsoAdvance: {}, laterMoves: [], laterLink: null };
  const frontLink = reading.front.link;
  const moves = options.filter(o => frontLink.advances(o, reading.ctx));
  // 参考: 手前のつながりは進められなくても、後ろのつながりを
  // 進める手があるかどうか (報告の正直さのためだけに数える)。
  const alsoAdvance = {};
  for (const l of reading.links) {
    if (l.link === frontLink) continue;
    const ms = options.filter(o => l.link.advances(o, reading.ctx));
    if (ms.length) alsoAdvance[l.link.id] = ms.length;
  }
  // 次の欠けへの答え (2026-12-05、ベータ型ループ サイクル8で
  // 名づけた): 一番手前に届く手が今の合法手に無いとき、鎖は
  // 後ろのつながりで最初に届くものへの手も申告する。探す取り
  // のように「1枚を選んで取る」判断では、一番手前に届かなく
  // ても次の欠けに届く取りが意味を持つ — サイクル8の分類で、
  // 一番手前に届かない探す取り173場面のうち25場面に次の欠け
  // への取りがあり、ベータがそれを取っていたのは1場面だけ
  // だった。ドライバーがこの答えを辿るのは探す取りの場面
  // だけ (他の判断では一番手前の規律が優先し、この申告は
  // 記録に残るだけ)。
  let laterMoves = [], laterLink = null;
  if (!moves.length) {
    for (const l of reading.links) {
      if (l.link === frontLink || l.met) continue;
      const ms = options.filter(o => l.link.advances(o, reading.ctx));
      if (ms.length) { laterMoves = ms; laterLink = l.link.id; break; }
    }
  }
  return { ...reading, moves, alsoAdvance, laterMoves, laterLink };
}

export { openingRoles };
