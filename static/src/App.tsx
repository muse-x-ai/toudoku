import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, DECK_LIST, type ApiResponse } from "./api";
import { CARD_IMAGE_URLS } from "./cardImages";

// ---- types (from the server action contracts) ----

type Meta = ApiResponse<typeof api, "get_meta">;
type Payload = ApiResponse<typeof api, "get_state">;
type StartPayload = ApiResponse<typeof api, "start_game">;
type View = Payload["view"];
type Obs = View["obs"];
type Side = Obs["self"];
type Poke = NonNullable<Side["active"]>;
type CardRef = Side["trash"][number];
type GameOption = View["options"][number];
type LogLine = Payload["lines"][number];
type CardInfo = Meta["cardInfo"][string];

const FRAME_MS = 450;
const GAME_ID_KEY = "toudoku-game-id";

// ---- Pokémon type chips ----

const TYPE_STYLE: Record<string, { bg: string; fg: string; label: string }> = {
  grass: { bg: "#5dbb4d", fg: "#ffffff", label: "草" },
  fire: { bg: "#f2762e", fg: "#ffffff", label: "炎" },
  water: { bg: "#3d8bdb", fg: "#ffffff", label: "水" },
  lightning: { bg: "#f7cf2e", fg: "#5c4a00", label: "雷" },
  psychic: { bg: "#a65fc0", fg: "#ffffff", label: "超" },
  fighting: { bg: "#b0722e", fg: "#ffffff", label: "闘" },
  darkness: { bg: "#3c4a63", fg: "#ffffff", label: "悪" },
  metal: { bg: "#9aa7b4", fg: "#ffffff", label: "鋼" },
  fairy: { bg: "#f2a7c3", fg: "#7a2449", label: "妖" },
  dragon: { bg: "#5a54c9", fg: "#ffffff", label: "龍" },
  colorless: { bg: "#e8e4da", fg: "#5c5747", label: "無" },
};

function typeOf(info: CardInfo | undefined): string {
  return info?.type ?? info?.energyType ?? "colorless";
}

function TypeChip({ type, size = 18 }: { type: string; size?: number }) {
  const s = TYPE_STYLE[type] ?? TYPE_STYLE["colorless"]!;
  return (
    <span
      className="inline-flex items-center justify-center rounded-full font-bold shrink-0"
      style={{
        background: s.bg,
        color: s.fg,
        width: size,
        height: size,
        fontSize: size * 0.62,
        boxShadow: "inset 0 -2px 3px rgba(0,0,0,0.18)",
      }}
      aria-label={`タイプ ${s.label}`}
    >
      {s.label}
    </span>
  );
}

const STATUS_LABEL: Record<string, string> = {
  poisoned: "どく",
  burned: "やけど",
  asleep: "ねむり",
  confused: "こんらん",
  paralyzed: "まひ",
};

// ---- card face (image or Pocket-style text tile) ----

function CardFace({
  def,
  meta,
  width,
  dim,
  fill,
}: {
  def: string;
  meta: Meta;
  // number = fixed px width; string = CSS width with the card aspect
  // ratio deciding the height; fill = height-driven (fills its box).
  width: number | string;
  dim?: boolean;
  fill?: boolean;
}) {
  const file = meta.cardImages[def];
  const url = file ? CARD_IMAGE_URLS[file] : undefined;
  const info = meta.cardInfo[def];
  const fixed = typeof width === "number" && !fill;
  const height = fixed ? Math.round((width * 614) / 440) : undefined;
  const sizeStyle: React.CSSProperties = fill
    ? { width: "100%", height: "100%", display: "block" }
    : fixed
      ? { width, height }
      : { width, aspectRatio: "440 / 614" };
  if (url) {
    return (
      <img
        src={url}
        alt={info?.name ?? def}
        width={fixed ? width : undefined}
        height={height}
        draggable={false}
        className="rounded-[8px] select-none"
        style={{
          ...sizeStyle,
          objectFit: "cover",
          opacity: dim ? 0.45 : 1,
          boxShadow: "0 3px 8px rgba(23,58,94,0.28)",
        }}
      />
    );
  }
  // Text tile for defs with no bundled image.
  const t = typeOf(info);
  const ts = TYPE_STYLE[t] ?? TYPE_STYLE["colorless"]!;
  return (
    <div
      className="rounded-[8px] select-none flex flex-col overflow-hidden"
      style={{
        ...sizeStyle,
        opacity: dim ? 0.45 : 1,
        background: "linear-gradient(160deg,#ffffff 0%,#eaf6ff 100%)",
        border: `2px solid ${ts.bg}`,
        boxShadow: "0 3px 8px rgba(23,58,94,0.28)",
      }}
      role="img"
      aria-label={info?.name ?? def}
    >
      <div
        className="flex items-center justify-between px-1.5 py-1"
        style={{ background: ts.bg, color: ts.fg }}
      >
        <span className="text-[10px] font-bold leading-tight truncate">
          {info?.name ?? def}
        </span>
        {info?.hp != null && (
          <span className="text-[10px] font-black shrink-0 ml-1">
            HP{info.hp}
          </span>
        )}
      </div>
      <div className="flex-1 flex items-center justify-center">
        <span style={{ transform: "scale(2.2)" }}>
          <TypeChip type={t} />
        </span>
      </div>
      <div className="px-1.5 pb-1 text-[9px] text-[#5b7a99] leading-tight line-clamp-3">
        {info?.attacks?.[0]
          ? `${info.attacks[0].name}${info.attacks[0].damage ? ` ${info.attacks[0].damage}` : ""}`
          : (info?.text ?? "")}
      </div>
    </div>
  );
}

// ---- Pokémon on the field ----

function EnergyChips({ defs, meta }: { defs: string[]; meta: Meta }) {
  if (!defs.length) return null;
  return (
    <div className="flex flex-wrap gap-[2px] justify-center">
      {defs.map((d, i) => (
        <TypeChip key={`${d}-${i}`} type={typeOf(meta.cardInfo[d])} size={16} />
      ))}
    </div>
  );
}

