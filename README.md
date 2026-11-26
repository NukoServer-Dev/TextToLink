# TextToLink

テキストに有効期限を設定して共有できる、小さくて運用しやすい Web サービスです。Node.js 24 の組み込み SQLite (`node:sqlite`) を使用しているため、外部データベースの準備は不要です。

## 特徴

- 有効期限付きの共有リンクを作成（既定: 1 / 3 / 6 / 24 / 72 時間）
- 「1回だけ表示する」オプション（最初の閲覧後にテキストを削除）
- 期限切れデータの自動クリーンアップ
- 128 ビットのランダムトークン、SQL パラメータバインド、CSP などのセキュリティヘッダー
- IP 単位のレート制限、入力検証、JSON ログ、グレースフルシャットダウン
- 外部 CDN に依存しないフロントエンド

## 要件

- Node.js 24 以上（`node:sqlite` を使用）

## セットアップ

```bash
npm ci
cp .env.example .env      # Windows: Copy-Item .env.example .env
# .env を編集（BASE_URL / TRUST_PROXY など）
npm run build
npm start
```

`http://localhost:3000` でアクセスできます。

開発時は `npm run dev`、テストは `npm test` を実行してください。テストは一時ディレクトリに SQLite を作成するため、本番データには触れません。

## 環境変数

| 変数 | 既定値 | 説明 |
| --- | --- | --- |
| `PORT` | `3000` | 待ち受けポート |
| `HOST` | `0.0.0.0` | 待ち受けアドレス |
| `BASE_URL` | なし | 共有 URL に使うベース URL。リバースプロキシ配下では必須 |
| `DB_PATH` | `save/shares.db` | SQLite の保存先 |
| `MAX_TEXT_LENGTH` | `2000` | 共有できる文字数 |
| `EXPIRY_HOURS` | `1,3,6,24,72` | 選択できる保存期間（時間） |
| `RATE_LIMIT_WINDOW_MS` | `60000` | レート制限のウィンドウ |
| `CREATE_RATE_LIMIT_MAX` | `10` | 1 ウィンドウあたりの作成回数 |
| `READ_RATE_LIMIT_MAX` | `60` | 1 ウィンドウあたりの閲覧回数 |
| `RATE_LIMIT_MAX_ENTRIES` | `20000` | レート制限エントリの上限 |
| `CLEANUP_INTERVAL_MS` | `300000` | 期限切れ削除の間隔 |
| `TRUST_PROXY` | `false` | プロキシの段数（`1` など）または `true` |
| `FORCE_HTTPS` | `false` | HSTS を常に付与するか |
| `LOG_REQUESTS` | `true` | アクセスログを出力するか |

## API

| メソッド | パス | 説明 |
| --- | --- | --- |
| `GET` | `/api/config` | 文字数上限と選択可能な期間 |
| `GET` | `/api/health` | ヘルスチェック |
| `POST` | `/api/create` | 共有を作成 |
| `GET` | `/api/shares/:token` | 共有テキストを取得 |

作成例:

```bash
curl -X POST https://share.example.com/api/create \
  -H 'Content-Type: application/json' \
  -d '{"text":"こんにちは","expiryHours":24,"oneTime":false}'
```

```json
{
  "url": "https://share.example.com/share?k=xxxxxxxxxxxxxxxxxxxxxx",
  "token": "xxxxxxxxxxxxxxxxxxxxxx",
  "expiresAt": 1770000000000,
  "expiresInSeconds": 86400,
  "oneTime": false
}
```

テキストが期限切れまたは既に消費済みの場合は `410`、存在しない場合は `404`、制限超過は `429` を返します。

## 本番運用のポイント

- **HTTPS とプロキシ**: HTTPS 終端を Nginx などのリバースプロキシで行う場合、`BASE_URL` を設定し、`TRUST_PROXY=1` を指定してください。クライアント IP を正しく取得でき、共有 URL もHTTPS になります。
- **データの永続化**: `DB_PATH` はコンテナや再デプロイで消えないボリューム上に置いてください。SQLite は WAL モードで動作するため、`shares.db-wal` と `shares.db-shm` も同じディレクトリに保存されます。バックアップ時は3ファイルをまとめて取得してください。
- **スケール**: レート制限はプロセス内的な実装です。複数インスタンスで運用する場合は Redis などの共有ストアへの置き換え、および SQLite の共有ファイル利用を避ける設計（DB の外部化）が必要です。
- **ログ**: 標準出力へ JSON 形式で出力します。トークン・クエリ文字列・生 IP はログに残しません。
- **停止処理**: `SIGTERM` / `SIGINT` で待ち受けを停止し、DB を閉じてから終了します（最大 10 秒）。

### Docker

```bash
docker build -t texttolink .
docker run -d --name texttolink \
  -p 3000:3000 \
  -v texttolink-data:/app/data \
  -e BASE_URL=https://share.example.com \
  -e TRUST_PROXY=1 \
  texttolink
```

`docker compose` を使う場合は、ボリュームと環境変数を `compose.yaml` に定義して同様に起動できます。

### Nginx 設定例

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

## ライセンス

MIT