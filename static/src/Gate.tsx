// 合言葉ゲート（簡易認証）
//
// 龘毒は友人にだけ遊んでもらうための公開なので、開始前に合言葉を1つ
// 入れてもらう。これは本格的な認証ではない：配信されるファイルは丸ごと
// ダウンロードでき、このハッシュもソースに含まれている。知らない人が
// うっかり開いてそのまま遊び始めるのを防ぐ程度の、簡易な門である。
//
// 合言葉を変えるには：新しい合言葉の SHA-256（UTF-8）を計算して
// GATE_PASSPHRASE_SHA256 の値を差し替えるだけ。現在の合言葉は
// 「どらごん」。
//
// ゲートを通るまでは App 自体を描画しないので、対戦セッションは
// 一切作られない。通過状態は sessionStorage に置く（同じタブの
// セッション内では再入力不要。ページ再読み込みで対戦が終わる仕様
// とは別に、ゲートだけはタブを閉じるまで保持される）。

import { useState, type FormEvent, type ReactNode } from "react";

// 合言葉の SHA-256（UTF-8, hex）。差し替えはこの1行だけ。
const GATE_PASSPHRASE_SHA256 =
  "242fccf8c3527b29994ce8dd6f49b012544c54752440507fcca1ad73d8128342";

const GATE_STORAGE_KEY = "toudoku-gate";

// --- SHA-256 (pure JS, works in any context incl. file://) ---
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

export function sha256Hex(text: string): string {
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;

  const data = new TextEncoder().encode(text);
  const bitLen = data.length * 8;
  const paddedLen = (((data.length + 8) >> 6) + 1) << 6;
  const msg = new Uint8Array(paddedLen);
  msg.set(data);
  msg[data.length] = 0x80;
  const dv = new DataView(msg.buffer);
  dv.setUint32(paddedLen - 4, bitLen, false); // length < 2^32 bits here

  const w = new Uint32Array(64);
  for (let block = 0; block < paddedLen; block += 64) {
    for (let t = 0; t < 16; t++) w[t] = dv.getUint32(block + t * 4, false);
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let t = 0; t < 64; t++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[t] + w[t]) | 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((x) => (x >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

function gatePassed(): boolean {
  try {
    return sessionStorage.getItem(GATE_STORAGE_KEY) === "passed";
  } catch {
    return false;
  }
}

export function Gate({ children }: { children: ReactNode }) {
  const [passed, setPassed] = useState<boolean>(gatePassed);
  const [value, setValue] = useState("");
  const [error, setError] = useState(false);

  if (passed) return <>{children}</>;

  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    if (sha256Hex(value.trim()) === GATE_PASSPHRASE_SHA256) {
      try {
        sessionStorage.setItem(GATE_STORAGE_KEY, "passed");
      } catch {
        // storage unavailable: pass for this page view only
      }
      setPassed(true);
    } else {
      setError(true);
    }
  };

  return (
    <div className="font-round min-h-dvh w-full bg-[#aee3ff] flex items-center justify-center p-4">
      <form
        onSubmit={submit}
        className="pop-in w-full max-w-sm rounded-[24px] bg-white p-6 text-center shadow-2xl"
      >
        <div className="text-5xl font-black tracking-wide text-[#173a5e]">
          龘毒
        </div>
        <div className="mt-1 text-sm font-bold text-[#5b7a99]">
          トウドク
        </div>
        <p className="mt-4 text-sm text-[#173a5e]">
          あそぶには合言葉を入れてください。
        </p>
        <input
          type="text"
          value={value}
          onChange={(ev) => {
            setValue(ev.target.value);
            setError(false);
          }}
          placeholder="合言葉"
          autoFocus
          className="mt-3 w-full rounded-[14px] border-2 border-[#d8ecfa] bg-[#f2faff] px-3 py-2 text-center text-base text-[#173a5e] outline-none focus:border-[#2b7de9]"
        />
        {error && (
          <p className="mt-2 text-sm font-bold text-[#d64545]">
            合言葉がちがいます。
          </p>
        )}
        <button
          type="submit"
          className="mt-4 w-full rounded-full bg-[#2b7de9] px-4 py-2.5 text-base font-black text-white shadow cursor-pointer"
        >
          入る
        </button>
      </form>
    </div>
  );
}