function PokeTile({
  poke,
  meta,
  large,
  fill,
  fluid,
  selected,
  onTap,
}: {
  poke: Poke;
  meta: Meta;
  large?: boolean;
  // fill: the card takes the height its flex parent offers (active slot).
  fill?: boolean;
  // fluid: the card takes the width of its grid cell (bench row).
  fluid?: boolean;
  selected?: boolean;
  onTap?: () => void;
}) {
  const info = meta.cardInfo[poke.def];
  const maxHp = info?.hp ?? poke.hp;
  const remain = Math.max(0, maxHp - poke.damage);
  const pct = maxHp > 0 ? Math.max(0, Math.min(100, (remain / maxHp) * 100)) : 0;
  const width = large ? 148 : 64;
  const content = (
    <div
      className="relative flex flex-col items-center gap-1"
      style={
        fill
          ? { height: "100%", width: "100%" }
          : fluid
            ? { width: "100%", maxWidth: "min(68px, 7dvh)" }
            : { width: large ? 168 : 76 }
      }
    >
      <div
        className="relative rounded-[10px]"
        style={{
          outline: selected ? "3px solid #ffc61a" : "none",
          outlineOffset: 2,
          borderRadius: 10,
          ...(fill
            ? {
                // The wrapper is the aspect box: its height comes from the
                // flex share, its width from the card ratio, and the face
                // fills it. Sizing the img by height% + aspect-ratio
                // instead collapsed/crop-cropped it in WebKit.
                flex: "1 1 0",
                minHeight: 0,
                aspectRatio: "440 / 614",
                maxWidth: "100%",
              }
            : null),
        }}
      >
        <CardFace
          def={poke.def}
          meta={meta}
          width={fluid ? "100%" : width}
          fill={fill}
        />
        {poke.damage > 0 && (
          <span
            className="absolute -top-2 -right-2 rounded-full px-1.5 py-0.5 text-[11px] font-black text-white"
            style={{
              background: "#e8402a",
              boxShadow: "0 2px 5px rgba(0,0,0,0.3)",
            }}
            aria-label={`ダメージ ${poke.damage}`}
          >
            -{poke.damage}
          </span>
        )}
        {poke.tool && (
          <span className="absolute -bottom-2 -left-2 rounded-[6px] overflow-hidden border-2 border-white shadow">
            <CardFace def={poke.tool} meta={meta} width={26} />
          </span>
        )}
        {fill && (
          // Active tile: the HP readout rides on the card's lower edge
          // (same Pocket-style overlay as the bench) so the card itself
          // gets the full height the board can offer.
          <div
            className="px-1.5 py-[3px] flex items-center gap-1"
            style={{
              position: "absolute",
              bottom: 0,
              left: 0,
              width: "100%",
              background: "rgba(255,255,255,0.88)",
              borderRadius: "0 0 8px 8px",
            }}
          >
            <span className="font-black text-[11px] text-[#173a5e] leading-none">
              {remain}
            </span>
            <div
              className="flex-1 h-[5px] rounded-full overflow-hidden"
              style={{ background: "#d7e9f7" }}
              role="progressbar"
              aria-valuenow={remain}
              aria-valuemin={0}
              aria-valuemax={maxHp}
              aria-label={`残りHP ${remain}`}
            >
              <div
                className="h-full rounded-full"
                style={{
                  width: `${pct}%`,
                  background:
                    pct > 50 ? "#43c04a" : pct > 25 ? "#f5b81d" : "#e8402a",
                  transition: "width 300ms ease",
                }}
              />
            </div>
            <span className="text-[9px] font-bold text-[#5b7a99] leading-none">
              / {maxHp}
            </span>
          </div>
        )}
      </div>
      {!large && !fill ? (
        // Bench tiles: the HP readout rides on the card's lower edge
        // (Pocket-style) so the bench row is only as tall as the card —
        // this is what lets the whole board fit a short phone viewport.
        <div
          className="px-1.5 py-[3px] flex items-center gap-1"
          style={{
            position: "absolute",
            bottom: 0,
            left: "50%",
            transform: "translateX(-50%)",
            width: fluid ? "100%" : 64,
            background: "rgba(255,255,255,0.88)",
            borderRadius: "0 0 8px 8px",
          }}
        >
          <span className="font-black text-[11px] text-[#173a5e] leading-none">
            {remain}
          </span>
          <div
            className="flex-1 h-[5px] rounded-full overflow-hidden"
            style={{ background: "#d7e9f7" }}
            role="progressbar"
            aria-valuenow={remain}
            aria-valuemin={0}
            aria-valuemax={maxHp}
            aria-label={`残りHP ${remain}`}
          >
            <div
              className="h-full rounded-full"
              style={{
                width: `${pct}%`,
                background:
                  pct > 50 ? "#43c04a" : pct > 25 ? "#f5b81d" : "#e8402a",
                transition: "width 300ms ease",
              }}
            />
          </div>
        </div>
      ) : fill ? null : (
      <div className="w-full px-0.5">
        <div className="flex items-baseline justify-center gap-1">
          <span
            className={`font-black ${large ? "text-xl" : "text-[13px]"} text-[#173a5e]`}
          >
            {remain}
          </span>
          <span className="text-[10px] font-bold text-[#5b7a99]">
            / {maxHp} HP
          </span>
        </div>
        <div
          className="h-[6px] rounded-full overflow-hidden"
          style={{ background: "#d7e9f7" }}
          role="progressbar"
          aria-valuenow={remain}
          aria-valuemin={0}
          aria-valuemax={maxHp}
          aria-label={`残りHP ${remain}`}
        >
          <div
            className="h-full rounded-full"
            style={{
              width: `${pct}%`,
              background:
                pct > 50 ? "#43c04a" : pct > 25 ? "#f5b81d" : "#e8402a",
              transition: "width 300ms ease",
            }}
          />
        </div>
      </div>
      )}
        {large && <EnergyChips defs={poke.energies} meta={meta} />}
        {large && poke.status.length > 0 && (
          <div className="flex gap-1 justify-center mt-0.5">
            {poke.status.map((s) => (
              <span
                key={s}
                className="text-[10px] font-bold rounded-full px-1.5 py-0.5 text-white"
                style={{ background: "#8a5fc0" }}
              >
                {STATUS_LABEL[s] ?? s}
              </span>
            ))}
          </div>
        )}
    </div>
  );
  if (!onTap) return content;
  return (
    <button
      type="button"
      onClick={onTap}
      aria-label={`${poke.name}（残りHP ${remain}）`}
      className="p-0 bg-transparent border-0 cursor-pointer"
      style={{ minHeight: 0, ...(fill ? { height: "100%", width: "100%" } : null) }}
    >
      {content}
    </button>
  );
}

function EmptySlot({
  label,
  width = 64,
  fill,
}: {
  label: string;
  width?: number | string;
  // fill: height-driven like CardFace's fill — the slot takes the height
  // its flex parent offers instead of a fixed pixel height, so a short
  // viewport shrinks the slot instead of letting it overlap neighbours.
  fill?: boolean;
}) {
  if (fill) {
    return (
      <div
        className="rounded-[8px] flex items-center justify-center text-[10px] font-bold text-[#8fb6d9]"
        style={{
          height: "100%",
          maxHeight: 154,
          aspectRatio: "440 / 614",
          border: "2px dashed #bcd9f2",
          background: "rgba(255,255,255,0.35)",
        }}
        aria-hidden
      >
        {label}
      </div>
    );
  }
  const fixed = typeof width === "number";
  return (
    <div
      className="rounded-[8px] flex items-center justify-center text-[10px] font-bold text-[#8fb6d9]"
      style={{
        width,
        ...(fixed
          ? { height: Math.round((width * 614) / 440) }
          : { aspectRatio: "440 / 614" }),
        border: "2px dashed #bcd9f2",
        background: "rgba(255,255,255,0.35)",
      }}
      aria-hidden
    >
      {label}
    </div>
  );
}

