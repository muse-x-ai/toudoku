// 番をまたぐ連なり — 「計画」の申告 (試作, 2026-12-10)
//
// 設計メモ files/cross-turn-route-design.md に基づく試作。
// 土台は src/route-chains.mjs (この番に届く連なりの申告と
// traceRouteChain)。ベータ本体 (relations.mjs / harness.mjs)
// には接続していない。
//
// この番の連なりは「この番に完成する手」で閉じている。ここで
// 足すのは時間軸で、連なりの答えに「完成する番」を持たせる:
//
//   - この番に届く連なり — 従来の解き手に委ねる
//   - 次の番に届く連なり (計画) — この番に進める一手があり、
//     次の自分の番に完成する組。内訳として「この番に進める
//     一手」「次の番に完成させる残りの手」「壊れやすさ」を返す
//   - 届かない — 理由を名前で返す (前提が立たない / 権利が
//     足りない / 届け先が合わない / 前提を作る手がもう無い)
//
// 設計の約束ごと:
//   - 計画は抱え込まない。盤面から再宣言できるものだけを前提に
//     数える (ついているエネルギー、出ている体、トラッシュの
//     中身、手札にある道)。次の番の引きには依存させない。
//     手貼り権とサポート権は次の番にもう1回あるものとしてよい。
//     VSTARパワーは対戦中1回なので、次の番にも残るのは
//     「まだ使っていない」ときだけ。
//   - 次の番のキバナの前提 (前の相手の番に自分のポケモンが
//     きぜつしたか) は、相手の番しだいで知り得ない。計画の
//     前提には数えない。
//   - レガシースターは「次の番の前提を作る道」として扱える
//     (戻す2枚が次の番の連なりの材料になる場合)。次の番での
//     レガシースターは、戻す側 (トラッシュは知り得た情報)
//     だけで数え、削る側 (山札の上7枚) は数えない。
//   - 相手の番は「壊れやすさ」としてだけ入る: 計画の前提の体が
//     次の相手の番に倒される見込みがあるかどうか。相手の
//     バトル場が払えるワザのダメージと、体の残りHPから判定する。
//
// 入力は route-chains.mjs と同じ抽象化した「届けの状況」に、
// 次の項目を足したもの:
//   {
//     ...route-chains の状況そのまま,
//     attackerHp: 100,          // 攻撃手の残りHP (任意)
//     opponentThreatDamage: 240, // 相手のバトル場が次の相手の番に
//                               // 払えるワザのダメージ (任意。
//                               // 0 = 払えるワザが無い)
//     canSwitchActive: true,    // この番にバトル場を引っ込める
//                               // 交代ができるか (攻撃手がベンチに
//                               // いるときだけ意味を持つ。次の番の
//                               // 交代は、抽象化では常にできる
//                               // ものとして数える)
//     benchAttacker: {          // ベンチの予備の攻撃手 (任意)
//       attachedUnits: ['grass', 'grass'],
//       attackerIsDragon: true,
//       hp: 300,
//     },
//   }

import { ROUTE_DECLARATIONS, traceRouteChain, declareMissing, coverCost } from './route-chains.mjs';

// ============================================================
// 状況の写し — route-chains.mjs の applications が期待する形に、
// 交代済みかどうか (switched) を足したもの。route-chains の
// 内部状態は公開されていないので、ここで同じ形を持つ。
// ============================================================

function cloneState(st) {
  return {
    ...st,
    units: [...st.units],
    handBasics: [...st.handBasics],
    trashBasics: [...st.trashBasics],
    rights: { ...st.rights },
    steps: [...st.steps],
    usedRoutes: new Set(st.usedRoutes),
  };
}

function initialState(sit) {
  return {
    units: [...(sit.attachedUnits || [])],
    handBasics: [...(sit.handBasics || [])],
    handDde: sit.handDde || 0,
    trashBasics: [...(sit.trashBasics || [])],
    trashDde: sit.trashDde || 0,
    deckHasGrass: !!sit.deckHasGrass,
    rights: { attach: true, supporter: true, vstar: true, ...(sit.rights || {}) },
    steps: [],
    usedRoutes: new Set(),
    turnEndedBy: null,
    switched: false,
  };
}

// 次の番の状況: キバナの前提は相手の番しだいで数えられない
// ので立てない。レガシースターの削る側 (推定) も数えない。
function nextTurnSit(sit) {
  return { ...sit, knockedOutLastTurn: false, legacyMillBasics: null };
}

// 次の番の状態: 手貼り権とサポート権は戻る。VSTARパワーは
// 使っていないときだけ残る。道の使用済みは番ごとに数え直す
// (レガシースターだけは権利の側で止まる)。
function nextTurnState(stA) {
  const st = cloneState(stA);
  st.rights = { attach: true, supporter: true, vstar: stA.rights.vstar };
  st.turnEndedBy = null;
  st.usedRoutes = new Set();
  st.steps = [];
  return st;
}

// ============================================================
// 場を動かす道 — バトル場を引っ込める交代。届ける道ではない
// ので ROUTE_DECLARATIONS には入れず、計画の辿りの中だけで
// 手として扱う。この番の交代は canSwitchActive が立っている
// ときだけ。次の番の交代は常にできるものとして数える。
// ============================================================

