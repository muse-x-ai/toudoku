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

import { legalOptions, observe, unitsFromEnergyDefs } from './engine.mjs';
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
          return coveredSlots([...target.energies, eDef]) > coveredSlots(target.energies);
        }
        if (o.kind === 'useAbility') {
          return o.ability === 'りょくかさいぼう' || o.ability === 'みどりのまい';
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
        if (o.kind === 'selectPick') {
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

export function readChain(state, seat, roles, totals) {
  const obs = observe(state, seat);
  const tr = translateBoard(obs, roles);
  const zones = readZones(obs, totals, roles);
  const field = [obs.self.active, ...obs.self.bench].filter(Boolean);
  const ctx = {
    obs, tr, zones, roles, field,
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
export function traceChain(state, seat, roles, totals) {
  const reading = readChain(state, seat, roles, totals);
  const options = reading.ctx.options;
  if (!reading.front) return { ...reading, moves: [], alsoAdvance: {} };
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
  return { ...reading, moves, alsoAdvance };
}

export { openingRoles };