// ---- prizes / zone chips ----

function PrizeRow({ count }: { count: number }) {
  return (
    <div className="flex items-center gap-[3px] shrink-0" aria-label={`サイド残り ${count}枚`}>
      {Array.from({ length: 6 }, (_, i) => (
        <span
          key={i}
          className="rounded-[3px] inline-block"
          style={{
            width: 13,
            height: 18,
            background:
              i < count
                ? "linear-gradient(150deg,#3d8bdb,#2b5ea9)"
                : "rgba(255,255,255,0.5)",
            border: "1.5px solid #ffffff",
            boxShadow: "0 1px 3px rgba(23,58,94,0.25)",
          }}
        />
      ))}
      <span className="text-[11px] font-black text-[#173a5e] ml-1">
        サイド{count}
      </span>
    </div>
  );
}

function ZoneChips({
  side,
  isSelf,
  onShowZone,
}: {
  side: Side;
  isSelf: boolean;
  onShowZone: (title: string, cards: CardRef[]) => void;
}) {
  const handCount = typeof side.hand === "number" ? side.hand : side.hand.length;
  const chip =
    "rounded-full bg-white/85 px-2 py-1 text-[11px] font-bold text-[#173a5e] shadow-sm border border-[#cfe8fa] shrink-0 whitespace-nowrap";
  return (
    <div className="flex flex-nowrap gap-1.5 items-center overflow-x-auto">
      <PrizeRow count={side.prizesCount} />
      <span className={chip}>山札 {side.deckCount}</span>
      <span className={chip}>手札 {handCount}</span>
      <button
        type="button"
        className={`${chip} cursor-pointer`}
        style={{ minHeight: 28 }}
        onClick={() => onShowZone(isSelf ? "自分のトラッシュ" : "相手のトラッシュ", side.trash)}
        aria-label={`トラッシュ ${side.trash.length}枚を見る`}
      >
        トラッシュ {side.trash.length}
      </button>
      <button
        type="button"
        className={`${chip} cursor-pointer`}
        style={{ minHeight: 28 }}
        onClick={() => onShowZone(isSelf ? "自分のロストゾーン" : "相手のロストゾーン", side.lostZone)}
        aria-label={`ロストゾーン ${side.lostZone.length}枚を見る`}
      >
        ロスト {side.lostZone.length}
      </button>
      {side.vstarUsed && (
        <span className={chip} style={{ background: "#ffe9a8" }}>
          VSTAR済
        </span>
      )}
      {side.gxUsed && (
        <span className={chip} style={{ background: "#ffd7d7" }}>
          GX済
        </span>
      )}
    </div>
  );
}

// ---- prompt / option helpers ----

const PENDING_PROMPT: Record<string, string> = {
  setupActive: "バトル場に出す たねポケモンを選んでください",
  setupBench: "ベンチに出す たねポケモンを選んでください（出さなくてもOK）",
  selectCards: "カードを選んでください",
  selectPoke: "ポケモンを選んでください",
  selectAttachedEnergy: "エネルギーを選んでください",
  distribute: "ダメカンをのせるポケモンを選んでください",
  promote: "バトル場に出すポケモンを選んでください",
  trashExcessBench: "トラッシュするベンチポケモンを選んでください",
  heavyBallPrize: "サイドから手札に加える たねポケモンを選んでください",
  payRetreat: "にげるためのエネルギーを選んでください",
  confirmAbility: "特性を使いますか？",
  bonusDraw: "カードを引きますか？",
  stadiumSide: "スタジアムの向きを選んでください",
  akamatsuAssign: "手札に加えるエネルギーを選んでください",
};

// Option kinds rendered as wide decision buttons in a pending state;
// everything else becomes a tappable candidate tile.
const PENDING_BUTTON_KINDS = new Set([
  "selectFinish",
  "bonusDone",
  "bonusDraw",
  "setupBenchDone",
  "heavyPass",
  "confirmYes",
  "confirmNo",
  "stadiumSideBlue",
  "stadiumSideRed",
]);

function labelCardName(label: string): string {
  const idx = label.lastIndexOf(": ");
  return idx >= 0 ? label.slice(idx + 2) : label;
}

function winReasonText(reason: string | null): string {
  switch (reason) {
    case "prizes":
      return "サイドをすべて取った";
    case "deckout":
      return "山札がなくなった";
    case "noPokemon":
      return "ポケモンがすべてきぜつ";
    case "draw":
      return "引き分け";
    default:
      return reason ?? "";
  }
}

interface AttackDisplay {
  title: string;
  sub: string | null;
  cost: string[];
  damage: number;
}

function attackDisplay(
  opt: GameOption,
  activeInfo: CardInfo | undefined,
  infoByName: Map<string, CardInfo>,
): AttackDisplay {
  const label = opt.label.replace(/^ワザ: /, "");
  const m = label.match(/^(.*) → (.*) \((.+)\)$/);
  if (m) {
    const src = infoByName.get(m[3]!);
    const atk = src?.attacks.find((a) => a.name === m[2]);
    return {
      title: `${m[1]} → ${m[2]}`,
      sub: m[3]!,
      cost: atk?.cost ?? [],
      damage: atk?.damage ?? 0,
    };
  }
  const atk = activeInfo?.attacks.find((a) => a.name === label);
  return { title: label, sub: null, cost: atk?.cost ?? [], damage: atk?.damage ?? 0 };
}

// ---- main component ----

type Selection =
  | { type: "hand"; inst: string }
  | { type: "poke"; inst: string }
  | null;