const SWITCH_STEP = {
  route: 'switch-active',
  name: 'バトル場を引っ込める交代',
  label: 'バトル場を引っ込めて攻撃手を上げる（交代）',
};

function switchApplication(st, sit, phase) {
  if (sit.attackerInActive || st.switched) return null;
  if (phase === 'A' && !sit.canSwitchActive) return null;
  const next = cloneState(st);
  next.switched = true;
  next.steps.push({ ...SWITCH_STEP });
  return next;
}

// ============================================================
// 計画の辿り — この番の手 (前缀) と次の番の手 (残り) の組で、
// 次の番に攻撃まで届く組を探す。判断はしない。
// 前缀は番を終える道で止まるが、そこから次の番へは移れる。
// 次の番では、番を終える道で完成しても攻撃はその次の番に
// なるので、計画としては数えない。
// ============================================================

function searchBestPlan(sit) {
  const cost = sit.cost || [];
  let best = null;
  const consider = (cand) => {
    if (!best) { best = cand; return; }
    const totalA = cand.thisTurnSteps.length + cand.nextTurnSteps.length;
    const totalB = best.thisTurnSteps.length + best.nextTurnSteps.length;
    if (totalA < totalB) { best = cand; return; }
    // 同じ長さなら、この番に進める手が多い方 (段取りをこの番に
    // 寄せる方) を取る。
    if (totalA === totalB && cand.thisTurnSteps.length > best.thisTurnSteps.length) best = cand;
  };

  const dfsB = (stA) => {
    const sitB = nextTurnSit(sit);
    const dfs = (st) => {
      const cov = coverCost(st.units, cost);
      if (!cov.remaining.length && !st.turnEndedBy && (sit.attackerInActive || st.switched)) {
        consider({ thisTurnSteps: stA.steps, nextTurnSteps: st.steps });
      }
      if (st.turnEndedBy) return;
      for (const route of ROUTE_DECLARATIONS) {
        if (route.kind === '運に懸かる道') continue;
        if (st.usedRoutes.has(route.id)) continue;
        for (const next of route.applications(st, sitB)) dfs(next);
      }
      const sw = switchApplication(st, sit, 'B');
      if (sw) dfs(sw);
    };
    dfs(nextTurnState(stA));
  };

  const dfsA = (st) => {
    dfsB(st);
    if (st.turnEndedBy) return;
    for (const route of ROUTE_DECLARATIONS) {
      if (route.kind === '運に懸かる道') continue;
      if (st.usedRoutes.has(route.id)) continue;
      for (const next of route.applications(st, sit)) dfsA(next);
    }
    const sw = switchApplication(st, sit, 'A');
    if (sw) dfsA(sw);
  };

  dfsA(initialState(sit));
  return best;
}

// ============================================================
// 壊れやすさ — 計画の前提の体が、次の相手の番に倒される
// 見込み。相手の番の間バトル場にいる体だけが対象になる
// (この番に交代で上げた体を含む。次の番に上げる体は、相手の
// 番の間はまだベンチにいる)。
// ============================================================

function judgeFragility(sit, plan, hp) {
  const threat = sit.opponentThreatDamage;
  if (threat == null || hp == null) {
    return { fragile: false, detail: '相手のバトル場の情報が無いので、壊れやすさは数えない' };
  }
  const exposed = sit.attackerInActive || plan.thisTurnSteps.some(s => s.route === 'switch-active');
  if (!exposed) {
    return { fragile: false, detail: '相手の番の間はベンチにいるので、ワザを受けない' };
  }
  if (threat >= hp) {
    return {
      fragile: true,
      detail: `相手のバトル場のワザ（${threat}ダメージ）がこの体の残りHP（${hp}）以上で、次の相手の番に倒される見込み`,
    };
  }
  return { fragile: false, detail: `相手のバトル場のワザ（${threat}ダメージ）では倒されない見込み` };
}

// ============================================================
// 届かない理由 — 2番の範囲で、何が計画を止めているかを名前で
// 答える。理由の名前は4つ: 前提が立たない / 権利が足りない /
// 届け先が合わない / 前提を作る手がもう無い。
// ============================================================

