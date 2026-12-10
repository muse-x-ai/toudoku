// 勝つルートの言葉 — 「この番に届く連なり」の申告 (試作, 2026-12-08)
//
// 設計メモ files/winning-route-vocabulary-design.md と草案
// files/winning-route-declarations-c2-draft.md に基づく試作。
// ベータ本体 (relations.mjs / harness.mjs) には接続していない。
//
// ベータは1手ずつ重み付きの距離で測るため、単独では完成しない
// 手の組み合わせ — 手貼り→特性→キバナ のような「この番に完成
// まで届く手の連なり」 — が見えない。この試作は、その連なりを
// 宣言として表す:
//
//   1. 届ける道の1本ごとに、持つ側が5項目を申告する
//      (届けるもの / 届け先 / 前提 / 代償と権利 / 順序の縛り)。
//      数え方はエネルギーの枚数ではなく「払える枠」で、
//      ダブルドラゴンエネルギーは全部のタイプの2枠。
//   2. 攻撃手の側は「あと何枠、何のタイプが欠けているか」
//      (欠け) だけを申告する。
//   3. 辿り方 (traceRouteChain) は判断ではなく辿りだけ:
//      欠けを埋め切る道の組を探す。前提は、既に立っているか、
//      連なりの中の先の道 (前提を作る道を含む) が立てるもの
//      だけを許す。権利が重なる組は組にならない。番を終える
//      道は連なりの最後に1本だけ。
//   4. 答えは3つに名前を付ける —「この番に届く連なりがある」
//      「途中まで届く連なり」「届かない (理由つき)」。else は
//      置かない。てんのさけびは「運に懸かる道」として区別し、
//      確実に届く連なりが無いときだけ賭けとして名前を付ける。
//
// 入力は抽象化した「届けの状況」で、エンジンの盤面には触らない:
//   {
//     cost: ['grass','grass','fire'],   // 払いたいワザの払い方
//     attachedUnits: ['grass','*'],     // ついているエネルギーの枠
//                                       // ('*' はダブルドラゴン
//                                       //  エネルギーの万能の枠)
//     handBasics: ['fire'],             // 手札の基本エネルギーの種類
//     handDde: 0,                       // 手札のダブルドラゴン
//                                       // エネルギーの枚数
//     deckHasGrass: true,               // 山札に基本草が残っているか
//     trashBasics: ['fire'],            // トラッシュの基本エネルギー
//     knockedOutLastTurn: true,         // 前の相手の番に自分の
//                                       // ポケモンがきぜつしたか
//     rights: { attach, supporter, vstar },  // 権利の残り
//     attackerInActive: true,           // 攻撃手がバトル場にいるか
//     attackerIsDragon: true,           // 攻撃手がドラゴンか
//                                       // (ダブルドラゴンエネルギー
//                                       //  をつけられるか)
//     canTenNoSakebi: false,            // レジドラゴVがバトル場に
//                                       // いて「てんのさけび」を
//                                       // 使えるか
//     legacyMillBasics: ['fire'],       // 推定: レガシースターで
//                                       // 山札の上7枚を送ったとき
//                                       // トラッシュに増える基本
//                                       // エネルギーの種類 (任意。
//                                       // 事実ではなく推定として
//                                       // 申告に含める)
//     trashDde: 0,                      // トラッシュのダブル
//                                       // ドラゴンエネルギーの枚数
//                                       // (レガシースターの回収で
//                                       // 手札に戻せる。統合時に追加)
//     kibanaInHand: true,               // キバナが手札にあるか
//                                       // (未指定ならあるものとして
//                                       // 読む — 試作の検証用)
//     leafeonOnField: true,             // リーフィアVが場にいて、
//                                       // 特性がこの番まだ使えるか
//                                       // (未指定なら使えるものと
//                                       // して読む)
//     kiaiAvailable: true,              // きあいをいれるがこの番に
//                                       // 使えるか (イキリンコexが
//                                       // バトル場にいるか。未指定
//                                       // なら使えるものとして読む)
//   }

const TYPE_LABEL = { grass: '草', fire: '炎', colorless: '無色', '*': '全タイプ' };
const typeName = (t) => TYPE_LABEL[t] || t;

