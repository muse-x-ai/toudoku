# 龘毒（トウドク）

レジドラゴVSTARのエクストラ対戦を題材にした、ブラウザで遊べる人間対CPUの対戦ゲーム。
人間は C-1 コンプレッサー型、CPUは C-2 VIPパス型（固定）で、CPUのドライバーは
アルファ／ベータから選べる。エンジン・両ドライバー・カード定義はすべて
ブラウザ内で動き、サーバとの通信は一切ない（対戦は開いているタブの中だけで完結する）。

公開ページ: https://muse-x-ai.github.io/taidoku/

## 合言葉ゲート（簡易認証）

開くとまず合言葉の入力画面が出る。本格的な認証ではなく、知らない人が
うっかり遊び始めないための簡易な門（ファイル自体は丸ごと取得でき、
照合用ハッシュもソース内に含まれる）。

- 照合: 入力の SHA-256（UTF-8）が `static/src/Gate.tsx` の
  `GATE_PASSPHRASE_SHA256` と一致したら入れる。通過状態は
  sessionStorage に保持（同じタブのセッション内は再入力不要）。
- 合言葉を変えるには、その定数1行を新しい合言葉のハッシュに差し替えて
  再ビルドするだけ。

## 構成

- `index.html` — GitHub Pages が配信する、ビルド済みの単一ファイル
  （エンジン＋両ドライバー＋72種のカード定義＋30種のカード画像を内包）。
- `static/` — クライアントのソース。`build.mjs` が単一ファイルに束ねる。
- `playable/` — 検証済みのエンジン＋ドライバーのバンドル（static が import する）。

## 再ビルド

```sh
cd static
bun install
bun run build.mjs   # static/dist/index.html が生成される
cp dist/index.html ../index.html
```

## 検証

```sh
cd static
bun run verify-client.ts
```

ブラウザが実際に実行する経路（`static/src/api.ts`）を脚本で駆動し、
両ドライバー×先攻／後攻×2方針の対戦がすべて合法に完走することを確認する。