export function App() {
  const [screen, setScreen] = useState<"start" | "battle">("start");
  const [deck, setDeck] = useState<string>("c1");
  const [cpuDeck, setCpuDeck] = useState<string>("c2");
  const [order, setOrder] = useState<"first" | "second">("first");
  const [meta, setMeta] = useState<Meta | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [displayObs, setDisplayObs] = useState<Obs | null>(null);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<LogLine[]>([]);
  const [logOpen, setLogOpen] = useState(false);
  const [selection, setSelection] = useState<Selection>(null);
  const [zoneSheet, setZoneSheet] = useState<{
    title: string;
    cards: CardRef[];
  } | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const timersRef = useRef<number[]>([]);
  const gameIdRef = useRef<string | null>(null);
  const logScrollRef = useRef<HTMLDivElement | null>(null);
  const resumedRef = useRef(false);

  const metaQuery = useQuery({
    queryKey: ["toudoku-meta"],
    queryFn: () => api.get_meta({}),
  });
  useEffect(() => {
    if (metaQuery.data) setMeta(metaQuery.data);
  }, [metaQuery.data]);

  const clearTimers = () => {
    for (const t of timersRef.current) window.clearTimeout(t);
    timersRef.current = [];
  };

  const consumePayload = (payload: Payload) => {
    clearTimers();
    setView(payload.view);
    setSelection(null);
    setErrorText(null);
    if (payload.lines.length) {
      setLog((prev) => [...prev, ...payload.lines]);
    }
    gameIdRef.current = payload.view.gameId;
    try {
      sessionStorage.setItem(GAME_ID_KEY, payload.view.gameId);
    } catch {
      /* storage unavailable — resume is best-effort */
    }
    const frames = payload.frames;
    if (!frames.length) {
      setDisplayObs(payload.view.obs);
      setBusy(false);
      return;
    }
    setBusy(true);
    frames.forEach((frame, i) => {
      const t = window.setTimeout(() => {
        setDisplayObs(frame);
        if (i === frames.length - 1) {
          const t2 = window.setTimeout(() => {
            setDisplayObs(payload.view.obs);
            setBusy(false);
          }, FRAME_MS);
          timersRef.current.push(t2);
        }
      }, FRAME_MS * (i + 1));
      timersRef.current.push(t);
    });
  };

  const resync = async () => {
    const gid = gameIdRef.current;
    if (!gid) return;
    try {
      const payload = await api.get_state({ gameId: gid });
      consumePayload(payload);
    } catch {
      setErrorText("対戦の読み直しに失敗しました。最初からやり直してください。");
    }
  };

  const startMutation = useMutation({
    mutationFn: async (args: {
      order: "first" | "second";
      playerDeck: string;
      cpuDeck: string;
    }) => await api.start_game(args),
    onSuccess: (payload: StartPayload) => {
      setMeta(payload.meta);
      setLog([]);
      setScreen("battle");
      consumePayload(payload);
    },
    onError: () => {
      setErrorText("対戦を始められませんでした。もう一度お試しください。");
    },
  });

  const moveMutation = useMutation({
    mutationFn: async (optionId: string) => {
      const gid = gameIdRef.current;
      if (!gid) throw new Error("no game");
      return await api.play_move({ gameId: gid, optionId });
    },
    onSuccess: (payload) => consumePayload(payload),
    onError: () => {
      setErrorText("その手は選べませんでした。最新の盤面に更新します。");
      void resync();
    },
  });

  // Resume an in-progress game after a page reload (session survives in
  // the server's memory registry while the process lives).
  useEffect(() => {
    if (resumedRef.current) return;
    resumedRef.current = true;
    let gid: string | null = null;
    try {
      gid = sessionStorage.getItem(GAME_ID_KEY);
    } catch {
      gid = null;
    }
    if (!gid) return;
    void (async () => {
      try {
        const payload = await api.get_state({ gameId: gid });
        setLog([]);
        setScreen("battle");
        consumePayload(payload);
      } catch {
        try {
          sessionStorage.removeItem(GAME_ID_KEY);
        } catch {
          /* ignore */
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const el = logScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [log, logOpen]);

  const playOption = (opt: GameOption) => {
    if (busy || moveMutation.isPending) return;
    moveMutation.mutate(opt.id);
  };

  const backToStart = () => {
    clearTimers();
    gameIdRef.current = null;
    try {
      sessionStorage.removeItem(GAME_ID_KEY);
    } catch {
      /* ignore */
    }
    setView(null);
    setDisplayObs(null);
    setLog([]);
    setSelection(null);
    setBusy(false);
    setScreen("start");
  };

  if (screen === "start" || !view || !displayObs || !meta) {
    return (
      <StartScreen
        deck={deck}
        setDeck={setDeck}
        cpuDeck={cpuDeck}
        setCpuDeck={setCpuDeck}
        order={order}
        setOrder={setOrder}
        starting={startMutation.isPending}
        metaReady={!!meta || !!metaQuery.data}
        errorText={screen === "start" ? errorText : null}
        onStart={() => {
          setErrorText(null);
          startMutation.mutate({ order, playerDeck: deck, cpuDeck });
        }}
      />
    );
  }

  return (
    <BattleScreen
      meta={meta}
      view={view}
      obs={displayObs}
      busy={busy || moveMutation.isPending}
      log={log}
      logOpen={logOpen}
      setLogOpen={setLogOpen}
      logScrollRef={logScrollRef}
      selection={selection}
      setSelection={setSelection}
      zoneSheet={zoneSheet}
      setZoneSheet={setZoneSheet}
      errorText={errorText}
      onPlay={playOption}
      onBackToStart={backToStart}
    />
  );
}

// ---- start screen ----

function deckLabelOf(id: string): string {
  return DECK_LIST.find((d) => d.id === id)?.label ?? id;
}

function StartScreen({
  deck,
  setDeck,
  cpuDeck,
  setCpuDeck,
  order,
  setOrder,
  starting,
  metaReady,
  errorText,
  onStart,
}: {
  deck: string;
  setDeck: (d: string) => void;
  cpuDeck: string;
  setCpuDeck: (d: string) => void;
  order: "first" | "second";
  setOrder: (o: "first" | "second") => void;
  starting: boolean;
  metaReady: boolean;
  errorText: string | null;
  onStart: () => void;
}) {
  const choiceCard = (
    active: boolean,
    onPick: () => void,
    title: string,
    note: string,
  ) => (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={active}
      className="flex-1 rounded-[20px] p-3.5 text-left cursor-pointer transition-transform"
      style={{
        background: active
          ? "linear-gradient(160deg,#2b7de9,#1c56b8)"
          : "#ffffff",
        color: active ? "#ffffff" : "#173a5e",
        border: active ? "3px solid #ffc61a" : "3px solid #d8ecfa",
        boxShadow: "0 6px 16px rgba(23,58,94,0.18)",
        minHeight: 92,
      }}
    >
      <div className="text-xl font-black leading-tight">{title}</div>
      <div
        className="text-[12px] font-bold mt-1 leading-snug"
        style={{ color: active ? "#dceeff" : "#5b7a99" }}
      >
        {note}
      </div>
      {active && (
        <div className="mt-2 inline-block rounded-full bg-[#ffc61a] text-[#173a5e] text-[11px] font-black px-2 py-0.5">
          選択中
        </div>
      )}
    </button>
  );
  const deckLabel = deckLabelOf(deck);
  const cpuDeckLabel = deckLabelOf(cpuDeck);
  return (
    <div className="font-round h-dvh w-full overflow-y-auto"
      style={{ background: "linear-gradient(180deg,#8fd4ff 0%,#cdefff 55%,#eaf8ff 100%)" }}
    >
      <div className="w-full max-w-[430px] mx-auto px-5 py-5 flex flex-col items-center justify-center min-h-full">
        <div className="text-center pop-in">
          <div
            className="font-black text-[#173a5e]"
            style={{ fontSize: 72, lineHeight: 1.25, letterSpacing: "0.04em", textShadow: "0 10px 24px rgba(43,125,233,0.35)" }}
          >
            龘毒
          </div>
          <div className="mt-1 inline-block rounded-full bg-[#ffc61a] px-4 py-1 text-base font-black text-[#173a5e] shadow">
            トウドク
          </div>
        </div>
        <p className="mt-4 text-center text-[14px] font-bold text-[#2c5a86] leading-relaxed">
          あなた：{deckLabel}
          <br />
          CPU：{cpuDeckLabel}
          {deck === cpuDeck ? "（ミラーマッチ）" : ""}
        </p>
        <p className="mt-1 text-center text-[12px] font-bold text-[#5b7a99]">
          本物のエクストラ対戦（60枚デッキ・サイド6枚）をポケポケ風の画面で
        </p>

        <div className="mt-5 w-full">
          <div className="text-[13px] font-black text-[#173a5e] mb-2">
            自分のデッキ
          </div>
          <div className="flex gap-3">
            {DECK_LIST.map((d) =>
              choiceCard(deck === d.id, () => setDeck(d.id), d.label, d.note),
            )}
          </div>
        </div>

        <div className="mt-4 w-full">
          <div className="text-[13px] font-black text-[#173a5e] mb-2">
            相手のデッキ
          </div>
          <div className="flex gap-3">
            {DECK_LIST.map((d) =>
              choiceCard(
                cpuDeck === d.id,
                () => setCpuDeck(d.id),
                d.label,
                d.note,
              ),
            )}
          </div>
        </div>

        <div className="mt-4 w-full">
          <div className="text-[13px] font-black text-[#173a5e] mb-2">
            先攻・後攻
          </div>
          <div
            className="flex rounded-full p-1"
            style={{ background: "#ffffff", border: "2px solid #d8ecfa" }}
            role="group"
            aria-label="先攻か後攻か"
          >
            {(
              [
                ["first", "先攻"],
                ["second", "後攻"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setOrder(id)}
                aria-pressed={order === id}
                className="flex-1 rounded-full py-2.5 text-lg font-black cursor-pointer"
                style={{
                  background: order === id ? "#2b7de9" : "transparent",
                  color: order === id ? "#ffffff" : "#5b7a99",
                  minHeight: 48,
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {errorText && (
          <p className="mt-4 text-[13px] font-bold text-[#c22e1c]" role="alert">
            {errorText}
          </p>
        )}

        <button
          type="button"
          disabled={starting}
          onClick={onStart}
          className="mt-6 w-full rounded-full py-4 text-2xl font-black text-white cursor-pointer"
          style={{
            background: starting
              ? "#9db9d6"
              : "linear-gradient(180deg,#43a0ff,#2b7de9)",
            boxShadow: "0 8px 20px rgba(43,125,233,0.45), inset 0 -4px 0 rgba(0,0,0,0.15)",
            minHeight: 64,
          }}
        >
          {starting ? "準備中…" : "バトル開始"}
        </button>
        {!metaReady && (
          <p className="mt-3 text-[12px] font-bold text-[#5b7a99]">
            カードデータを読み込んでいます…
          </p>
        )}
      </div>
    </div>
  );
}

// ---- battle screen ----

function BattleScreen({
  meta,
  view,
  obs,
  busy,
  log,
  logOpen,
  setLogOpen,
  logScrollRef,
  selection,
  setSelection,
  zoneSheet,
  setZoneSheet,
  errorText,
  onPlay,
  onBackToStart,
}: {
  meta: Meta;
  view: View;
  obs: Obs;
  busy: boolean;
  log: LogLine[];
  logOpen: boolean;
  setLogOpen: (v: boolean | ((p: boolean) => boolean)) => void;
  logScrollRef: React.RefObject<HTMLDivElement | null>;
  selection: Selection;
  setSelection: (s: Selection) => void;
  zoneSheet: { title: string; cards: CardRef[] } | null;
  setZoneSheet: (s: { title: string; cards: CardRef[] } | null) => void;
  errorText: string | null;
  onPlay: (opt: GameOption) => void;
  onBackToStart: () => void;
}) {
  const inputEnabled = view.yourTurn && !busy && !view.over;
  const options = inputEnabled ? view.options : [];
  const pendingKind = view.pendingKind;
  const isPending = pendingKind != null && view.yourTurn && !view.over;

  const infoByName = useMemo(() => {
    const m = new Map<string, CardInfo>();
    for (const info of Object.values(meta.cardInfo)) {
      if (!m.has(info.name)) m.set(info.name, info);
    }
    return m;
  }, [meta]);

  const findPoke = (inst: string): Poke | null => {
    for (const side of [obs.self, obs.opponent]) {
      if (side.active?.inst === inst) return side.active;
      const b = side.bench.find((p) => p.inst === inst);
      if (b) return b;
    }
    return null;
  };

  const resolveCardDef = (opt: GameOption): { def: string | null; name: string } => {
    if (opt.card) {
      const zones: CardRef[][] = [
        ...(Array.isArray(obs.self.hand) ? [obs.self.hand] : []),
        obs.self.trash,
        obs.self.lostZone,
        obs.opponent.trash,
        obs.opponent.lostZone,
      ];
      for (const z of zones) {
        const hit = z.find((c) => c.inst === opt.card);
        if (hit) return { def: hit.def, name: hit.name };
      }
      if (obs.stadium?.inst === opt.card) {
        return { def: obs.stadium.def, name: obs.stadium.name };
      }
    }
    const name = labelCardName(opt.label);
    return { def: infoByName.get(name)?.id ?? null, name };
  };

  // pending selection candidates
  const pendingTiles = isPending
    ? options.filter((o) => !PENDING_BUTTON_KINDS.has(o.kind))
    : [];
  const pendingButtons = isPending
    ? options.filter((o) => PENDING_BUTTON_KINDS.has(o.kind))
    : [];

  // main-phase action dock for the current selection
  let dockTitle = "";
  let dockOptions: GameOption[] = [];
  if (!isPending && selection) {
    if (selection.type === "hand") {
      dockOptions = options.filter((o) => o.card === selection.inst);
      const card = Array.isArray(obs.self.hand)
        ? obs.self.hand.find((c) => c.inst === selection.inst)
        : undefined;
      dockTitle = card?.name ?? "手札のカード";
    } else {
      const poke = findPoke(selection.inst);
      dockTitle = poke?.name ?? "ポケモン";
      dockOptions = options.filter((o) => o.poke === selection.inst);
      if (poke && obs.self.active?.inst === selection.inst) {
        dockOptions = [
          ...options.filter((o) => o.kind === "attack"),
          ...dockOptions,
          ...options.filter((o) => o.kind === "retreat"),
        ];
      }
    }
  }

  // When the dock is empty, say WHY where a reason is honestly
  // derivable. The case a player actually hits: an evolution card in
  // hand (or its pre-evolution on the field) whose evolution is not
  // legal THIS turn — the engine simply offers no option then, which
  // reads as a bug without a reason. Derivable from public facts:
  // the matching pre-evolution is in play, it entered play this
  // turn, or this is the player's own first turn (setup Pokémon
  // count as just played, and neither player may evolve on their
  // own first turn).
  let dockNote = "いまできることはありません";
  if (!isPending && selection && dockOptions.length === 0) {
    const myFirstTurn =
      (view.firstPlayer === 0 && view.turn === 1) ||
      (view.firstPlayer === 1 && view.turn === 2);
    const evoReason = (bodies: Poke[]): string => {
      if (bodies.length === 0) return "進化元が場にいません";
      if (myFirstTurn) return "自分の最初のターンでは進化できません";
      if (bodies.every((p) => p.enteredTurn === view.turn))
        return "このターンに場に出したばかりのポケモンは、まだ進化できません";
      return "このターンはまだ進化できません";
    };
    if (selection.type === "hand" && Array.isArray(obs.self.hand)) {
      const card = obs.self.hand.find((c) => c.inst === selection.inst);
      const info = card ? meta.cardInfo[card.def] : undefined;
      if (info?.evolvesFrom) {
        const bodies = [obs.self.active, ...obs.self.bench].filter(
          (p): p is Poke => !!p && p.name === info.evolvesFrom,
        );
        dockNote = evoReason(bodies);
      }
    } else if (selection.type === "poke") {
      const poke = findPoke(selection.inst);
      const handHasEvo =
        !!poke &&
        Array.isArray(obs.self.hand) &&
        obs.self.hand.some((c) => meta.cardInfo[c.def]?.evolvesFrom === poke.name);
      if (poke && handHasEvo) dockNote = evoReason([poke]);
    }
  }

  const stadiumOption = !isPending
    ? options.find((o) => o.kind === "useStadium")
    : undefined;
  const endTurnOption = options.find((o) => o.kind === "endTurn");

  const prompt = view.over
    ? "対戦終了"
    : busy
      ? "CPUの動きを見ています…"
      : isPending
        ? (PENDING_PROMPT[pendingKind!] ?? "選んでください")
        : view.yourTurn
          ? "あなたの番です。手札やポケモンをタップしてください"
          : "CPUの番です…";

  const benchLimit = (sideStadium: boolean) => (sideStadium ? 8 : 5);
  const skyField = obs.stadium?.def === "sky-field";

  const benchRow = (side: Side, isSelf: boolean) => (
    <div
      className="grid gap-1"
      style={{
        gridTemplateColumns: `repeat(${benchLimit(skyField)}, minmax(0, 1fr))`,
      }}
    >
      {side.bench.map((p) => (
        <div key={p.inst} className="flex justify-center min-w-0">
        <PokeTile
          poke={p}
          meta={meta}
          fluid
          selected={selection?.type === "poke" && selection.inst === p.inst}
          onTap={
            isSelf && inputEnabled && !isPending
              ? () =>
                  setSelection(
                    selection?.type === "poke" && selection.inst === p.inst
                      ? null
                      : { type: "poke", inst: p.inst },
                  )
              : undefined
          }
        />
        </div>
      ))}
      {Array.from(
        { length: Math.max(0, benchLimit(skyField) - side.bench.length) },
        (_, i) => (
          <div key={`e-${i}`} className="flex justify-center min-w-0">
            <div style={{ width: "100%", maxWidth: "min(68px, 7dvh)" }}>
              <EmptySlot label="ベンチ" width="100%" />
            </div>
          </div>
        ),
      )}
    </div>
  );

  const activeArea = (side: Side, isSelf: boolean) =>
    side.active ? (
      <div className="h-full flex justify-center">
        <PokeTile
          poke={side.active}
          meta={meta}
          large
          fill
          selected={
            selection?.type === "poke" && selection.inst === side.active.inst
          }
          onTap={
            isSelf && inputEnabled && !isPending
              ? () =>
                  setSelection(
                    selection?.type === "poke" &&
                      selection.inst === side.active!.inst
                      ? null
                      : { type: "poke", inst: side.active!.inst },
                  )
              : undefined
          }
        />
      </div>
    ) : (
      <div className="h-full flex items-center justify-center">
        <EmptySlot label="バトル場" fill />
      </div>
    );

  const selfHand = Array.isArray(obs.self.hand) ? obs.self.hand : [];
  const driverName = view.driver === "beta" ? "ベータ" : "アルファ";
  const playerDeckLabel = deckLabelOf(view.playerDeck);
  const cpuDeckLabel = deckLabelOf(view.cpuDeck);

  return (
    <div
      className="font-round h-dvh w-full flex justify-center overflow-hidden"
      style={{
        background:
          "linear-gradient(180deg,#8fd4ff 0%,#bdeaff 30%,#d8f4ff 60%,#eaf8ff 100%)",
      }}
    >
      <div className="w-full max-w-[430px] relative flex flex-col h-full px-3 pt-2 pb-2">
        {/* ===== opponent ===== */}
        <section aria-label="相手の場" className="flex flex-col flex-1 min-h-0">
          <div className="flex items-center justify-between mb-1 shrink-0">
            <div className="flex items-center gap-2">
              <span
                className="rounded-full px-3 py-1 text-[13px] font-black text-white shadow"
                style={{ background: "#e8604c" }}
              >
                CPU・{driverName}
              </span>
              <span className="text-[11px] font-bold text-[#2c5a86]">
                {cpuDeckLabel}
              </span>
            </div>
            <button
              type="button"
              onClick={onBackToStart}
              className="text-[11px] font-bold text-[#5b7a99] underline cursor-pointer"
              style={{ minHeight: 28 }}
            >
              最初から
            </button>
          </div>
          <div className="shrink-0">{benchRow(obs.opponent, false)}</div>
          <div className="flex-1 min-h-0 mt-1">{activeArea(obs.opponent, false)}</div>
          <div className="mt-1 shrink-0">
            <ZoneChips
              side={obs.opponent}
              isSelf={false}
              onShowZone={(title, cards) => setZoneSheet({ title, cards })}
            />
          </div>
        </section>

        {/* ===== middle band ===== */}
        <div className="flex items-stretch gap-2 mt-2 shrink-0">
          <button
            type="button"
            disabled={!stadiumOption}
            onClick={() => stadiumOption && onPlay(stadiumOption)}
            className="flex items-center gap-2 rounded-[14px] px-2.5 py-1.5 shadow-sm"
            style={{
              background: "#ffffff",
              border: stadiumOption ? "3px solid #ffc61a" : "2px solid #d8ecfa",
              minHeight: 44,
            }}
            aria-label={
              obs.stadium
                ? `スタジアム: ${obs.stadium.name}${stadiumOption ? "（タップで効果を使う）" : ""}`
                : "スタジアムなし"
            }
          >
            {obs.stadium ? (
              <>
                <CardFace def={obs.stadium.def} meta={meta} width={30} />
                <span className="text-[11px] font-black text-[#173a5e] leading-tight text-left">
                  {obs.stadium.name}
                  {stadiumOption && (
                    <span className="block text-[10px] text-[#c98a00]">
                      タップで使う
                    </span>
                  )}
                </span>
              </>
            ) : (
              <span className="text-[11px] font-bold text-[#8fb6d9] px-1">
                スタジアムなし
              </span>
            )}
          </button>
          <div
            className="flex-1 rounded-[14px] flex flex-col items-center justify-center px-2 py-1 shadow-sm"
            style={{ background: "#173a5e" }}
          >
            <span className="text-white font-black text-[15px] leading-tight">
              ターン {view.turn}
            </span>
            <span className="text-[#a8d4ff] text-[11px] font-bold leading-tight">
              {view.phase === "setup"
                ? "準備中"
                : view.yourTurn
                  ? "あなたの番"
                  : "CPUの番"}
              {view.firstPlayer === 0 ? " ・ あなた先攻" : " ・ CPU先攻"}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setLogOpen((p) => !p)}
            aria-expanded={logOpen}
            className="rounded-[14px] px-3 py-1.5 text-[12px] font-black text-[#173a5e] shadow-sm cursor-pointer"
            style={{ background: "#ffc61a", minHeight: 44 }}
          >
            バトルログ
          </button>
        </div>

        {logOpen && (
          <div
            ref={logScrollRef}
            className="mt-2 rounded-[14px] bg-white/90 border-2 border-[#d8ecfa] px-3 py-2 max-h-40 overflow-y-auto shrink-0"
            aria-label="バトルログ"
          >
            {log.length === 0 ? (
              <p className="text-[12px] font-bold text-[#5b7a99]">
                まだ記録がありません
              </p>
            ) : (
              log.map((l, i) => (
                <p
                  key={i}
                  className="text-[12px] leading-relaxed"
                  style={{
                    fontWeight:
                      l.kind === "turn" || l.kind === "end" ? 900 : 600,
                    color:
                      l.kind === "ko"
                        ? "#c22e1c"
                        : l.kind === "turn"
                          ? "#2b7de9"
                          : l.seat === 1
                            ? "#7a6a58"
                            : "#173a5e",
                  }}
                >
                  {l.text}
                </p>
              ))
            )}
          </div>
        )}

        {/* ===== self ===== */}
        <section aria-label="自分の場" className="flex flex-col flex-1 min-h-0 mt-2">
          <div className="flex items-center gap-2 mb-1 shrink-0">
            <span
              className="rounded-full px-3 py-1 text-[13px] font-black text-white shadow"
              style={{ background: "#2b7de9" }}
            >
              あなた
            </span>
            <span className="text-[11px] font-bold text-[#2c5a86]">
              {playerDeckLabel}
            </span>
          </div>
          <div className="mb-1 shrink-0">
            <ZoneChips
              side={obs.self}
              isSelf
              onShowZone={(title, cards) => setZoneSheet({ title, cards })}
            />
          </div>
          <div className="flex-1 min-h-0">{activeArea(obs.self, true)}</div>
          <div className="mt-1 shrink-0">{benchRow(obs.self, true)}</div>
        </section>

        {/* ===== prompt ===== */}
        <div
          className="mt-2 rounded-full px-4 py-2 text-center text-[13px] font-black text-white shadow shrink-0"
          style={{
            background: view.yourTurn && !view.over ? "#2b7de9" : "#7d99b5",
          }}
          role="status"
        >
          {prompt}
        </div>
        {errorText && (
          <p
            className="mt-2 text-center text-[12px] font-bold text-[#c22e1c]"
            role="alert"
          >
            {errorText}
          </p>
        )}

        {/* ===== pending selection sheet ===== */}
        {isPending && (
          <div
            className="mt-2 rounded-[18px] bg-white p-3 shadow-lg pop-in shrink-0 overflow-y-auto"
            style={{ maxHeight: "30dvh" }}
            aria-label="選択肢"
          >
            {pendingTiles.length > 0 && (
              <div className="flex flex-wrap gap-2 justify-center">
                {pendingTiles.map((opt) => {
                  const poke = opt.poke ? findPoke(opt.poke) : null;
                  if (poke) {
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={busy}
                        onClick={() => onPlay(opt)}
                        className="p-0 bg-transparent border-0 cursor-pointer"
                        style={{ minHeight: 0 }}
                        aria-label={opt.label}
                      >
                        <PokeTile poke={poke} meta={meta} />
                      </button>
                    );
                  }
                  const { def, name } = resolveCardDef(opt);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={busy}
                      onClick={() => onPlay(opt)}
                      className="flex flex-col items-center gap-1 p-1 rounded-[10px] cursor-pointer bg-[#f2faff] border-2 border-[#d8ecfa]"
                      style={{ minHeight: 0 }}
                      aria-label={opt.label}
                    >
                      {def ? (
                        <CardFace def={def} meta={meta} width={62} />
                      ) : (
                        <span className="text-[12px] font-black text-[#173a5e] px-2 py-3">
                          {name}
                        </span>
                      )}
                      <span className="text-[10px] font-bold text-[#2c5a86] max-w-[76px] leading-tight text-center">
                        {name}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {pendingButtons.length > 0 && (
              <div className="flex flex-col gap-2 mt-2">
                {pendingButtons.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={busy}
                    onClick={() => onPlay(opt)}
                    className="w-full rounded-full py-2.5 text-[15px] font-black cursor-pointer"
                    style={{
                      background:
                        opt.kind === "selectFinish" ||
                        opt.kind === "setupBenchDone"
                          ? "#2b7de9"
                          : "#eaf4fc",
                      color:
                        opt.kind === "selectFinish" ||
                        opt.kind === "setupBenchDone"
                          ? "#ffffff"
                          : "#173a5e",
                      border: "2px solid #bcd9f2",
                      minHeight: 44,
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ===== action dock (main phase) ===== */}
        {!isPending && selection && (
          <div className="mt-2 rounded-[18px] bg-white p-3 shadow-lg pop-in shrink-0" aria-label={`${dockTitle}のできること`}>
            <div className="flex items-center justify-between mb-2">
              <span className="text-[13px] font-black text-[#173a5e]">
                {dockTitle}
              </span>
              <button
                type="button"
                onClick={() => setSelection(null)}
                className="text-[12px] font-bold text-[#5b7a99] underline cursor-pointer"
                style={{ minHeight: 28 }}
              >
                閉じる
              </button>
            </div>
            {dockOptions.length === 0 ? (
              <p className="text-[12px] font-bold text-[#5b7a99]">
                {dockNote}
              </p>
            ) : (
              <div className="flex flex-col gap-2 max-h-44 overflow-y-auto">
                {dockOptions.map((opt) => {
                  if (opt.kind === "attack") {
                    const d = attackDisplay(
                      opt,
                      meta.cardInfo[obs.self.active?.def ?? ""],
                      infoByName,
                    );
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={!inputEnabled}
                        onClick={() => onPlay(opt)}
                        className="w-full rounded-[14px] px-3 py-2 text-left cursor-pointer"
                        style={{
                          background: "linear-gradient(180deg,#ffdf6b,#ffc61a)",
                          border: "2px solid #e0a800",
                          minHeight: 52,
                        }}
                        aria-label={`ワザ ${d.title}${d.damage ? ` ${d.damage}ダメージ` : ""}`}
                      >
                        <span className="flex items-center justify-between gap-2">
                          <span className="font-black text-[15px] text-[#173a5e]">
                            {d.title}
                          </span>
                          {d.damage > 0 && (
                            <span className="font-black text-[17px] text-[#c22e1c]">
                              {d.damage}
                            </span>
                          )}
                        </span>
                        <span className="flex items-center gap-1 mt-0.5">
                          {d.cost.map((c, i) => (
                            <TypeChip key={i} type={c} size={16} />
                          ))}
                          {d.sub && (
                            <span className="text-[11px] font-bold text-[#7a5b00] ml-1">
                              {d.sub}のワザ
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  }
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={!inputEnabled}
                      onClick={() => onPlay(opt)}
                      className="w-full rounded-[14px] px-3 py-2.5 text-left text-[14px] font-black text-white cursor-pointer"
                      style={{
                        background: "#2b7de9",
                        boxShadow: "inset 0 -3px 0 rgba(0,0,0,0.15)",
                        minHeight: 44,
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ===== hand + end turn ===== */}
        {/* While a selection sheet is open the hand row is hidden: the
            sheet already lists the choices, and the freed height is what
            lets both boards keep a real active slot on short viewports
            instead of collapsing and overflowing into their neighbours. */}
        {!isPending && (
        <div className="flex items-end gap-2 mt-2 shrink-0">
          <div
            className="flex-1 flex gap-0 overflow-x-auto pt-3 pb-2 px-2 rounded-[18px] min-w-0"
            style={{
              background: "rgba(255,255,255,0.45)",
              border: "2px solid rgba(255,255,255,0.7)",
            }}
            aria-label="自分の手札"
          >
            {selfHand.length === 0 && (
              <p className="text-[12px] font-bold text-[#5b7a99] px-2 py-6">
                手札はありません
              </p>
            )}
            {selfHand.map((c, i) => {
              const selected =
                selection?.type === "hand" && selection.inst === c.inst;
              return (
                <button
                  key={c.inst}
                  type="button"
                  disabled={!inputEnabled || isPending}
                  onClick={() =>
                    setSelection(
                      selected ? null : { type: "hand", inst: c.inst },
                    )
                  }
                  aria-label={`手札: ${c.name}`}
                  aria-pressed={selected}
                  className="shrink-0 p-0 bg-transparent border-0 cursor-pointer transition-transform"
                  style={{
                    marginLeft: i === 0 ? 0 : -22,
                    transform: selected ? "translateY(-14px)" : "none",
                    zIndex: selected ? 5 : i,
                    minHeight: 0,
                  }}
                >
                  <span
                    className="block rounded-[10px]"
                    style={{
                      outline: selected ? "3px solid #ffc61a" : "none",
                      outlineOffset: 2,
                    }}
                  >
                    <CardFace
                      def={c.def}
                      meta={meta}
                      width="clamp(44px, 7.2dvh, 76px)"
                    />
                  </span>
                </button>
              );
            })}
          </div>
          <button
            type="button"
            disabled={!endTurnOption || !inputEnabled}
            onClick={() => endTurnOption && onPlay(endTurnOption)}
            className="shrink-0 rounded-full font-black text-white cursor-pointer mb-1"
            style={{
              width: 76,
              height: 76,
              fontSize: 15,
              background:
                endTurnOption && inputEnabled
                  ? "linear-gradient(180deg,#43a0ff,#2b7de9)"
                  : "#b9cbdd",
              boxShadow:
                "0 6px 14px rgba(23,58,94,0.35), inset 0 -4px 0 rgba(0,0,0,0.15)",
              border: "3px solid #ffffff",
            }}
            aria-label="ターン終了"
          >
            ターン
            <br />
            終了
          </button>
        </div>
        )}

        {/* ===== winner overlay ===== */}
        {view.over && !busy && (
          <div
            className="absolute inset-0 z-20 flex items-center justify-center px-6"
            style={{ background: "rgba(23,58,94,0.45)" }}
            role="dialog"
            aria-label="対戦結果"
          >
            <div className="pop-in w-full rounded-[24px] bg-white p-6 text-center shadow-2xl">
              <div
                className="font-black"
                style={{
                  fontSize: 44,
                  color:
                    view.winner === 0
                      ? "#e8a400"
                      : view.winner === 1
                        ? "#5b7a99"
                        : "#2b7de9",
                }}
              >
                {view.winner === 0
                  ? "勝ち！"
                  : view.winner === 1
                    ? "負け…"
                    : "引き分け"}
              </div>
              <p className="mt-2 text-[15px] font-black text-[#173a5e]">
                {winReasonText(view.winReason)}
              </p>
              <p className="mt-1 text-[12px] font-bold text-[#5b7a99]">
                あなた（{playerDeckLabel}） vs CPU・{driverName}（
                {cpuDeckLabel}）・ {view.turn}ターン
              </p>
              <button
                type="button"
                onClick={onBackToStart}
                className="mt-5 w-full rounded-full py-3.5 text-xl font-black text-white cursor-pointer"
                style={{
                  background: "linear-gradient(180deg,#43a0ff,#2b7de9)",
                  boxShadow: "0 6px 16px rgba(43,125,233,0.4)",
                  minHeight: 56,
                }}
              >
                もう一度
              </button>
            </div>
          </div>
        )}

        {/* ===== zone sheet (trash / lost zone) ===== */}
        {zoneSheet && (
          <div
            className="absolute inset-0 z-20 flex items-end justify-center"
            style={{ background: "rgba(23,58,94,0.45)" }}
            role="dialog"
            aria-label={zoneSheet.title}
          >
            <div className="pop-in w-full max-h-[70%] overflow-y-auto rounded-t-[24px] bg-white p-4 shadow-2xl">
              <div className="flex items-center justify-between mb-3">
                <span className="text-[15px] font-black text-[#173a5e]">
                  {zoneSheet.title}（{zoneSheet.cards.length}枚）
                </span>
                <button
                  type="button"
                  onClick={() => setZoneSheet(null)}
                  className="rounded-full px-4 py-1.5 text-[13px] font-black text-white cursor-pointer"
                  style={{ background: "#2b7de9", minHeight: 36 }}
                >
                  閉じる
                </button>
              </div>
              {zoneSheet.cards.length === 0 ? (
                <p className="text-[13px] font-bold text-[#5b7a99] pb-4">
                  カードはありません
                </p>
              ) : (
                <div className="flex flex-wrap gap-2 pb-2">
                  {zoneSheet.cards.map((c) => (
                    <div
                      key={c.inst}
                      className="flex flex-col items-center gap-1"
                    >
                      <CardFace def={c.def} meta={meta} width={62} />
                      <span className="text-[10px] font-bold text-[#2c5a86] max-w-[70px] text-center leading-tight">
                        {c.name}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