// 払える枠の突き合わせ (エンジンの matchCostUnits と同じ数え方:
// タイプの指定は自分のタイプの枠から払い、余った指定に万能の枠を
// 使う)。戻り値: 払えた枠数と、残った払い方 (欠け)。
export function coverCost(units, cost) {
  const used = new Array(units.length).fill(false);
  const remaining = [];
  const ordered = [...cost].sort((a, b) => (a === 'colorless' ? 1 : 0) - (b === 'colorless' ? 1 : 0));
  for (const c of ordered) {
    let idx = -1;
    if (c !== 'colorless') idx = units.findIndex((u, i) => !used[i] && u === c);
    if (idx < 0) idx = units.findIndex((u, i) => !used[i] && (u === '*' || c === 'colorless'));
    if (idx < 0) remaining.push(c);
    else used[idx] = true;
  }
  return { matched: cost.length - remaining.length, remaining };
}

// 攻撃手の申告 — 欠け (あと何枠、何のタイプか)。
export function declareMissing(situation) {
  return coverCost(situation.attachedUnits || [], situation.cost || []).remaining;
}

// ============================================================
// 道の申告 — 届ける道6本と、前提を作る道 (レガシースター)、
// 運に懸かる道 (てんのさけび)。
// 各道は5項目の文章と、辿りで使う applications (状況の写しを
// 受け取り、その道を使った後の状況の候補を返す) を一緒に持つ。
// 状況の写し: { units, handBasics, handDde, trashBasics,
//   deckHasGrass, rights, steps, usedRoutes, turnEndedBy }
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

function applyStep(st, route, label, mutate) {
  const next = cloneState(st);
  mutate(next);
  next.usedRoutes.add(route.id);
  next.steps.push({ route: route.id, name: route.name, label });
  return next;
}

// トラッシュの基本エネルギーから1〜2枚の選び方 (重複は種類の
// 組で除く)。
function pickSubsets(types, max) {
  const out = [];
  const seen = new Set();
  const rec = (start, chosen) => {
    if (chosen.length) {
      const key = [...chosen].sort().join(',');
      if (!seen.has(key)) { seen.add(key); out.push([...chosen]); }
    }
    if (chosen.length >= max) return;
    for (let i = start; i < types.length; i++) rec(i + 1, [...chosen, types[i]]);
  };
  rec(0, []);
  return out;
}