function planBlockers(sit, missing) {
  const reasons = [];
  const trashWanted = (sit.trashBasics || [])
    .filter(t => missing.includes(t) || missing.includes('colorless'));

  if (sit.handDde > 0 && !sit.attackerIsDragon) {
    reasons.push({ name: '前提が立たない', detail: 'ダブルドラゴンエネルギーはドラゴンポケモンにしかつけられない' });
  }
  if (missing.includes('grass') && sit.leafeonOnField !== false && !sit.deckHasGrass) {
    reasons.push({ name: '前提が立たない', detail: 'りょくかさいぼう: 山札に基本草が残っていない' });
  }
  if (trashWanted.length) {
    if (sit.kibanaInHand === false) {
      reasons.push({ name: '前提が立たない', detail: 'キバナ: 手札にキバナが無い' });
    } else if (!sit.knockedOutLastTurn) {
      reasons.push({
        name: '前提が立たない',
        detail: 'キバナ: 前の相手の番に自分のポケモンがきぜつしていない（次の番の前提は相手の番しだいで、計画には数えられない）',
      });
    }
    if (sit.kiaiAvailable !== false && sit.attackerInActive) {
      reasons.push({ name: '届け先が合わない', detail: 'きあいをいれる: ベンチポケモンにしか届かない' });
    }
    if (!(sit.rights || {}).vstar) {
      reasons.push({
        name: '前提を作る手がもう無い',
        detail: 'レガシースターはもう使った（トラッシュのエネルギーを手札に戻す道が無い）',
      });
    }
  }
  // 手貼りだけで届かせる場合の、2番ぶんの手貼り権の数。
  const attachOpportunities = ((sit.rights || {}).attach === false ? 0 : 1) + 1;
  const otherRoutes = (sit.leafeonOnField !== false && sit.deckHasGrass)
    || (sit.handDde > 0 && sit.attackerIsDragon)
    || trashWanted.length > 0;
  if (!otherRoutes && missing.length > attachOpportunities) {
    reasons.push({
      name: '権利が足りない',
      detail: `手貼り権はこの番と次の番で${attachOpportunities}回までで、欠け${missing.length}枠に届かない`,
    });
  }
  if (!reasons.length) {
    reasons.push({ name: '前提が立たない', detail: '2番の範囲で、届ける道の前提がそろわない' });
  }
  return reasons;
}

// ============================================================
// 解き手 — tracePlan。答えは3つに名前を付ける。else は置かない。
// ============================================================

export function tracePlan(situation) {
  const sit = situation;
  const missing = declareMissing(sit);

  if (!missing.length) {
    return {
      kind: 'この番に届く', label: 'この番に届く連なりがある',
      missing, chain: [], attackAfter: true, plans: [], reasons: [],
      note: '既に届いている（欠けが無い）',
    };
  }

  // この番に届く連なりは、従来の解き手に委ねる。ただし攻撃手が
  // ベンチにいて、この番に交代もできない場面では、エネルギーが
  // そろってもこの番は攻撃できないので、委ねない (計画の側で
  // 読む)。
  let gamble = null;
  if (sit.attackerInActive || sit.canSwitchActive) {
    const now = traceRouteChain(sit);
    if (now.kind === '届く') {
      const chain = (!sit.attackerInActive && sit.canSwitchActive)
        ? [{ ...SWITCH_STEP }, ...now.chain]
        : now.chain;
      return {
        kind: 'この番に届く', label: 'この番に届く連なりがある',
        missing, chain, attackAfter: now.attackAfter, plans: [], reasons: [],
        note: now.note,
      };
    }
    if (now.kind === '運に懸かる') gamble = now;
  }

  // 次の番に届く連なり (計画) を、攻撃手ごとに探す。
  const targets = [{
    key: 'active',
    label: sit.attackerInActive ? 'バトル場の攻撃手' : 'ベンチの攻撃手',
    sit, hp: sit.attackerHp,
  }];
  if (sit.benchAttacker) {
    targets.push({
      key: 'bench',
      label: 'ベンチの予備の攻撃手',
      sit: {
        ...sit,
        attachedUnits: sit.benchAttacker.attachedUnits || [],
        attackerIsDragon: sit.benchAttacker.attackerIsDragon,
        attackerInActive: false,
      },
      hp: sit.benchAttacker.hp,
    });
  }

  const plans = [];
  for (const t of targets) {
    const found = searchBestPlan(t.sit);
    if (!found) continue;
    const plan = {
      target: t.key,
      targetLabel: t.label,
      thisTurnSteps: found.thisTurnSteps,
      nextTurnSteps: found.nextTurnSteps,
    };
    plan.fragility = judgeFragility(t.sit, plan, t.hp);
    plans.push(plan);
  }
  // 壊れにくい計画を先に並べる。同点は手の少ない方。
  plans.sort((a, b) => {
    if (a.fragility.fragile !== b.fragility.fragile) return a.fragility.fragile ? 1 : -1;
    return (a.thisTurnSteps.length + a.nextTurnSteps.length)
      - (b.thisTurnSteps.length + b.nextTurnSteps.length);
  });

  if (plans.length) {
    return {
      kind: '次の番に届く', label: '次の番に届く連なりがある（計画）',
      missing, chain: [], attackAfter: false, plans, plan: plans[0], reasons: [],
      note: plans.length > 1
        ? `計画は${plans.length}組ある（壊れにくい順）`
        : 'この番に進める一手と、次の番に完成させる残りの手の組',
    };
  }

  // 確実な計画が無いときだけ、この番の運に懸かる道を残す。
  if (gamble) {
    return { ...gamble, plans: [], note: gamble.note };
  }

  const reasons = planBlockers(sit, missing);
  return {
    kind: '届かない', label: '届かない',
    missing, chain: [], attackAfter: false, plans: [], reasons,
    note: reasons.map(r => `${r.name}（${r.detail}）`).join('／'),
  };
}
