# uro-relay

Cloudflare Workers + Durable Object（SQLite）で動く、個人用 Nostr リレー。
無料枠のまま安定稼働することを狙った、約500行の単一ファイル実装。

実例：[r.nokakoi.com](https://r.nokakoi.com/)（nokakoi の身内10アカウント用）

## 特徴

- **無料**：Workers 無料枠（100,000リクエスト/日）＋ Durable Objects 無料枠
  （SQLite 5GB等。5GBはアカウント全体で共有）。
  超過時はエラーで止まるだけで、自動課金にはならない。
- **ドメイン不要**：`*.workers.dev` の無料サブドメインで動く。
  カスタムドメインも使える（そのドメインを Cloudflare で管理している場合）。
- **書き込みは許可リスト制**、読み取りは誰でも可。
  Zapレシート（kind:9735）だけは例外で誰でも書ける（受信者のLNサーバーが書くため）。
- WebSocket Hibernation により、接続がアイドルな間は実行時間を消費しない。
- トップページがダッシュボード（イベント数 / 容量 / 保持ポリシー / kind別 / 書き手別 /
  最新イベント / 書込拒否カウンタ / 接続元の国別集計。IPアドレスは保存しない）。
  自分の設定でそのまま表示されるので、実例として公開もできる。

## 対応NIP

- NIP-01（EVENT / REQ / CLOSE / EOSE / OK / NOTICE、署名検証、フィルタ）
- NIP-09（kind:5 削除）
- NIP-11（リレー情報）
- NIP-33（アドレス可能イベント。置換可能イベントも対応）
- NIP-50（本文部分一致の簡易検索。スペース区切りAND、大文字小文字無視）

未対応：COUNT、AUTH（NIP-42）、negentropy。
読み取りを非公開にしたい場合は AUTH の追加実装が必要。

## 用途

- 自分（と身内）の投稿の**保存庫**として。署名付きイベントが原本になるので、
  REQ で全件 JSON として吸い出せばバックアップ・移行ができる。
- 他リレーが消えても、プロフィール・フォローリスト・投稿を復旧できる。

## セットアップ

前提：Cloudflare アカウント（無料）、Node.js。

```bash
npm install
```

1. `wrangler.jsonc` の `ALLOWED_PUBKEYS` に、書き込みを許可する pubkey（hex）を
   カンマ区切りで入れる。npub は hex に変換する（例：nostr-tools の `nip19.decode`）。
   保持ポリシーも任意で設定できる（下記「保持ポリシー」参照）。
   例：容量4GBまで、リアクション→Zapレシート→リポストの順に間引く場合は
   `"MAX_BYTES": "4000000000", "PRUNE_KINDS": "7,9735,6"`
2. ログインしてデプロイ：

```bash
npx wrangler login
npx wrangler deploy
```

3. 表示された `https://uro-relay.<アカウント>.workers.dev` がリレーのトップ。
   クライアントには `wss://uro-relay.<アカウント>.workers.dev` を登録する。

カスタムドメインを使う場合は `wrangler.jsonc` の `routes` を有効化する。

### 保持ポリシー（任意）

環境変数で設定できる。未設定なら無制限。

- `RETENTION_DAYS`：保持日数
- `MAX_EVENTS`：保持件数
- `MAX_BYTES`：イベントJSON合計の上限バイト数（SQLite容量5GBの近似として使う）
- `PRUNE_KINDS`：先に捨てる kind の優先順（例 `"7,9735,6"`）

置換可能・アドレス可能イベント（プロフィール等）は削除対象外。

## ローカル検証

```bash
npm run verify
```

使い捨て鍵で14項目（投稿・購読・許可外拒否・Zapレシート例外・署名改ざん拒否・
ephemeral・置換可能・アドレス可能・削除・limit等）を自動確認する。

## 注意

- 公開すると、リレー一覧サービス等に発見されて外部からの接続・書込試行が来る。
  許可リスト外の書き込みは拒否され、ダッシュボードの書込拒否カウンタで確認できる。

## ライセンス

MIT