export const ROUTE_DECLARATIONS = [
  {
    id: 'attach-basic',
    name: '手貼り',
    kind: '届ける道',
    delivers: '手札の基本エネルギー1枠',
    target: '場の全員',
    premises: 'なし',
    rights: '手貼り権（番に1回）',
    order: 'なし',
    applications(st, sit) {
      if (!st.rights.attach) return [];
      const types = [...new Set(st.handBasics)];
      return types.map(t => applyStep(st, this, `手貼り（基本${typeName(t)}エネルギー）`, (n) => {
        n.units.push(t);
        n.handBasics.splice(n.handBasics.indexOf(t), 1);
        n.rights.attach = false;
      }));
    },
  },
  {
    id: 'attach-dde',
    name: '手貼り（ダブルドラゴンエネルギー）',
    kind: '届ける道',
    delivers: '全部のタイプの2枠',
    target: 'ドラゴンポケモンだけ',
    premises: 'つける先がドラゴンであること',
    rights: '手貼り権（番に1回）でつける1枚',
    order: 'なし',
    applications(st, sit) {
      if (!st.rights.attach || st.handDde <= 0 || !sit.attackerIsDragon) return [];
      return [applyStep(st, this, '手貼り（ダブルドラゴンエネルギー＝2枠）', (n) => {
        n.units.push('*', '*');
        n.handDde -= 1;
        n.rights.attach = false;
      })];
    },
  },
  {
    id: 'leafeon-ability',
    name: 'りょくかさいぼう',
    kind: '届ける道',
    delivers: '山札の基本草エネルギー1枠',
    target: '場の全員',
    premises: '山札に基本草が残っていること',
    rights: '使うと番が終わる',
    order: '連なりの最後',
    applications(st, sit) {
      if (sit.leafeonOnField === false) return [];
      if (!st.deckHasGrass || st.turnEndedBy) return [];
      return [applyStep(st, this, 'りょくかさいぼう（基本草1枠、番が終わる）', (n) => {
        n.units.push('grass');
        n.turnEndedBy = this.id;
      })];
    },
  },
  {
    id: 'kibana',
    name: 'キバナ',
    kind: '届ける道',
    delivers: 'トラッシュの基本エネルギー1枠（＋山札から好きなカード1枚を手札へ）',
    target: '場の全員',
    premises: '前の相手の番に自分のポケモンがきぜつしていること。トラッシュに基本エネルギーがあること',
    rights: 'サポート権（番に1枚）',
    order: 'なし。前提の「トラッシュに基本エネルギー」は、先の道（レガシースター）が作れる',
    applications(st, sit) {
      if (sit.kibanaInHand === false) return [];
      if (!st.rights.supporter || !sit.knockedOutLastTurn) return [];
      const types = [...new Set(st.trashBasics)];
      return types.map(t => applyStep(st, this, `キバナ（トラッシュの基本${typeName(t)}エネルギーをつける）`, (n) => {
        n.units.push(t);
        n.trashBasics.splice(n.trashBasics.indexOf(t), 1);
        n.rights.supporter = false;
      }));
    },
  },
  {
    id: 'kiai-wo-ireru',
    name: 'きあいをいれる',
    kind: '届ける道',
    // 印刷テキスト (イキリンコex SV2P 065/071): きあいをいれる は
    // ワザ［無］20。「自分のトラッシュから基本エネルギーを2枚
    // まで選び、ベンチポケモン1匹につける」。ワザなので使うと
    // その番の攻撃はこれになり、番が終わる。草案
    // (winning-route-declarations-c2-draft.md) は「特性」と
    // 書いているが、印刷テキストと設計メモ§3 がワザで一致する
    // ので、ワザとして申告する (報告に明記)。
    delivers: 'トラッシュの基本エネルギー2枚まで',
    target: 'ベンチポケモン1匹だけ（バトル場には届かない）',
    premises: 'トラッシュに基本エネルギーがあること',
    rights: 'ワザ（攻撃として使う。その番の攻撃はこれになる）',
    order: '連なりの最後（攻撃で番が終わる）',
    applications(st, sit) {
      if (sit.kiaiAvailable === false) return [];
      if (sit.attackerInActive || st.turnEndedBy) return [];
      return pickSubsets(st.trashBasics, 2).map(pick => applyStep(st, this,
        `きあいをいれる（トラッシュの基本エネルギー${pick.map(typeName).join('・')}をベンチの攻撃手へ、番が終わる）`, (n) => {
          for (const t of pick) {
            n.units.push(t);
            n.trashBasics.splice(n.trashBasics.indexOf(t), 1);
          }
          n.turnEndedBy = this.id;
        }));
    },
  },
  {
    id: 'legacy-star',
    name: 'レガシースター',
    kind: '前提を作る道',
    delivers: 'エネルギーそのものは届けない。山札の上7枚をトラッシュへ送り、トラッシュから2枚まで手札に戻すことで、他の道の前提を作る',
    target: '—',
    premises: 'レジドラゴVSTARが場にいること（権利の残りに含めて抽象化する）',
    rights: 'VSTARパワー（対戦中1回）',
    order: '前提を使う道より先',
    applications(st, sit) {
      if (!st.rights.vstar) return [];
      const out = [];
      // 送り: トラッシュに基本エネルギーが増え、キバナの前提が
      // 立つ。増える種類は推定 (入力の legacyMillBasics) による。
      if (Array.isArray(sit.legacyMillBasics) && sit.legacyMillBasics.length) {
        out.push(applyStep(st, this,
          `レガシースター（山札の上7枚をトラッシュへ送り、基本${sit.legacyMillBasics.map(typeName).join('・')}エネルギーがトラッシュに増える＝キバナの前提を作る）`, (n) => {
            n.trashBasics.push(...sit.legacyMillBasics);
            n.rights.vstar = false;
          }));
      }
      // 回収: トラッシュのエネルギーを手札に戻し、手貼りの
      // 材料を作る。基本エネルギー2枚まで、または基本1枚と
      // ダブルドラゴンエネルギー1枚、またはダブルドラゴン
      // エネルギー1枚 (戻せるのは2枚まで — 統合時にダブル
      // ドラゴンエネルギーの回収を足した。サイクル56・58の
      // 実例がこの回収を軸にしていたため)。
      const retrieves = pickSubsets(st.trashBasics, 2).map(pick => ({ basics: pick, dde: 0 }));
      if ((st.trashDde || 0) > 0) {
        retrieves.push({ basics: [], dde: 1 });
        for (const pick of pickSubsets(st.trashBasics, 1)) retrieves.push({ basics: pick, dde: 1 });
      }
      for (const r of retrieves) {
        const parts = [...r.basics.map(t => `基本${typeName(t)}エネルギー`), ...(r.dde ? ['ダブルドラゴンエネルギー'] : [])];
        out.push(applyStep(st, this,
          `レガシースター（トラッシュの${parts.join('・')}を手札に戻す＝手貼りの材料を作る）`, (n) => {
            for (const t of r.basics) {
              n.trashBasics.splice(n.trashBasics.indexOf(t), 1);
              n.handBasics.push(t);
            }
            if (r.dde) { n.trashDde -= 1; n.handDde += 1; }
            n.rights.vstar = false;
          }));
      }
      return out;
    },
  },
  {
    id: 'ten-no-sakebi',
    name: 'てんのさけび',
    kind: '運に懸かる道',
    delivers: '山札の上3枚の中にあるエネルギー全部（枚数もタイプもその3枚しだい）',
    target: '自分だけ（レジドラゴV自身）',
    premises: 'レジドラゴVがバトル場にいること',
    rights: 'ワザ（その番の攻撃を使う。借りるワザとは両立しない）',
    order: '連なりの最後（攻撃で番が終わる）',
    // 辿りには入れない。確実に届く連なりが無いときだけ、
    // traceRouteChain が賭けとして名前を付ける。
    applications() { return []; },
  },
];

const ROUTE_BY_ID = new Map(ROUTE_DECLARATIONS.map(r => [r.id, r]));

// ============================================================
// 届かない理由 — 道ごとに、何がその道を止めているかを名前で
// 答える。理由の名前は3つ: 前提が立たない / 権利が足りない /
// 届け先が合わない。前提は、前提を作る道で立てられるものは
// 理由にしない (辿りの中で立つ)。
// ============================================================

function routeBlockers(sit, missing) {
  const reasons = [];
  const wants = (types) => types.some(t => t === '*' || missing.includes(t) || missing.includes('colorless'));
  const millCanFeed = !!(sit.rights.vstar && Array.isArray(sit.legacyMillBasics) && sit.legacyMillBasics.length);
  const trashTypes = sit.trashBasics.length ? sit.trashBasics : (millCanFeed ? sit.legacyMillBasics : []);

  // 手貼り (基本 / ダブルドラゴンエネルギー)
  if ((sit.handBasics.length && wants(sit.handBasics)) || (sit.handDde > 0 && sit.attackerIsDragon)) {
    if (!sit.rights.attach) reasons.push({ name: '権利が足りない', detail: '手貼り権はもう使った' });
  }
  if (sit.handDde > 0 && !sit.attackerIsDragon) {
    reasons.push({ name: '前提が立たない', detail: 'ダブルドラゴンエネルギーはドラゴンポケモンにしかつけられない' });
  }
  // りょくかさいぼう
  if (wants(['grass']) && !sit.deckHasGrass) {
    reasons.push({ name: '前提が立たない', detail: 'りょくかさいぼう: 山札に基本草が残っていない' });
  }
  // キバナ
  if (sit.kibanaInHand === false && trashTypes.length && wants(trashTypes)) {
    reasons.push({ name: '前提が立たない', detail: 'キバナ: 手札にキバナが無い' });
  }
  if (sit.kibanaInHand !== false && trashTypes.length && wants(trashTypes)) {
    if (!sit.rights.supporter) reasons.push({ name: '権利が足りない', detail: 'キバナ: サポート権はもう使った' });
    if (!sit.knockedOutLastTurn) reasons.push({ name: '前提が立たない', detail: 'キバナ: 前の相手の番に自分のポケモンがきぜつしていない' });
    if (!sit.trashBasics.length && !millCanFeed) reasons.push({ name: '前提が立たない', detail: 'キバナ: トラッシュに基本エネルギーが無く、作る道も無い' });
  }
  // きあいをいれる
  if (trashTypes.length && wants(trashTypes)) {
    if (sit.attackerInActive) reasons.push({ name: '届け先が合わない', detail: 'きあいをいれる: ベンチポケモンにしか届かない' });
    if (!sit.trashBasics.length && !millCanFeed) reasons.push({ name: '前提が立たない', detail: 'きあいをいれる: トラッシュに基本エネルギーが無い' });
  }
  return reasons;
}

// ============================================================
// 辿り方 — 欠けを埋める道の組を探す。判断はしない。
// ============================================================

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
  };
}

function betterComplete(a, b) {
  if (!b) return true;
  if (a.attackAfter !== b.attackAfter) return a.attackAfter;
  return a.steps.length < b.steps.length;
}

function betterPartial(a, b) {
  if (!b) return true;
  if (a.matched !== b.matched) return a.matched > b.matched;
  if (a.attackAfter !== b.attackAfter) return a.attackAfter;
  return a.steps.length < b.steps.length;
}

export function traceRouteChain(situation) {
  const sit = situation;
  const cost = sit.cost || [];
  const missing0 = declareMissing(sit);
  if (!missing0.length) {
    return {
      kind: '届く', label: 'この番に届く連なりがある',
      missing: [], chain: [], attackAfter: true, remaining: [], reasons: [],
      note: '既に届いている（欠けが無い）',
    };
  }

  let bestComplete = null;
  let bestPartial = null;
  const dfs = (st) => {
    const cov = coverCost(st.units, cost);
    const cand = {
      steps: st.steps, matched: cov.matched, remaining: cov.remaining,
      attackAfter: !st.turnEndedBy, turnEndedBy: st.turnEndedBy,
    };
    if (cov.matched === cost.length) {
      if (betterComplete(cand, bestComplete)) bestComplete = cand;
    } else if (cov.matched > coverCost(sit.attachedUnits || [], cost).matched) {
      if (betterPartial(cand, bestPartial)) bestPartial = cand;
    }
    // 番を終える道を使った後は、連なりを伸ばせない。
    if (st.turnEndedBy) return;
    for (const route of ROUTE_DECLARATIONS) {
      if (route.kind === '運に懸かる道') continue;
      if (st.usedRoutes.has(route.id)) continue;
      for (const next of route.applications(st, sit)) dfs(next);
    }
  };
  dfs(initialState(sit));

  if (bestComplete) {
    return {
      kind: '届く', label: 'この番に届く連なりがある',
      missing: missing0, chain: bestComplete.steps,
      attackAfter: bestComplete.attackAfter,
      remaining: [], reasons: [],
      note: bestComplete.attackAfter
        ? '連なりの後に攻撃できる'
        : `連なりが${ROUTE_BY_ID.get(bestComplete.turnEndedBy)?.name}で終わるため、この番は攻撃できない`,
    };
  }

  // 運に懸かる道: 確実に届く連なりが無いときだけ、賭けとして
  // 名前を付ける。前段に番を終えない途中までの連なりがあれば、
  // その後に置く。
  if (sit.canTenNoSakebi && sit.attackerInActive) {
    const prefix = bestPartial && !bestPartial.turnEndedBy ? bestPartial.steps : [];
    return {
      kind: '運に懸かる', label: '運に懸かる道（てんのさけび）しかない',
      missing: missing0,
      chain: [...prefix, { route: 'ten-no-sakebi', name: 'てんのさけび', label: 'てんのさけび（山札の上3枚にエネルギーがあれば届く。運に懸かる）' }],
      attackAfter: false,
      remaining: bestPartial ? bestPartial.remaining : missing0,
      reasons: [],
      note: '届くかどうかは山札の上3枚しだい。事実ではなく賭けとして名前を付ける',
    };
  }

  if (bestPartial) {
    return {
      kind: '途中まで届く', label: '途中まで届く連なり',
      missing: missing0, chain: bestPartial.steps,
      attackAfter: bestPartial.attackAfter,
      remaining: bestPartial.remaining, reasons: [],
      note: `あと${bestPartial.remaining.length}枠（${bestPartial.remaining.map(typeName).join('・')}）で止まる`,
    };
  }

  let reasons = routeBlockers(sit, missing0);
  if (!reasons.length) {
    reasons = [{ name: '届くタイプが欠けに合わない', detail: '使える道はあるが、届くエネルギーのタイプが欠けに合わない' }];
  }
  return {
    kind: '届かない', label: '届かない',
    missing: missing0, chain: [], attackAfter: false,
    remaining: missing0, reasons,
    note: reasons.map(r => `${r.name}（${r.detail}）`).join('／'),
  };
}
