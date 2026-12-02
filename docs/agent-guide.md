# エージェント向けガイド(AB Test and Target Harness)

このツールは **外部の AI エージェントが REST で直接操作できる**ように作られています。
本製品は LLM を呼ばず、GA4 / BigQuery への照会もヘッドレスブラウザも持ちません。それらはエージェントの側で用意する道具です。
本製品が受け持つのは、「エージェントが自分の道具で作業するのに必要な情報と操作を、機械可読な契約で出す」ことだけです。

- 正式な契約: `GET {AB_CONTROL_URL}/openapi.json`(OpenAPI 3.1。ルート定義の zod から生成しており手書きしません)
- この文書の配布: `GET {AB_CONTROL_URL}/llms.txt`(認証不要。中身はこのファイルと同一)

---

## 1. 人間の運用者が最初にやること

### 1.1 鍵の範囲と権限を決める(必要なら専用ユーザーも)

エージェントは**人間のユーザーに紐づいた API キー**で動きます。鍵は発行時に**範囲**と**権限**を持ちます。

- **範囲**: **ワークスペース**(指定した 1 つのワークスペースだけで使える。API の値は `workspace`。そのワークスペースのメンバーなら誰でも発行できる)か、**すべてのワークスペース**(API の値は `full`。システム管理者だけが発行・使用できる)。範囲外のワークスペースとその配下のサイトは、存在しないのと同じ 404 になり、`GET /workspaces` にも出ません。迷ったらワークスペースの鍵にします(漏れたときの被害がそのワークスペースに留まる)
- **権限**(API の `roleCap`): 実際の権限は **そのワークスペースでの持ち主のロールと、鍵の権限の低い方**です。権限は 閲覧者(`viewer`)/ 編集者(`editor`)/ 管理者(`admin`)/ 本人と同じ(`null`)から選び、ワークスペースの鍵はそのワークスペースでのロール、すべてのワークスペースの鍵は持ち主が持つ最高位のロールと同等かそれ以下だけ選べます。鍵の権限で、ロールより上の権限が与えられることはありません

権限を絞った鍵とワークスペースの鍵は、持ち主がシステム管理者でもシステム管理者の操作(ワークスペースの作成・削除・システム管理者の一覧)はできません。**鍵は、持ち主が範囲を使えなくなった時点で 401 になります**: すべてのワークスペースの鍵は持ち主がシステム管理者でなくなったとき、ワークスペースの鍵は持ち主がそのワークスペースから外れたときやワークスペースが削除されたとき。

**鍵ではできないこと(人とアクセス権の書き込み)**: 次の操作は、人が管理画面から行います。API キーで呼ぶと、鍵の種類(すべてのワークスペースの鍵・本人と同じ権限の鍵・システム管理者の鍵)に関わらず 403 `session_required` です。漏れた鍵で、鍵を増やす・自分を招待して居座る・他人のパスワードを変える・ワークスペースを消す、といった操作をされないためです(鍵を失効させても、増やした鍵や招待で入ったメンバーは残ってしまう)。

- API キーの発行・一覧・失効(自分の鍵も、メンバーの鍵も)
- 招待の発行・取り消し・受諾
- メンバーのロールの変更・削除、パスワードのリセットリンクの発行
- システム管理者を追加する・外す
- ワークスペースの作成・削除
- ログインとログイン状態の操作(`/auth/*`)

読み取り(メンバー・招待・システム管理者の一覧と、操作の記録)は鍵でもできます。鍵の用途は、サイト・エクスペリエンス・目標・オーディエンスの運用(作る・直す・公開する・読む)です。

| ロール | エージェントにできること | 使いどころ |
|---|---|---|
| 閲覧者(`viewer`) | 読み取り(エクスペリエンス(`experiment`)の閲覧・変更履歴・`evaluate`・`draft-bootstrap`・`analytics-recipe`) | 分析・監査だけを任せる |
| 編集者(`editor`) | 上記 + エクスペリエンス / パターン(`variant`)/ 変更(`change`。コードの変更を含む)の**下書き**作成・編集 | 人間が公開する運用(推奨) |
| 管理者(`admin`) | 上記 + **公開・開始・一時停止・再開・終了**(= 訪問者に届く操作)・ワークスペースの操作の記録の読み取り | 人間の確認を挟まない運用 |

**被害の範囲**: 管理者の権限の鍵は、コードの変更(HTML / CSS / CUSTOM_JS)を含むエクスペリエンスを**そのまま本番のサイトで実行**できます。
これは GTM のカスタム HTML と同じ信頼レベルです。人間が公開のボタンを押す運用にしたいなら権限を「編集者」にした鍵にし、公開は管理画面から人間が行ってください。管理画面は、公開と状態の変更を確認画面で見た内容に固定します。実行中・一時停止中のエクスペリエンスの変更も編集者が保存できるので、確認画面の著者・時刻・「コードを含む」「外部の URL を含む」の印と、同時に公開される変更の一覧を毎回確かめてください。

保存用の `PATCH …/experiments/{eid}`・`PUT …/variants/{vid}/changes`・目標やオーディエンスの `PATCH` は下書きを更新し、保存だけでは訪問者への配信は変わりません。次のサイト公開、または同じサイトの別のエクスペリエンスの開始・再開・一時停止・終了による自動公開で、配信中のエクスペリエンスの保存済み編集とサイト共通の目標・オーディエンスが一緒に反映されます。編集者の鍵で保存した場合は、管理者にサイトの公開を依頼してください。一時停止中の編集は再開時に反映され、下書きの新規エクスペリエンスは開始するまで配信されません。

**開始後のテストの結果は、編集の前と後を合算します。** パターンの変更内容・対象 URL・配信条件・目標の定義を大きく変える場合は、複製して新しいテストを開始してください。メモの更新は公開の対象外、評価計画は保存時に反映済みなので、それらだけの更新に公開は不要です。

API で、確かめた内容に操作を固定する手順は次のとおりです。公開する場合は `GET /sites/{sid}/publish-preview` を読み、内容を確かめ、応答の `digest` を `POST /sites/{sid}/publish` の本文 `{ "expectDigest": "<digest>" }` に入れて送ります。状態を変更する場合は `GET /sites/{sid}/publish-preview?transition=<experimentId>:<running|paused|archived>` を読み、`transitionDigest` を状態の変更(`POST /sites/{sid}/experiments/{experimentId}/status`)の `expectDigest` に入れます。公開が `200` + `ok: false, error: "stale_preview"`、状態の変更が `409 stale_preview` なら、確認した後に内容が変わっています。状態の変更の 409 では何も変わっていません。確認画面を読み直し、変わった内容を確かめてから送り直してください。

公開(`POST /sites/{sid}/publish`)が `200` + `ok: false` で、`error` が `state_changed`(準備の間にエクスペリエンスの状態が変わった)・`publish_reservation_expired`(準備に時間がかかりすぎた)・`publish_record_missing`(公開の記録が見つからない)なら、この公開は有効になっていません。`publish-preview` を読み直し、内容を確かめてから公開し直してください。`503 publish_outcome_unknown` は、公開が確定したか分からないことを示します(状態の変更でも同じ)。送り直す前に、公開履歴(`GET /sites/{sid}/publishes`)とエクスペリエンスの状態を読み直してください。

`expectDigest` は API では任意です。付けなければ、操作した時点の保存内容がすべて公開されます。`x-wtt-client-version` を付けないエージェントは版の判定を受けないので、契約の版が上がっても 426 にはならず、`expectDigest` を付けずに呼べます(付けている場合は下の「API の版と 426」)。

手順(管理画面): 左メニューの下の「設定」→「API キー」(`/w/me/api-keys`)の「新しい API キーを発行」で、名前と**範囲**と**権限**と**有効期限**(期限なし / 1・7・30・90 日。API の `expiresInDays` は 1〜365 の整数で、省略すると期限なし。管理画面で選べるのは上の 5 つだけ)を選んで発行します。キーは発行の直後に 1 度だけ表示されます。**個人で運用するなら、自分の鍵の権限を「編集者」にするだけで「人間が公開する運用」になります**(専用ユーザーは要りません)。更新や確認のためだけに使う鍵は有効期限を 1 日にします。期限を過ぎた鍵は 401 になり、`hint` に「この API キーは有効期限を過ぎています。管理画面で発行し直してください」と出ます。エージェントを別のユーザーとして分けたい(誰の操作かをメンバーの一覧で見分けたい)ときは、招待リンクを発行 → エージェント用の Google アカウントのメールアドレスで受諾(受諾もログインも Google アカウントで行うので、招待するのは Google アカウントのあるメールアドレスにします)→ その利用者でログインして鍵を発行します。鍵の発行は人が行う操作で、エージェントが自分で作ることはできません。管理者以上は、左メニューの下の「設定」→「メンバーの API キー」(`/w/<ワークスペース ID>/api-keys`。ワークスペースかサイトの画面から開いたときに出る)で、そのワークスペースで使える鍵(そのワークスペースの鍵と、システム管理者の「すべてのワークスペース」の鍵)を持ち主付きで一覧し、失効させられます(鍵が漏れたときの止め方)。

### 1.2 環境変数

```
AB_CONTROL_URL=https://<control のホスト>
AB_API_KEY=wtt_...
```

導入を AI エージェントに任せた場合は、この 2 行がリポジトリ直下の `.env.agent`(git 管理外)に入っています([デプロイガイド 5.1](deploy.md#51-エージェント向けの設定推奨任意))。読み込みは `set -a; eval "$(tr -d '\r' < .env.agent)"; set +a`。

呼び出し方(どちらでも受け付けます):

```bash
curl -sS "$AB_CONTROL_URL/me" -H "Authorization: Bearer $AB_API_KEY"
curl -sS "$AB_CONTROL_URL/me" -H "x-api-key: $AB_API_KEY"
```

`GET /me` は持ち主と、その鍵の権限 `roleCap`(本人と同じなら `null`)・範囲 `keyScope`(`full` / `workspace`)・`keyWorkspaceId`(ワークスペースの鍵のときその ID)を返すので、最初に自分の鍵でどこで何ができるかを確かめられます。鍵の平文は発行時の応答にしか出ません。失効は `DELETE /me/api-keys/:kid`。失効した鍵と期限を過ぎた鍵はその時点から認証に通らず、一覧には失効または期限切れから 30 日間残ります(どの鍵を失効させたかを後から確かめられるように)。

### 1.3 エージェント側(横断側)で用意するもの

- **GA4 Data API または BigQuery への経路**(結果を読むレシピで使う。本製品は照会しません)
- **ヘッドレスブラウザ**(Playwright など。下書きの検証で使う)
- MCP サーバは **v1.1 で追加予定**です(REST の 1:1 ラッパ。まだリポジトリにありません)。当面は REST + OpenAPI を直接使ってください。CLI は作りません。

### 1.4 エラーの読み方

すべてのエラーは 1 つの封筒で返ります:

```json
{ "error": "validation_failed", "message": "…", "hint": "次にどうすればよいか", "path": ["variants", 0, "weight"], "issues": [] }
```

`error` は機械可読コード、`hint` は次に取るべき行動です。エージェントが自分で直すときは、この 2 つを見てください。

**正規表現の 422** は、理由のコード(`error`。`regex_syntax` / `regex_unsupported_escape` / `regex_too_large` など)を返し、`message` に理由と書き換え方を書きます。式の中の位置は `index`(0 始まり)と `length` で示します。書き換えの例があるときだけ、`hint` に `書き換えの例: …` が付きます(例が無い理由では `hint` は付かないので、`message` を読んで書き換えてください)。`path` は値の欄を指します。

**メンテナンス中の 503**: 更新などの間は、ログイン以外の変更操作が `503 write_frozen` になります(`hint` に理由と再開の見込み、`Retry-After` ヘッダーと封筒の `retryAfter` に待つ秒数)。読み取り(GET)と配信条件の確認(`POST /sites/{sid}/evaluate`)は使えます。`Retry-After` の秒数だけ待ってから再試行し、長引くときは人に知らせてください。凍結の状態は `GET /capabilities` の `writeFreeze`(`null` = 凍結していない)で事前に確かめられます。

**API の版と 426**: 作業の初めに `GET /capabilities` の `apiVersion`(API 契約の版)を確かめ、前回の作業のときと違えば `/openapi.json` を読み直してください(要求や応答の形が変わっていることがあります)。どの応答にも `x-wtt-api-version`(今の版)と `x-wtt-min-client-version`(書き込みを受け付ける最低の版。`/capabilities` の `minClientVersion` と同じ値)のヘッダーが付きます。版を名乗りたいエージェントは、要求に `x-wtt-client-version: <対応している apiVersion>` を付けられます。付けた場合、その版が最低の版より小さいと、変更操作が `426 client_too_old` になります(読み取りは断られません)。付けなければ版の判定はされません。426 を受けたら、`/openapi.json` を読み直して変わった点を確かめ、人に知らせてから、新しい形で送り直してください。

**製品の版**: 作業の初めに `GET /capabilities` の `productVersion` で、この導入の製品の版を確かめられます(公開リポジトリの Release と同じ版名。開発の build では `dev`)。`apiVersion`(要求の形の版)とは別のものです。要求の形を合わせるには `apiVersion` を使ってください。ログインせずに読める URL(`/llms.txt`・`/openapi.json`)には製品の版名は出ません。

---

## 2. レシピ

### レシピ 1: エクスペリエンスを作って公開まで(編集者 / 管理者)

```bash
# 1. サイトを確認する(id は人間が管理画面で作ったもの)
curl -sS "$AB_CONTROL_URL/workspaces/$WID/sites" -H "Authorization: Bearer $AB_API_KEY"

# 2. エクスペリエンス(experiment)を作る(パターン a(名前 A・オリジナル)と b(名前 B)が 50:50 で自動生成される。`"kind":"single"` を足すとパーソナライズで、パターン a(名前 A)が重み 100 で 1 つ。省略は `test`)
curl -sS -X POST "$AB_CONTROL_URL/sites/$SID/experiments" -H "Authorization: Bearer $AB_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"id":"exp_hero_q1","name":"Hero Q1","urlMatch":{"include":[{"page":{"part":"path","op":"startsWith","value":"/lp/"}}]},"trafficPercentage":100}'

# 3. パターン b の変更(change)を全置換する(空配列で全消し。オリジナルの a には変更を保存できない)
curl -sS -X PUT "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/variants/b/changes" \
  -H "Authorization: Bearer $AB_API_KEY" -H 'content-type: application/json' \
  -d '[{"id":"c_text","type":"TEXT","selector":"h1.hero","payload":{"text":"新しい見出し"}}]'

# 4. 評価計画を決める(テストだけ。判定に使う目標の g_lead は、先に下の「パターンの組み替え・メモ・目標名」の目標の例で作っておく。ほかの項目は省けば既定値)
curl -sS -X PUT "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/evaluation-plan" \
  -H "Authorization: Bearer $AB_API_KEY" -H 'content-type: application/json' \
  -d '{"plan":{"primaryGoalId":"g_lead","targetPerVariant":5000}}'

# 5. 開始(管理者。遷移と公開は一緒に確定する)
curl -sS -X POST "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/status" \
  -H "Authorization: Bearer $AB_API_KEY" -H 'content-type: application/json' -d '{"status":"running"}'
```

**評価計画と開始**(テストだけ。パーソナライズには評価計画も結果も無く、404 `results_not_applicable`):

- 評価計画は、何を・いつまで集めて・どう判定するかの約束で、結果を記録するサイト(`GET /sites/:sid` の `resultsEnabled` が `true`)で開始した時点に固定されます。必須は判定に使う目標(`primaryGoalId`)だけです。目標が無い開始と、基準(`baselineVariantId`。既定はオリジナルの中で先頭のパターン、オリジナルが無ければ先頭のパターン)の重みが 0 の開始は 422 `evaluation_plan_incomplete` です
- `GET …/evaluation-plan` は、保存していない項目を既定値で埋めた形(最低期間 14 日・最大期間 8 週・確率のしきい値 95 など)と `cautions`(最低期間が短い・しきい値が低い・目標参加者数が無い。開始は止めない)を返します。目標参加者数(`targetPerVariant`、パターンごと)が空だと、人数に関係なく最低期間の終わりに判定します
- 開始後に受け付けるのは、評価時点の前に `minDays`・`maxWeeks` を増やす・`targetPerVariant` を増やす(新しく設ける)変更だけです(`reason` を添えると変更の履歴に残ります)。縮める変更、判定の基準(`delta`・`rope`・`threshold`)・判定に使う目標・基準の変更は 409 `evaluation_plan_locked`、評価時点の後は 409 `evaluation_already_fixed` です。早く終えるときは終了し、基準を変えるときは複製して新しいテストにします。目標参加者数のある計画を延ばすときに、到達を確かめる読み取りができなければ 503 `results_read_unavailable`(時間をおいてやり直す)
- 結果を記録しないサイトでの開始は成功し、応答の `warnings` に `path: "results"` が出ます(結果はツールに残らず、後から記録を有効にしても、このテストは記録されません)。`path: "resultsCapacity"` は計測用のデータベースの空きが少なくなる見込みの警告です(開始は止めない)
- 評価計画の保存は公開の対象になりません(「未公開の編集あり」になりません)

**開始・再開と画像**: 開始・再開(`status: "running"`)は、状態を変える前に、変えた後に配信する内容(ほかの配信中のエクスペリエンスを含む)を公開と同じ画像の確かめにかけます。通らなければ、状態を変えずに 409 `asset_missing` か `asset_other_site` を返します(封筒の `assetProblems` に URL と変更の場所が入ります。その変更を直してからやり直してください)。一時停止・終了は配信を止める操作なので、画像の確かめを省きます。

- 開始・再開が `409` を返したとき(公開の準備の失敗)は、状態は変わっていません。封筒の `error`・`message` を読んでください。画像の確かめ(`asset_missing`・`asset_other_site`)と、設定の作成時のコード(`legacy_targeting`・`unknown_audience`・`unknown_goal`・`invalid_regex`・`config_too_large` など)は内容の不備なので、`hint` に従って直してからやり直してください。`kv_put_failed`・`kv_verify_failed`・`version_reservation_failed`・`publish_failed` は一時的な失敗なので、数秒後に同じ状態の変更を送り直してください。
- 状態の変更は、一時停止・終了も含めて、`409 stale_preview`(確認した後に内容が変わった)・`409 transition_conflict`(別の公開と重なり続けた。一時停止・終了は 1 回自動でやり直した後)・`409 publish_reservation_expired`(公開の予約が切れた)・`409 publish_record_missing`(公開の記録が無い)では状態を変えていません。エクスペリエンスと公開の確認を読み込み直して確かめてから、同じ状態の変更を送り直してください(`expectDigest` を付けるなら、`transitionDigest` を取り直します)。
- `409 invalid_transition` は、今の状態からその状態へは変えられないか、確かめた後に状態・サイト設定・評価計画・パターンの設定が別の操作で変わったことを示します。送り直さず、エクスペリエンスを読み込み直して今の状態と `hint` を確かめ、操作を決め直してください。
- `503 publish_outcome_unknown` は、公開が確定したか分からないことを示します。送り直す前に、公開履歴(`GET /sites/{sid}/publishes`)とエクスペリエンスの状態を読み直してください。
- 一時停止・終了は、公開の準備(設定の作成・配信の設定の書き込み)に失敗しても状態を変え、`200` の `publish.ok: false` で返ります。訪問者には前の公開内容が配られ続けるので、`publish.error`・`publish.hint` を見て原因を直し、`POST /sites/{sid}/publish` で公開してください。
- 公開(状態の変更に伴う公開を含む)が `ok: true` で、`warnings`(状態の変更の応答では `publish.warnings`)に `path: "delivery"` があれば、公開は確定しており、配信への反映だけが遅れています。通常 15 分以内に自動で反映されます。続くときは `GET /sites/{sid}` を読み、`activeKvStaleReason` が `config_missing`(配信の設定が見つからない)なら公開し直し、`staticStale` が `true` のままなら `POST /sites/{sid}/static/redeploy` で設置タグの配信ファイルを作り直してください。

**対象 URL(`urlMatch`)**は、含める行(`include`)と除く行(`exclude`)で書きます。含める行のどれかに一致し、除く行のどれにも一致しないページが対象です。ページの URL・ホスト・パス・パラメータの条件は、対象 URL だけに書きます(配信条件・オーディエンスには書けません。下の「ページの条件を対象 URL に移す」)。

```json
{ "include": [
    { "page": { "part": "path", "op": "startsWith", "value": "/lp/spring/" } },
    { "page": { "part": "host", "op": "equals", "value": "shop.example.com" },
      "and": [{ "part": "path", "op": "contains", "value": "/sale/" }],
      "params": [{ "name": "utm_source", "op": "equals", "value": "news" }] } ],
  "exclude": [
    { "page": { "part": "path", "op": "contains", "value": "/lp/spring/old/" } } ] }
```

- **行**は `{ "page": …, "and"?: [...], "params"?: [...] }` です。`page` と `and` と `params` のすべてを満たすと、その行に一致します(上の例の 2 行目は「ホストが `shop.example.com` で、かつパスに `/sale/` を含み、かつ `utm_source` が `news`」)。`page` は `{ "part": "url" | "path" | "host", "op", "value" }` で、`part` を省略すると URL 全体です。`op` は URL が `equals` / `contains` / `startsWith`(URL 全体の正規表現は使えません。下の「踏みやすい制約」)、パスが `equals` / `contains` / `startsWith` / `regex`、ホストが `equals` / `endsWith` / `contains` / `regex` です。ホストの `endsWith` はドット区切りの境界で一致します(`example.com` はサブドメインの `www.example.com` に一致し、`notexample.com` には一致しない)
- **「かつ」のページの一致**(`and`)は、`page` と同じ形のページの一致の配列です。1 つの行で、ホストとパス(または URL)を組み合わせて絞るときに使います(例: 「ホストが X で、かつパスが正規表現に一致する」= `page` にホストの条件、`and` にパスの条件)。`part` は `url` / `path` / `host` のどれでもよく、URL 全体の正規表現は `page` と同じく使えません。行の先頭の条件は `page` に置きます(`page` を省いて `and` だけの行は書けません)
- **GET で読んだ行を書き戻すときは、`and` ごと送ってください**。`and` を落として送ると、その条件が外れて保存され、配信先が広がります(除く行なら、除いていたページが対象に戻ります)
- **パラメータの条件**(`params`)は URL のパラメータを見ます。`op` は `equals`(値が一致。`value` は空文字も可で、`?ref=` のように値が空のパラメータに一致)/ `contains`(値を含む。`value` は 1 字以上)/ `exists`(そのパラメータがある。`value` は書かない)。名前と値は大文字と小文字を区別し、値は percent-encoding を解いた文字列(`+` は空白)を、前後の空白も含めてそのまま比べます。**同じ名前のパラメータが複数あれば、どれか 1 つの値が条件を満たせば一致**します(`?utm_source=a&utm_source=news` は `equals news` に一致)
- 「パラメータが無い」「値が一致しない」の演算子はありません。除く行で書きます(例: `utm_source` の無い `/lp/` のページだけ = 含める「パスが `/lp/` で始まる」+ 除く「パスが `/lp/` で始まり、かつ `utm_source` がある」)
- **上限**: 含める 1〜10 行(必須)、除く 0〜10 行(省略可)、1 行の `and` 0〜5 個、1 行のパラメータ 0〜5 個、パラメータの名前 1〜256 字。1 つのエクスペリエンスの対象 URL の全部の行(`and` を含む)の正規表現の命令数の合計は 500 まで(超えると保存が 422)。空の `exclude`・`and`・`params` は保存のときに省きます。行・`and`・パラメータは送った順のまま保存し、行どうし・`and` の中・パラメータの中の順を入れ替えただけの保存は、開始後のテストでも「テスト中の変更」になりません。`page` と `and` の要素を入れ替えた保存は、意味が同じでも別の形と見て、「テスト中の変更」になります
- **判定できない行**(URL を解析できないページ、パスが 256 字を超えるページでのパスの正規表現など。行の `page`・`and`・パラメータのどれか 1 つでも判定できなければ、その行は判定できない): 除く行が判定できないページは対象外、判定できない含める行は一致しない扱いです(配信先を広げないため)
- **古い形**(一番外側に `op` / `value` / `part` を置いた 1 つのページの一致)は 422 `invalid_input`(`path: ["urlMatch"]`、`hint` に新しい形の例)です。1 つのページの一致は、含める 1 行の `page` に入れてください: `{ "include": [{ "page": { "part": "path", "op": "startsWith", "value": "/lp/" } }] }`

目標(`goal`)の `PAGEVIEW` は 1 つのページの一致のままで、`config` は `{ "page": { "part": "path", "op": "equals", "value": "/thanks/" } }` です(行・除く・パラメータは使えません)。目標の古い形 `{ "urlOp", "urlValue" }` は受け付けず 422 です。

**ページの条件を対象 URL に移す**(v1.0 で変わった点。v0.11 以前から更新した導入向け):

- 配信条件(`targeting`)とオーディエンスの定義(`definition`)で、ページの URL・ホスト・パス・パラメータの条件(`ctx` が `url` / `host` / `path` / `query`)は使えなくなりました。送ると 422 で、配信条件は `invalid_experiment_targeting`、オーディエンスは `invalid_audience_definition` です(`hint` に対象 URL での書き方)。閲覧したページ(`hist: "visited"` の `page`)・リファラー・目標の `PAGEVIEW` は変わりません
- v1.0 への更新の前に保存した古い条件は残っていて、エクスペリエンスとオーディエンスの取得・一覧・複製の応答の `targeting` / `definition` に出ることがあります(`/openapi.json` では「使えなくなった条件」と説明しています)。そのままでは、`targeting`(`definition`)を送る保存と、開始・再開が 422 です。開始・再開は、配信条件が参照する同じサイトのオーディエンスに古い条件が残っているときも 422 です。`targeting` を送らない `PATCH`(名前・メモ・配信率など)・一時停止・終了・削除・複製はできます。複製は古い条件ごと写すので、写した下書きも直します
- 直し方: 古い条件の意味を対象 URL の行に書き、配信条件(オーディエンスの定義)からその条件を消して保存します。一時停止になっていれば、その後に再開します。**古い条件が、v1.0 への更新の前の対象 URL と「かつ」で組み合わさっていたときは、新しい行を足さずに同じ行に入れます**(パラメータの条件は行の `params` に、ホスト・パス・URL の条件は行の `and` に入れる)。別の行に足すと「または」になり、配信先が広がります
- v1.0 への更新のとき、古い条件を持っていた配信中のエクスペリエンス(直接、または参照するオーディエンスに持っていたもの)は、データベースの更新で一時停止になっています。変更履歴に `via: "system"` の `experiment.status` の行(`detail.reason` が `page_condition_moved`)が残ります。直して再開すると、その後の公開で、結果に「テスト中の変更」が 1 件記録されます(届く定義の書き方が変わるため。判定は止まりません)
- 対象 URL では書けない形と、代わりの書き方:
  - ページの条件と訪問者の条件を `or` でまたぐ形(例: 「`/lp/` のページ、またはスマートフォンの訪問者」)→ エクスペリエンスを 2 つに分けます(片方は対象 URL を `/lp/` に、もう片方は対象 URL をサイト全体・配信条件を端末に)。両方に当たるページでは、重なったときの優先(下の「踏みやすい制約」)で表示が決まります
  - オーディエンスの中の `not` の下のページの条件(例: 「`/cart/` 以外のページで、料金ページを見た人」)→ ページの部分は、エクスペリエンスの対象 URL の除く行で書きます
  - ページの条件を持つオーディエンスを、いくつものエクスペリエンスで使い回す形 → ページの条件はエクスペリエンスごとに対象 URL に書き、オーディエンスには訪問者の条件だけを残します
- 配信条件の確かめ(`POST /sites/{sid}/evaluate`)は `query` を受けなくなりました。対象 URL のパラメータは `url` から読みます
- この変更は API 契約の版(`GET /capabilities` の `apiVersion`)6 で入りました(行の `and` も同じ版です。v1.0 の版は 7)。版 5 以前を前提にした手順や保存済みの要求の本文は、`/openapi.json` を読み直して新しい形に直してください

変更の型(`type`)は `TEXT` / `IMAGE` / `HIDE` / `ATTRIBUTE` / `HTML` / `CSS` / `CUSTOM_JS` の 7 種で、正確な形は `/openapi.json` にあります。

画像アップロードと IMAGE の変更が無効な導入があります(R2 を使わない構成)。IMAGE を使う前に `GET /capabilities` の `imageUpload` を見てください。`false` のときはアップロードが 409、IMAGE の変更の保存が 422(`image_upload_disabled`)になるので、画像の差し替えは ATTRIBUTE の `src` で行います。

**画像(IMAGE の変更に使う画像)**: 画像はエクスペリエンスではなくサイトに属し、サイトの画像の一覧で管理します(既定で 1 サイトあたり合計 1GB・1,000 枚まで)。IMAGE の変更に画像を使う手順は次の 4 つです。

1. `GET /capabilities` の `imageUpload` を見ます。`false` なら、この導入には画像の一覧がありません(上の段落)
2. `POST /sites/:sid/assets` に `file`(と任意の `name`)を multipart で送ります(編集者以上)。応答の `publicUrl` を IMAGE の `src` に書きます
3. 同じ画像を別のパターンで使うときは、上げ直さずに `GET /sites/:sid/assets`(閲覧者以上)の `name` で探します。一覧の各件は公開 URL を持たず、応答の上の段の `urlPrefix` と各件の `path` をつないだもの(`urlPrefix` + `path`)が公開 URL です(1,000 枚の一覧でも応答を小さくするため)。公開ベースを変える前に上げた画像だけは、`path` の代わりに `publicUrl` が入るので、それをそのまま使います
4. 消すときは `DELETE /sites/:sid/assets/:aid`(編集者以上)です。200 なら削除待ちで、24 時間の後に、どこでも使われていないことを確かめてから消えます(使われていれば一覧に戻り、`keptAt` が付きます)。409 `asset_in_use` なら、`usedBy` のパターンの変更から外してからやり直します。`deliveredIn`(公開したときの内容で使っているエクスペリエンス)があるときは、そのエクスペリエンスを削除するまで消せません

```bash
# 画像を上げる(name は管理用の名前。省くとファイル名)
curl -sS -X POST "$AB_CONTROL_URL/sites/$SID/assets" -H "Authorization: Bearer $AB_API_KEY" \
  -F "file=@hero_q1.png;type=image/png" -F "name=hero_q1.png"
# → 201 {"id":"asset_…","name":"hero_q1.png","publicUrl":"https://…/sites/<siteId>/images/asset_….png","thumbnail":"pending","usedBy":[],"inUse":false,"usage":{…}, …}

# 応答の publicUrl を IMAGE の変更の src に書く(PUT は変更の全置換)
curl -sS -X PUT "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/variants/b/changes" \
  -H "Authorization: Bearer $AB_API_KEY" -H 'content-type: application/json' \
  -d '[{"id":"c_img","type":"IMAGE","selector":"img.hero","payload":{"src":"<応答の publicUrl>"}}]'

# 一覧(使っているパターンは usedBy、公開したときの内容で使っているエクスペリエンスは deliveredIn。名前は experiments の表に 1 回だけ)
curl -sS "$AB_CONTROL_URL/sites/$SID/assets" -H "Authorization: Bearer $AB_API_KEY"
# → 200 {"urlPrefix":"https://…/sites/<siteId>/","assets":[{"id":"asset_…","name":"hero_q1.png","path":"images/asset_….png","thumbnail":"ready","creator":0, …}],"creators":[{"id":"<作った人の id>","name":"…"}], …}
# 作った人の ID と名前は各件に繰り返さず、上の段の配列 creators に 1 回だけ置く(各件の creator がその添字。creators[creator] で引く)
# 1 件の応答(アップロード・名前の変更)は、これまでどおり createdBy に ID と名前を持つ
# 一覧の画像の公開 URL(IMAGE の src に書く値)= urlPrefix + path
curl -sS "$AB_CONTROL_URL/sites/$SID/assets" -H "Authorization: Bearer $AB_API_KEY" \
  | jq -r '.urlPrefix as $p | .assets[] | select(.name == "hero_q1.png") | (.publicUrl // ($p + .path))'

# 管理用の名前を変える(公開 URL は変わらない)/ 削除待ちにする
curl -sS -X PATCH "$AB_CONTROL_URL/sites/$SID/assets/<画像の id>" -H "Authorization: Bearer $AB_API_KEY" \
  -H 'content-type: application/json' -d '{"name":"hero_q1_v2.png"}'
curl -sS -X DELETE "$AB_CONTROL_URL/sites/$SID/assets/<画像の id>" -H "Authorization: Bearer $AB_API_KEY"
```

- **名前**は管理用で、公開 URL には入りません(URL に入るのはサイトの ID とランダムな画像の ID だけ)。100 字まで。サイトの中で重なると、アップロードでは `hero_q1 (2).png` のように番号を付け、応答の `renamedFrom` に元の名前が入ります。アップロードでも、同じ名前の画像が同時に上がり続けたときと、同じ名前(番号違いを含む)の画像が多すぎて番号を付けられないときは 409 `asset_name_taken` で、画像は置かれません(別の名前を `name` に付けて送り直してください)。名前の変更で重なると 409 `asset_name_taken` です(削除待ちの画像の名前も、消えるまで数えます)
- アップロードに `experimentId` などほかの項目を付けると 422 です。サイトの上限(枚数・合計)を超えると 409 `asset_quota_exceeded`(`usage` を添えます。削除待ちの画像も消えるまで数えます)、1 枚の上限を超えると 413 `asset_too_large` です。アップロード・名前の変更・削除の応答の `usage` に、サイトの使用量が入ります
- **IMAGE の `src` に書けるのは**、そのサイトの画像の一覧にある画像の公開 URL(アップロード・名前の変更の応答の `publicUrl`、一覧では `urlPrefix` + `path`)だけです。一覧に無い・削除待ちの画像の URL と、縮小版(`thumbnailUrl`)の URL は 422 `asset_not_found` で、その保存では何も書かれません
- サイトの画像の URL を、文字参照(`&#…;`)・CSS のエスケープ(`\…`)・`%` の形で書いた変更は、種類を問わず 422 `asset_ref_encoded` です。HTML・CSS・ATTRIBUTE の変更に画像の URL を書くときも、そのままの形で書いてください
- 一覧の `usedBy`(と `inUse`)は、下書きの IMAGE と ATTRIBUTE の `src` だけを見ます。HTML・CSS の変更の中だけで使っている画像は「使っていない」と出て削除待ちにできますが、24 時間の後の確かめで使われていると分かれば消えずに戻ります
- **公開の確かめ**: 公開する内容(HTML・CSS・属性の値を含む)に、削除した画像・削除の途中の画像・同じ導入の別のサイトの画像の URL があると、公開は失敗します(`ok: false`、`error` が `asset_missing` か `asset_other_site`。`assetProblems` に URL・理由・`experimentId`・`variantId`・`changeId` が入ります)。公開の確認(`GET /sites/:sid/publish-preview`)の `assetProblems` で、公開の前に同じ一覧を見られます
- 縮小版(`thumbnailUrl`・`thumbnail`)は管理画面の一覧のためのもので、アップロード・名前の変更の応答の `thumbnailUrl` は `thumbnail` が `ready` のときだけ入り、それ以外(`pending`・`failed`・`skipped`)は `null` です。一覧では、ふつうは各件に `thumbnailUrl` が無く、`thumbnail` が `ready` の画像の縮小版は `urlPrefix` + `thumbs/<画像の id>.webp` です。縮小版の URL がこの形にならない件(`ready` でも縮小版がまだ記録されていない件など)だけ、各件に `thumbnailUrl`(文字列か `null`)が入り、そのときはその値を使います。`GET /capabilities` の `imageThumbnails` が `false` の導入では作りません(`thumbnail: "skipped"`)

公開の失敗は **HTTP 200 + `{"ok": false, "error": …}`** で返るので、`ok` を必ず見てください。

**パターンの組み替え・メモ・目標名**:

```bash
# パターンの集合を全置換する(下書きのときだけ)。original / description を省いたパターンは保存済みの値を保つ(新しいパターンは false / 空)
curl -sS -X PUT "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/variants" -H "Authorization: Bearer $AB_API_KEY" \
  -H 'content-type: application/json' \
  -d '[{"id":"a","name":"A","weight":34,"original":true},{"id":"b","name":"B","weight":33},{"id":"c","name":"C","weight":33,"description":"見出しを短くした案","analytics":{"overrides":{"variantName":"short_headline"}}}]'

# パターンのメモだけを直す(状態にかかわらずできる。公開の対象にならない)
curl -sS -X PATCH "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/variants/b" -H "Authorization: Bearer $AB_API_KEY" \
  -H 'content-type: application/json' -d '{"description":"ボタンの色だけを変えた案"}'

# 目標を作り、dataLayer に出す目標名を指定する(analytics を省くと ab_goal_name は目標 ID)
curl -sS -X POST "$AB_CONTROL_URL/sites/$SID/goals" -H "Authorization: Bearer $AB_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"id":"g_lead","name":"資料請求の完了","type":"PAGEVIEW","config":{"page":{"part":"path","op":"equals","value":"/thanks/"}},"analytics":{"overrides":{"goalName":"lead"}}}'
```

- **オリジナル**(`original: true`)は、変更を持たずに元のページをそのまま見せるパターンです。テストでだけ使え、数に制限はありません(A/A のテストも組めます)。パーソナライズで `true` にすると 422 `original_not_allowed`。`PUT …/variants` で `true` にしたパターンの変更は、同じ保存で消えます
- オリジナルのパターンへの `PUT …/variants/:vid/changes` は、空配列なら 200(`count: 0`。何もしない)、1 件以上なら 422 `variant_original` です
- テストからパーソナライズへの複製(`mode: "variant"`)でオリジナルのパターンを選ぶと 422 `duplicate_original_variant` です。複製はオリジナルの印とメモも写します
- **メモ**(`description`)は社内用の欄で、1,000 字まで(超えると 422 `description_too_long`)。設置タグのファイルにも dataLayer にも出ません。エクスペリエンスのメモは body が `description` だけの `PATCH /sites/:sid/experiments/:eid` で、パターンのメモは `PATCH /sites/:sid/experiments/:eid/variants/:vid` で直します。どちらも状態にかかわらずでき、「未公開の編集あり」になりません(ほかのキーと一緒に送ると、ふつうの更新として扱います)
- **目標の外部計測**(`analytics`)は、目標の作成と `PATCH /sites/:sid/goals/:gid` で受けます。`PATCH` で `"analytics": null` を送ると指定を消し、次の公開から `ab_goal_name` は目標 ID に戻ります。目標名はいつでも変えられ、変えて公開した時点から `ab_goal_name` の値が変わります(集計は `ab_goal_id` で行ってください)。応答の目標の `analytics` は、指定が無ければ `null` です

### レシピ 2: 下書きを検証する(公開前に本物のページで見る)

本物のページでパターンを見る方法は 2 つあり、見たいものが設置タグのファイルの compiled config(公開で作る設定)に載っているかどうかで使い分けます。

- **compiled config に載っているエクスペリエンスは、URL だけで見られます(設置タグ経由のプレビュー)**: 設置タグのあるページを `#__ab_preview=<エクスペリエンス ID>:<パターン ID>` 付きの URL で開くと、指定したパターンを強制的に表示します。注入も認証も要りません。複数のエクスペリエンスはカンマ区切りで指定します(`#__ab_preview=exp_a:b,exp_b:a`)。下の注入と同じく完全隔離モードで、指定したエクスペリエンスだけを適用し、Cookie・consent・decision 通信・目標・Exposure に触れません。`window.AB.getPreviewReport()` も下と同じ形で読めます。設置タグは、プレビューの処理を設置タグと同じオリジンの別ファイル `/s/preview/<hash>.js` から読みます(通常の訪問者は読みません)。読めなかったときは何も適用せず元の表示のままにし、`getPreviewReport()` は空配列になります(このレシピの末尾の「`getPreviewReport()` が空配列(`[]`)のとき」)
- **compiled config に載っていないものは、`draft-bootstrap` を注入します**: compiled config に載るのは配信中(`running`)のエクスペリエンスだけで、内容は最後に公開した時点のものです。下書き・一時停止中のエクスペリエンスを URL だけで指定すると `error: "unknown experiment or variant"` の行になり、配信中のエクスペリエンスについても、保存しただけで公開していない編集は表示されません。これらは次の手順で見ます

```bash
BOOT=$(mktemp) && export BOOT &&   # 推測できない名前で、所有者だけが読めるファイルを作る
curl -sS "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/draft-bootstrap" \
  -H "Authorization: Bearer $AB_API_KEY" > "$BOOT"
```

`/tmp/draft-bootstrap.js` のような決まった名前は使いません。同じ端末の別のアカウントが先にその名前でファイルを置いておくと、中身(未公開のコード)を読まれたり、注入する前に差し替えられたりするためです。使い終わったら `rm -f "$BOOT"` で消します。

得られるのは設置タグのファイルと同形式の**完全に機能する** bootstrap JS(compiled config + runtime)です。KV にも本番の配信ファイルにも書き込まれませんが、隔離されるかどうかは**ページの URL に `#__ab_preview=` フラグメントが付いているかだけ**で決まります。

**警告**: `addInitScript` で注入したのに URL にフラグメントを付け忘れると、下書きは**本番として**動きます。`needsProfile: false` のサイトでは未公開のエクスペリエンスがそのまま適用され、訪問者 ID の Cookie(サイト設定の `正本 Cookie 名`。新しいサイトの既定は `_wtt_vid`、v0.11 より前に作ったサイトは `_ab_vid`)が作られ、`ab_exposure` が dataLayer / GA4 に送られます(存在しないエクスペリエンス ID のイベントとして実データに混入します)。加えて二重起動ガードにより、そのページに設置タグがあっても本番側のエクスペリエンスは止まります。**`goto` する URL には毎回 `#__ab_preview=<エクスペリエンス ID>:<パターン ID>` を付けてください**。付け忘れに気づく手段は無いので、注入と `goto` は必ずセットで書いてください。

これをヘッドレスブラウザに注入し、`#__ab_preview=<エクスペリエンス ID>:<パターン ID>` でパターンを固定します:

```js
// Playwright
const boot = require("fs").readFileSync(process.env.BOOT, "utf8"); // 上の BOOT を export したシェルから実行する
await page.addInitScript({ content: boot });
await page.goto("https://www.example.com/lp/#__ab_preview=exp_hero_q1:b");
const report = await page.evaluate(() => window.AB.getPreviewReport());
```

`report` は、変更ごとの適用結果です:

```json
[{ "experimentId": "exp_hero_q1", "variantId": "b",
   "changes": [{ "changeId": "c_text", "type": "TEXT", "selector": "h1.hero", "matched": 1, "applied": true }] }]
```

- `matched: 0` = **セレクタが外れている**(最も多い失敗)。`applied: false` と合わせて修正の根拠にしてください
- `error` は適用時の例外メッセージ(CUSTOM_JS の throw、CSP でのブロックなど)。HTML `runScripts` の `<script src>` は、**読込に成功した後で投げた例外**も後から `applied: false` / `error` に反映されます。ただし **inline スクリプトがタイマー等から後で投げた例外**は、どの変更のものか帰属できないため report には出ません(同期の例外は出ます)
- プレビューは**完全隔離モード**です: 指定したエクスペリエンスだけを強制適用し、Cookie・consent・decision 通信・目標・Exposure に一切触れません。したがって**プレビューの閲覧は計測に混ざりません**
- 通常表示では `window.AB.getPreviewReport()` は `null` を返します
- **注入は `addInitScript`(ページのどのスクリプトよりも先に走らせる)**。`page.evaluate` や `page.goto` の後に流し込むと DOM の適用が間に合いません。対象ページに**設置タグがあっても下書きが優先されます**。runtime は 1 ページ 1 起動で、後から走った設置タグの bootstrap は何もしません(`window.AB` も上書きされません)
- **CSP を出しているページでは設置タグを消さずに注入してください**。注入したコードには `document.currentScript` が無く nonce を取れないため、runtime は**設置タグの nonce を引き継いで** CSS / HTML の `<script>` / CUSTOM_JS を適用します。設置タグを外したページに注入すると、nonce が要るページでは適用がブロックされます

**`getPreviewReport()` が空配列(`[]`)のとき**: プレビューの処理が動けば、`report` には指定したエクスペリエンスごとに必ず 1 行が入ります(ID の誤りやフラグメントの書式の誤りも、`error` 付きの行になります)。したがって空配列は、プレビューの処理がまだ始まっていないか、始められなかったことを表します。上の手順のように下書きの bootstrap を注入した場合は、プレビューの処理が bootstrap に含まれているので、この状態は読むのが早すぎたときか、下の 2. の `wtt: preview failed` が出たときにしか起きません。始められないことがあるのは、このレシピの冒頭で紹介した設置タグ経由のプレビューで、別ファイル `/s/preview/<hash>.js` を読めなかったときです。原因は次の順に確かめます。

1. **読むのが早すぎないか**: 設置タグは別ファイルを、サイト設定の `decisionTimeoutMs`(`GET /sites/:sid` の応答にあります。300〜3000 ミリ秒)まで待ちます。ページの `load` の後にこの時間だけ待ってから、もう一度 `getPreviewReport()` を読んでください。まだ空なら、読み込めなかったと判断します
2. **Console のメッセージ**: 読み込めなかったときは `wtt: preview unavailable`、読み込んだ後に処理が例外で止まったときは `wtt: preview failed` が出ます。どちらも `console.debug` なので、Chrome の DevTools ではログレベルで Verbose を表示しないと見えません。Playwright では `page.on("console", …)` で、`type()` が `debug` のメッセージとして受け取れます
3. **別ファイルの HTTP ステータス**: 設置タグのファイル(`/s/<siteId>.js`)の中に、読みに行く別ファイルの URL(`/s/preview/` に続く 12 桁の 16 進数と `.js`)が書かれています。DevTools のネットワークの記録(または HAR)でこの URL への要求を探すか、次のように直接確かめます

```bash
TAG_HOST=www.example.com   # 設置タグを配っているホスト
P=$(curl -sS "https://$TAG_HOST/s/$SID.js" | grep -o '/s/preview/[0-9a-f]*\.js' | head -n 1)
if [ -n "$P" ]; then
  curl -sS -o /dev/null -w '%{http_code}\n' "https://$TAG_HOST$P"   # 200 なら別ファイルはある
else
  echo "設置タグのファイルが取れていません(先に https://$TAG_HOST/s/$SID.js を確かめる)"
fi
```

- **404**: 設置タグのファイルが指す別ファイルが、配信側にもうありません。配信側に残すプレビューの別ファイルは、ツールの更新のうち、プレビューの処理が変わった直近 2 回分のものだけです。ツールを更新した後は、1 時間ごとの定期処理が設置タグのファイルを順に作り直します。この作り直しがまだ済んでいないか、作り直しに失敗して、設置タグのファイルがツールの更新 2 回以上前のまま残っていると、404 になることがあります。公開し直すか、`POST /sites/:sid/static/redeploy`(管理者以上)で設置タグのファイルを作り直してください。応答の `staticDeploy` が `deployed` なら、1 分ほど待ってから開き直します。`pending` なら自動で再試行されるので、`GET /sites/:sid` の応答の `staticStale` が `false` になってから開き直します。`skipped` は、配信ファイルを更新する仕組みが設定されていないことを表します。このときは、下書きの bootstrap を注入する方法でプレビューしてください
- **200 なのに読み込めない**: ページの CSP にブロックされたか(Console に CSP の違反のメッセージが出ます)、`decisionTimeoutMs` までに読み終わらなかったかです。CSP は `docs/site-install.md` の「10. コードの変更と CSP」を確かめ、時間切れなら通信環境を変えて試すか、`decisionTimeoutMs` を上げてください
- **要求そのものが出ていない**: 2. の Console のメッセージと、設置タグのファイル(`/s/<siteId>.js`)そのものが読み込まれているかを確かめてください。DevTools のネットワークの記録で別ファイルへの要求が `(blocked:csp)` と表示されているときは、ページの CSP にブロックされています。上の「200 なのに読み込めない」の CSP の説明を見てください

どの原因でも、上の手順で下書きの bootstrap を注入すれば、別ファイルを読まずにプレビューできます。

### レシピ 3: 結果を読む

結果は 2 通りで読めます。管理画面の結果のタブと同じ数字(このツールが記録した参加と CV。結果を記録するサイトのテストだけ)と、GA4 / BigQuery で集計するためのクエリです。

**管理画面と同じ結果**(閲覧者以上):

```bash
curl -sS "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/results" -H "Authorization: Bearer $AB_API_KEY"
```

- 状態は軸ごとに分かれています: `phase`(`interim` = 速報 / `fixed` = 評価時点の記録 / `stopped` = 評価時点前に終了したときの記録)・`quality`(`ok` / `warning` / `blocked`)・`records`(`available` / `purged` = 参加者ごとの記録は保持期間を過ぎて削除済み)・`collection`(`enabled` / `site_disabled` / `store_missing` / `not_recorded` = 結果を記録せずに開始したテスト)
- **速報の数字で採用を決めないでください**。評価時点(`evaluation.evaluationAt`)の前は、各パターンの `state` が `null` で、判定を出しません。速報の確率は、見るたびに偶然高く出た値に当たる機会が増えます。差の無い 2 つのパターンでも、毎日判定して最初に勝ちと出た日に止めると約 27% が勝ちと出ます(評価時点を固定すると約 5%)
- 評価時点を過ぎると、その時点の値で判定を 1 回だけ出して記録し、以後は同じ値を返します(参加者ごとの記録を消した後も)。誰も読まなくても、1 日 1 回の定期処理が記録を作ります
- 判定 `variants[].state` は基準以外のパターンごとに、上から順に当てはめます: `blocked_quality`(データ品質の問題で判定不可。割り振りの偏り・混在・収集の停止)/ `adopt`(採用候補)/ `worse`(悪化の可能性が高い)/ `equivalent`(実務上ほぼ同等。同等とみなす幅を決めたときだけ)/ `insufficient`(判断材料が不足。「差が無い」ではなく「この人数では決着しなかった」)。判定に要る最低の件数を満たさない比較(`minCountMet: false`)は `insufficient` です。パターンが 3 つ以上のときは、比べる回数でしきい値を引き上げて使います
- 注記は `notes: [{ key, params }]` の形で、文言を持ちません。各鍵の意味は下の「注記の鍵」の表にあり、数値の読み方は表の「説明の項目」(`docs/experiment-results.md` の見出し)にあります(`helpKeys` は、その応答に関係する説明の項目の鍵)。人に報告するときは、品質の注記(`quality_blocked_*`・`collection_failures`・`collection_stops`・`apply_failures`)と `stopped_early`(評価時点前に終了)も必ず伝えてください
- 速報は 5 分間同じ値を返します。読み取りが混み合っているか今日の読み取りの上限に達したときは、前に計算した速報に注記 `interim_stale` を付けて返します(繰り返し読み直さないでください)
- 下書きは 409 `results_not_started`、パーソナライズは 404 `results_not_applicable` です
- 記録に写した定義(`definition`)の `urlMatch` は、v1.0 より前に作られた記録では、古い形(1 つのページの一致 `{ "part", "op", "value" }`)のままです。両方の形を読めるようにしてください

**注記の鍵**(`notes[].key`)。`params` の割合は 0〜1 の小数、時刻は epoch ミリ秒、時間は時間(h)です。「説明の項目」は `docs/experiment-results.md` の見出しです(`helpKeys` に入る鍵の項目)。

| 鍵 | 出るとき | `params` | 説明の項目 |
|---|---|---|---|
| `interim` | 評価時点の前の速報。判定の状態は出ない | `evaluationAt`(判定が出る時刻) | 評価時点の決まり方 |
| `interim_stale` | 読み取りが混み合っているか今日の読み取りの上限に達したので、前に計算した速報を返した(保存した速報も無ければ数値なし) | `reason`(`budget` = 今日の読み取りの上限 / `busy` = ほかの再計算の最中)、`computedAt`(返した速報の計算時刻。数値なしのときは付かない) | — |
| `stopped_early` | 評価時点の前に終了した。判定は終了の時点の値 | `evaluationAt`(本来の評価時点)、`stoppedAt` | 評価時点の決まり方 |
| `min_count_not_met` | そのパターンと基準の比較が、判定に要る最低の件数(各群で CV の見込みと CV しない人の見込みが 10 件以上)を満たさない。状態は `insufficient` | `variantId` | 判定の 5 つの状態 |
| `zero_weight` | 重み 0 のパターン(配信していない)。判定・割り振りの偏りの検査・比べる回数から外す | `variantId` | パターンが 3 つ以上のとき |
| `quality_blocked_srm` | 割り振りの偏り(p < 0.001)。判定不可 | `p` | 割り振りの偏り |
| `quality_blocked_mixed` | 混在の割合が 1% を超えた。判定不可 | `rate` | 混在 |
| `quality_blocked_stops` | 収集の停止の割合が上限を超えた。判定不可 | `ratio`、`limit`(上限 = min(5%, 0.5 ÷ √C)) | 収集の停止 |
| `collection_stops` | 収集の停止があったが上限以下。警告(判定は出す) | `ratio`、`hours`(止まっていた時間)、`limit` | 収集の停止 |
| `collection_failures` | 収集できなかった送信の割合(目安)が 1% 以上。警告。記録では記録を作った時点の値 | `ratio`、`failedSends` | 収集できなかった送信 |
| `apply_failures` | そのパターンで、変更が効かず回復していない参加者の割合が 1% 以上。警告 | `variantId`、`rate` | 適用に失敗した人 |
| `aa_test` | 基準と、ほかのどれかのパターンの両方に変更が無い(A/A テスト)。記録では記録に写した定義から、速報では今の定義から判断する | — | 基準のパターン |
| `baseline_not_original` | 基準に変更がある(結果は「そのパターンとの比較」) | — | 基準のパターン |
| `test_changes` | 開始後に配信中の中身を変えて公開し、配信を確かめた | `count` | テスト中の変更 |
| `plan_changes` | 開始後に評価計画を延ばした | `count` | 計画を変えるとき |
| `purged` | 参加者ごとの記録は保持期間を過ぎて削除済み(表示は固定した結果) | `days`(サイトの保持期間の日数) | データの保持 |
| `not_recorded` | 結果を記録せずに開始したテスト(`collection: "not_recorded"`)。数値は無い | — | 結果を記録するには |
| `store_missing` | 計測用のデータベースが導入されていない(`collection: "store_missing"`)。数値は無い | — | 結果を記録するには |
| `definition_missing` | 結果の記録に、配信していた定義の写しが無い(数値と判定は記録のとおり) | — | — |
| `unpublished_changes` | そのパターンの保存済みの変更が、配信していた定義(実行中は今、終了したテストは終了の直前)と違う。テストで配信したのは編集の前の中身 | `variantId` | 採用と複製 |
| `edited_after_evaluation` | 評価時点の記録の後に、そのパターンの変更が編集された(記録に写した定義と保存済みの変更が違う) | `variantId` | 採用と複製 |

**終了と採用**(管理者):

```bash
# 終了して、採用したパターンを記録する(variantId: null は採用なし。note は任意で 1,000 字まで)
curl -sS -X POST "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/status" -H "Authorization: Bearer $AB_API_KEY" \
  -H 'content-type: application/json' -d '{"status":"archived","adoption":{"variantId":"b","note":"評価時点で採用候補"}}'
# 終了したテストの採用を記録し直す(上書き)
curl -sS -X PUT "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/adoption" -H "Authorization: Bearer $AB_API_KEY" \
  -H 'content-type: application/json' -d '{"variantId":"b"}'
```

- テストの終了では、公開に成功すると配信を止める公開と状態の変更が一緒に確定し、その後で結果と採用の記録を試みます。公開の準備に失敗して終了だけが確定した場合も、結果と採用の記録を試みます。応答の `results.recorded` が `false` なら、終了は済んでおり、結果の記録は自動で作り直されます。公開の結果は `publish.ok` で確認してください。採用は `PUT …/adoption` で記録し直してください
- 採用は判定と関係なく選べます(記録には判定も一緒に残ります)。変更の無い基準の ID は「採用なし」として記録します。基準を採用する意味があるのは、基準に変更があるときだけです
- 終了していないテストへの `PUT …/adoption` は 409、パーソナライズへの採用は 422(どちらも `adoption_not_allowed`)、パターンに無い ID は 422 `unknown_variant` です
- 採用したパターンをサイトに出し続けるには、レシピ 7 の `mode: "variant"` で下書きを作り、人が開始します
- エクスペリエンスの一覧(`GET /sites/:sid/experiments`)の各項目に、採用の要約(`adoption`)が付きます

**GA4 / BigQuery で集計するクエリ**:

```bash
curl -sS "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/analytics-recipe" -H "Authorization: Bearer $AB_API_KEY"
```

返るのは**クエリ**であって数値ではありません。上の結果とは、参加者の数え方(このツールは対象の要素が表示された人、GA4 の `ab_exposure` は変更を適用できた人)と ID(このツールは訪問者 ID、GA4 は GA4 の ID)が違うので、数字は一致しません(`notes` にも入ります)。

- `ga4.exposureByVariant` / `ga4.conversionsByGoal`: `{ "method": "POST", "url": "…/v1beta/properties/<id>:runReport", "body": { … } }`。**`url` に `body` をそのまま POST**してください(property は URL に入っています。認証ヘッダーだけ足します)
- `bigquery.visitorCvrSql`(訪問者単位 = `user_pseudo_id`。既定)/ `bigquery.sessionCvrSql`(セッション単位)
- **複数のパターンに露出した訪問者 / セッションは除外せず、期間内の初回露出のパターンに帰属させます**(intention-to-treat)。混在の規模は `bigquery.mixedExposureCountSql`(複数のパターンに露出した訪問者数 / セッション数)で確認してください
- **同じ `event_timestamp` の露出**は GA4 export の batch 内順序列(`batch_page_id` / `batch_ordering_id` / `batch_event_index`)で並べて初回を決めます。**順序列も等しい場合は不定**です
- BigQuery SQL の `_TABLE_SUFFIX` は、エクスペリエンスの実施期間の UTC 日付の**前後 1 日を含む**範囲です。GA4 export の日次テーブルの日付はプロパティのタイムゾーンで付くため(UTC と最大 1 日ずれる)、走査範囲を広げたうえで**採否は `event_timestamp`(UTC マイクロ秒)の条件**で決めています。広げた分の期間外イベントは数えません
- `notes` に上の帰属の規則が入ります。結果を報告するときはこの注記も併せて伝えてください
- `{{GA4_PROPERTY_ID}}` / `{{BQ_DATASET}}` は、サイトに外部の ID が未設定のときのプレースホルダです。`PATCH /sites/:sid` か、管理画面のサイト設定の「外部 ID」で設定します(どちらも管理者以上)
- `runReport` が **400 `Field customEvent:… is not a valid dimension`** を返すときは、GA4 プロパティに `ab_experiment_id` / `ab_variant_id` / `ab_goal_id`(名札を変えていればその名前)が**イベントスコープのカスタムディメンション**として登録されていません。これはサイトの設置側(人間)の GA4 設定作業です。`docs/site-install.md` の「4. GA4 と GTM をつなぐ」を運用者に伝えてください。登録前のイベントは遡ってディメンションにならないので、行が 0 でも契約の失敗ではありません

**パターン別の CVR は GA4 だけでは出せません**。conversion イベントにはエクスペリエンス / パターンが付かない設計のため、パターン × 目標の CVR は BigQuery(GA4 export)で出します。
GA4 単体で見る手段(v1alpha `runFunnelReport` のセグメントや GTM のユーザープロパティ)は alpha 依存 / 追加設定前提のため、レシピには含めていません。
GA4 側の 2 本は「配分どおりに露出しているか(SRM の確認)」と「目標ごとの発生数」を見るために使ってください。

人間の運用者向けの手順(GA4 探索レポートと BigQuery)は `docs/analytics.md` にあります。

### レシピ 4: 配信条件の what-if(なぜこの URL で出ないのか)

```bash
curl -sS -X POST "$AB_CONTROL_URL/sites/$SID/evaluate" -H "Authorization: Bearer $AB_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"url":"https://www.example.com/lp/?utm_source=x","userAgent":"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1","viewportWidth":390,"visitorId":"test-visitor-1"}'
```

```json
{ "source": "published", "version": 7,
  "experiments": [ { "experimentId": "exp_hero_q1", "status": "running", "published": true, "eligible": false, "reason": "url_mismatch",
                     "weights": [{"variantId":"a","weight":50},{"variantId":"b","weight":50}] } ] }
```

- `reason` は `not_running` → `not_published` → `url_mismatch` → `needs_history` → `input_missing` → `targeting_false` → `traffic_excluded` の順に判定した結果です。`url_mismatch` は対象 URL に一致しなかったときで、除く行に一致したときも同じです。対象 URL のパラメータの条件は `url` のパラメータで判定します(パラメータを別に渡す入力はありません)
- `status` は**状態(Desired Status)**(管理画面で設定した状態)、`published` は**公開 config に載っているか**です。`status: "running"` でも `published: false` なら `reason` は `not_published`(まだ公開していない、または公開後に消えた)。`paused` / `draft` / `archived` は `not_running` です
- 配信条件が使う入力は次のとおりです。**与えないと、その入力を使う条件を含むエクスペリエンスは `input_missing`(本番でも判定できず対象外になるのと同じ扱い)になります**。`device` と `userAgent` の両方を省くと端末は不明として扱い、端末の条件を含むエクスペリエンスは `input_missing` になります(端末に依らないエクスペリエンスは今までどおり評価します。`device` の既定値 `desktop` はありません)
  - `userAgent`: 端末・ブラウザ・OS をここから判定します(`device` / `browser` / `os` を直接指定するとそちらが優先)
  - `viewportWidth`: 画面の幅(px)
  - `now`: 判定時刻(epoch ミリ秒。省略するとサーバーの現在時刻。曜日・時間帯はサイトのタイムゾーンで判定します)
  - `firstVisitAt`: 初回の訪問時刻(epoch ミリ秒)。v0.11 以降の版で発行した ID は、発行時刻を 1 時間単位に切り捨てて持つので、実際の初回の訪問より最大 1 時間早い値になります(それより前の版で発行した ID は、切り捨てていない発行時刻をそのまま持ちます)。`null` は発行時刻が不明な古い訪問者を表し、「N 以上経過」の条件に当てはまります。省略とは区別されます(省略は `input_missing`)
  - `history` の各項目の `lastAt`(epoch 秒): 「最後の閲覧 / 達成が N 日以内」といった期間つきの履歴条件に使います。省略した項目では期間つきの条件は `input_missing` です
- `visitorId` は**省略できます**。省略すると ID に依存しない段まで(`weights` と `reason`)を返し、`traffic_excluded` / `variantId` には進みません
- 履歴条件(`visited` / `converted`)は Visitor Profile(Durable Object)を**見ません**。`history` で与えてください:
  `{"history":{"pages":[{"page":{"part":"path","op":"startsWith","value":"/pricing/"},"count":2,"lastAt":1759600000}],"goals":{"g_lead":{"count":1}}}}`。与えないと `needs_history` を返します
  - `pages` は URL パターンの ID ではなく、**ページの一致**(配信条件の `page` と同じ書き方)で書きます(URL パターンの ID は公開が値から決める内部の値です)。旧形(URL パターンの ID をキーにした object)は 422 です
- `"draft": true` で未公開の下書き(draft / paused)を running とみなして評価します(`source: "draft"`)。既定の `false` は **D1 に記録された active な公開 config**(`source: "published"`)を評価します。KV の伝播や、設置タグのファイルのブラウザキャッシュ(60 秒)とは差が出ることがあるので、`version`(評価した公開の版。未公開は `null`)で公開履歴と突き合わせてください
- **保存済み割当(`persistAssignment`)は参照しません**。DO に割当を持つ訪問者は本番でこれと違うパターンを受け取り得ます

### レシピ 5: オーディエンスを作って配信条件で使う(編集者)

オーディエンスは、名前を付けた訪問者の条件です。サイトごとに作り、複数のエクスペリエンスの配信条件から選べます。

```bash
# 1. オーディエンスを作る(料金ページを 30 日以内に 2 回以上見ていて、資料請求が未達成の人)
curl -sS -X POST "$AB_CONTROL_URL/sites/$SID/audiences" -H "Authorization: Bearer $AB_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"id":"aud_pricing","name":"料金ページ閲覧・資料請求前","definition":{"and":[{"hist":"visited","page":{"part":"path","op":"startsWith","value":"/pricing/"},"min":2,"withinDays":30},{"not":{"hist":"converted","goal":"g_lead"}}]}}'

# 2. エクスペリエンスの配信条件で使う(端末の条件と組み合わせる例)
curl -sS -X PATCH "$AB_CONTROL_URL/sites/$SID/experiments/$EID" -H "Authorization: Bearer $AB_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"targeting":{"and":[{"audience":"aud_pricing"},{"ctx":"device","op":"in","value":["mobile"]}]}}'

# 3. 開始(管理者。遷移と公開は一緒に確定する)
curl -sS -X POST "$AB_CONTROL_URL/sites/$SID/experiments/$EID/status" -H "Authorization: Bearer $AB_API_KEY" \
  -H 'content-type: application/json' -d '{"status":"running"}'
```

- オーディエンスの応答の `usedBy` に、そのオーディエンスを配信条件で使っているエクスペリエンスが並びます
- オーディエンスの編集は**次の公開で**、参照するすべてのエクスペリエンスに反映されます(保存しただけでは配信は変わりません)
- 公開の前に `GET /sites/$SID/publish-preview` で確かめられます。`audienceChanges`(オーディエンスの変更で配信対象が変わるエクスペリエンス)・`droppedPageConditions`(次の公開で数えるのをやめるページの条件)・`compileError`(いまの下書きが公開で止まる理由)を見てください
- 閲覧したページの条件・目標の条件・オーディエンスの書き方と、保存時の制限は「踏みやすい制約」にあります

### レシピ 6: 使用状況を監視して知らせる(閲覧者の鍵で可)

本製品は通知を送りません。監視はエージェントが `GET /usage` を定期的に(例: 1 時間ごと)読んで行います。鍵は閲覧者の権限・ワークスペースの範囲で足ります(導入の設定が「システム管理者のみ」なら、システム管理者が発行した鍵を使う。範囲と権限は問わない)。

1. `GET /usage` を読む。`worst.status` が `warning` / `critical` / `exhausted` なら知らせる(リソース名・割合・`projectedExhaustAt`・`resetAt` を添える)
2. `status` の 2 系統を混ぜない: `ok` / `warning` / `critical` / `exhausted` は**止まる危険**、`within_reference` / `over_reference` は Paid の **月額 $5 に含まれる量との比較**(止まらない。超えた分が課金の対象)。`worst` は止まる危険のあるリソースだけから選ばれる
3. **応答が返らないこと自体を危険信号にする**: Workers の日次上限が尽きると control も止まり、`GET /usage` は Cloudflare のエラーページ(1027)になる。そのときは運用ガイドの「Cloudflare を直接見る」手順(別のトークンが要る)で確かめる
4. `503 usage_not_configured` は導入時にトークンを入れていない(監視できない)。`503 usage_upstream_failed` は Cloudflare 側の失敗で、時間をおいて読み直す。`403` は「見られる人」の設定の外

数値は Cloudflare 側の集計で数分遅れ、control は 60 秒の間同じ値を返す。日次の値は UTC 0 時(`resetAt`)に戻る。

### レシピ 7: 複製する(編集者)

```bash
# 同じ内容の下書き(種別・パターン・変更・設定をそのまま。id / name は省略可)
curl -sS -X POST "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/duplicate" -H "Authorization: Bearer $AB_API_KEY" \
  -H 'content-type: application/json' -d '{"mode":"same"}'
# パターン b だけを表示するパーソナライズの下書き(配信率 100%・割当の固定 off で作られる)
curl -sS -X POST "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/duplicate" -H "Authorization: Bearer $AB_API_KEY" \
  -H 'content-type: application/json' -d '{"mode":"variant","variantId":"b"}'
```

応答は `201` で新しいエクスペリエンス(いつも下書き)。開始は人の管理者に任せる。パーソナライズの元は `mode: "same"` だけ(`variant` は 422 `duplicate_mode_not_allowed`)。

- `mode: "variant"` が写す変更は、テストで**実際に配信していた中身**です(配信を確かめた定義。終了したテストは終了の直前のもの)。保存したが公開していない編集は入りません。配信を確かめた定義が無いとき(開始していない下書きなど)は、保存済みの変更を写します
- `mode: "same"` は保存済みの中身をそのまま写し、評価計画も初期値として写します(下書きの間は変えられます)
- どちらも、結果・採用の記録・履歴は写しません

### レシピ 8: 操作の記録と変更履歴を読む

control は、人とアクセス権の操作と、サイト・エクスペリエンス・目標・オーディエンス・公開の変更を、1 回の操作ごとに 1 行の要約で記録します(365 日残る。記録の範囲と読み方は運用ガイドの「[操作の記録と変更履歴](operations.md#操作の記録と変更履歴)」)。読む API は 3 本で、どれも GET です。

| API | 読めるもの | 使える鍵 |
|---|---|---|
| `GET /sites/{sid}/experiments/{eid}/history` | 1 つのエクスペリエンスの記録(変更履歴)と、作った人・最後に変えた人(`createdBy`・`updatedBy`) | 閲覧者以上(そのエクスペリエンスを読める鍵ならどれでも) |
| `GET /workspaces/{wid}/audit-events` | そのワークスペースのすべての記録 | そのワークスペースで管理者以上。鍵の権限も管理者以上(または本人と同じ) |
| `GET /audit-events` | 導入全体の記録(各行に今のワークスペースの名前 `workspaceName`) | システム管理者の、本人と同じ権限のすべてのワークスペースの鍵だけ |

```bash
# エクスペリエンスの変更履歴(新しい順に 100 件)
curl -sS "$AB_CONTROL_URL/sites/$SID/experiments/exp_hero_q1/history" -H "Authorization: Bearer $AB_API_KEY" \
  | jq '.events[] | {at, action, via, who: .actor.name, detail}'

# ワークスペースの直近 7 日の記録を、続きの cursor をたどって全部読む(since・until は epoch ミリ秒)
SINCE=$(( ($(date +%s) - 7 * 86400) * 1000 )); CURSOR=""
while :; do
  PAGE=$(curl -sS -G "$AB_CONTROL_URL/workspaces/$WID/audit-events" -H "Authorization: Bearer $AB_API_KEY" \
    --data-urlencode "since=$SINCE" ${CURSOR:+--data-urlencode "cursor=$CURSOR"})
  echo "$PAGE" | jq -c '.events[]'
  CURSOR=$(echo "$PAGE" | jq -r '.nextCursor // empty'); [ -z "$CURSOR" ] && break
done
```

- **並び**: 新しい順(`at` の降順)。1 回に `limit`(1〜100、既定 100)件まで。続きがあれば `nextCursor` が入るので、そのまま `cursor` に渡します(最後のページは `null`)。壊れた `cursor` と範囲外の `limit` は 422 `validation_failed`
- **絞り込み**(ワークスペースと導入全体の 2 本): `since`・`until`(epoch ミリ秒。既定は 30 日前から今。365 日より前は 365 日前にそろえる)、`category`(`access` = 人とアクセス権・導入の設定 / `content` = サイト・エクスペリエンスなど)、`elevated=true`(ログイン方法がパスワードか非常用トークンの記録だけ)。導入全体は `workspaceId` で 1 つのワークスペースに、`workspaceId=none` でどのワークスペースにも属さない操作に絞れます
- **行の形**: `action`(操作。値の一覧と意味は `/openapi.json` の説明)・`via`(ログイン方法。`google` / `password` / `unknown` / `api_key` / `break_glass` / `setup` / `system`)・`actor`(操作した人。非常用トークンと定期処理は `null`)・`apiKey`(鍵からの操作のとき、その鍵の ID と記録した時点の名前)・`target`(対象)・`detail`(前後の値・件数・値が変わった項目の名前などの要約)。名前とメールアドレスは記録した時点の控えです(操作した人が消えていれば `actor.email` は `null` で、控えの名前だけが入る)。あなたの鍵の操作は `via: "api_key"` と鍵の名前で記録されるので、鍵の名前は用途が分かるものにしてもらってください
- **メールアドレス**: 呼び出しの権限が管理者以上のときだけ入ります。編集者・閲覧者の権限では、`email` が `null` で名前だけが入り(名前が空ならメールアドレスの @ より前)、人と招待の対象の `target.label` も @ より前だけ(名前の有無を問わない)、`apiKey.name` もメールアドレスの形なら @ より前だけ、`detail` の中のメールアドレスは `null` です
- **招待の ID は API キーには出しません**: 招待(`target.type` が `invitation`)の `target.id` は `null` です(招待の一覧と同じ理由)
- **`detail` の読み方**: `api_key.create`・`member.reset_link`・`break_glass.reset_link`・`static.rebuild` の `outcome` の無い行は、操作を始める前に書いた受け付けの行です。`api_key.create` は、発行に成功すると `outcome: "succeeded"` の行(`target.id` が鍵の ID)が、失敗すると `outcome: "failed"` の行が続きます。再設定リンクの発行は、失敗したときだけ `outcome: "failed"` の行が続きます(`static.rebuild` には続く行がありません)。`reason: "reverted"` は失敗して戻した行(公開・サイト設定の保存)、`reason: "create_failed"` はサイトの作成の取り消しの行です。更新の記録(`site.update`・`experiment.update`・`experiment.evaluation_plan`・`goal.update`・`audience.update`・`usage.settings_change`)は、保存の時点の値と比べて値が変わった項目だけを持ちます(`fields` が変わった項目の名前、前後を持つ項目は `{from, to}`。同じ値を送り直した項目は入らない)。変わった項目が無い保存は `fields: []`(`usage.settings_change` は `{}`)です。`experiment.variants`・`experiment.changes` は前後(`from`・`to`)をそのまま持つので、前後が同じこともあります。変更の中身(HTML・CSS・JS・配信条件)の前後の違いは残りません。公開した中身の本体は `GET /sites/{sid}/publishes/{version}`(管理者以上)で読みます。本体が残っている版を新しい順に数えて決まった数だけ残し(既定 100 版)、それより古い本体を消した版では 404 `not_found` と `hint`・`bodyPrunedAt`(消した時刻、epoch ミリ秒)を返します。版・状態・日時・公開した人は公開履歴の一覧(`GET /sites/{sid}/publishes`)に残ります。一覧の `bodyPrunedAt` が `null` なら、本体が残っているか、もともと無い版です
- 変更履歴は、今のエクスペリエンスの記録だけを返します(同じ ID で作り直したものの前の記録は含まない)。消したエクスペリエンスの記録は、ワークスペースの記録で読みます
- 記録を変える・消す API はありません

---

## 3. 踏みやすい制約

- **ID は作成後に変更できません**(エクスペリエンス / パターン / 目標 / オーディエンス)。`experimentId` は割当ハッシュの入力なので、変えると全訪問者の割当が変わります。作り直す場合は新しい ID で作ります。エクスペリエンスとオーディエンスの ID に `new` は使えません(管理画面の新規作成の画面と重なるため。422)。エクスペリエンス・パターン・目標の ID に `constructor` は使えません(JavaScript で特別な意味を持つ名前で、設置タグが設定を読むときに取り違えるため。422)
- **公開の反映**: 公開の結果の `staticDeploy` が `deployed` なら、訪問者のブラウザには 60 秒以内に届きます。`pending` なら配信ファイルの更新を再試行中です(`GET /sites/:sid` の `staticStale` が `true`。続くときは `POST /sites/:sid/static/redeploy` で作り直せます。管理者以上)。公開直後の検証は 1 分ほど待つか、キャッシュを迂回する URL で確認してください。`GET /sites/:sid` の `staticMismatch` が `true` なら、配信ファイルの記録が食い違っています(データベースを過去の時点に戻した後などに起きます)。`staticMismatch` が `false` でも食い違っていないとは限りません。15 分ごとの定期処理がサイトに印を付けるのは、公開中のサイトで、デプロイ専用の Worker の記録が通常の更新の世代で先に進んでいるときだけで、それ以外の形の食い違い(データベースでは未公開のサイト・データベースに無いサイトなど)では、`staticMismatch` もサイトの警告も出ないことがあります。全体は、管理画面の配信ファイルの画面か、`GET /static/status` の `mismatchSites` で確かめてください。ただし、同じ世代で中身が食い違うかの比較は、ID の順に先頭の 25 サイトまで(公開中の設定の合計が大きいときはそれより少ない)なので、その形の食い違いが多いと `mismatchSites` に出ないサイトが残りえます。疑わしいときは、システム管理者に全サイトの配信ファイルの作り直しを頼んでください。`POST /sites/:sid/static/redeploy` で今の公開内容に作り直せます(管理者以上)
- **種別は作成後に変えられない**。パターンの数はテストが 2 つ以上、パーソナライズが 1 つ(違反は 422 `variant_count_invalid`)。変えたいときは複製する
- **重なったときの優先**: 同じ要素の部分を複数のエクスペリエンスが変えると、パーソナライズ(作成の古い順)→ テスト(開始・再開の新しい順)の順に重ね、後ろのものが優先される(テストどうしは先に配信に入ったもの。再開したテストは、その間に開始したテストより優先が低い)。保証するのは同じ要素の同じ部分までで、祖先と子孫にまたがる重なりは保証しない。公開の応答の `warnings`(`path` = `experiments.<優先の低い方>`)と `GET …/publish-preview` の `overlaps` に、対象 URL の条件とセレクタの文字列がどちらも完全に一致する組だけが出る(対象 URL は、行・`and`・パラメータの順の違いを無視して比べる)。`?transition=<id>:running` を付けると、その下書きを開始したとき・一時停止中のテストを再開したときの組が分かる。`starting=<id>` は古い名前として引き続き使える
- **開始後のテストで変えられないもの**: パターンの追加・削除・重み、基準、判定に使う目標の選択(パターンの集合の `PUT …/variants` は下書きだけ。409 `experiment_active`)、配信率(`trafficPercentage`)を下げる・割当の固定(`persistAssignment`)を変える(409 `test_setting_locked`。絞るときは一時停止か終了)。配信率を上げる・変更・対象 URL・配信条件・目標の定義の変更はできますが、公開して配信を確かめた時点で「テスト中の変更」として結果に記録されます。大きく変えるなら複製して新しいテストにします。パーソナライズはどの状態でも編集できます
- **終了したテストは読み取り専用**: エクスペリエンスの更新・パターン・変更・評価計画の保存は 409 `experiment_archived_readonly` です(変えるときは複製する)。メモ(`description` だけの `PATCH` と `PATCH …/variants/:vid`)・採用の記録・削除はできます
- **一度開始したテストを削除すると**、結果の記録・採用・計画の変更の履歴もすぐに消え、参加者ごとの記録は削除の直後から順に消えます。ID はこのサイトでは使い直せません
- **パターンの weight は合計 100**(テストは 2 つ以上のパターン、パーソナライズは 1 つで weight 100)。`trafficPercentage` は 1〜100(0% 配信は一時停止で表現します)
- **正規表現は URL のパスとホストだけ**に使えます(`part` が `path` / `host`)。URL 全体(`part` が `url` または省略)の正規表現は 422 です。まず URL の `startsWith`(で始まる)か `equals`(と等しい)で書けるかを確かめてください。正規表現が要るときはパスの正規表現(`part: "path"`)に置き換え、ホストも絞るなら、同じ行の `and` にホストの条件を足してください。パラメータで絞るなら、対象 URL の行のパラメータの条件(`params`)を使います
  - 使える書き方: ふつうの ASCII 文字、記号のエスケープ(`\.` `\/` `\-` `\?` `\*` `\+` `\(` `\)` `\[` `\]` `\{` `\}` `\|` `\^` `\$` `\\`)、`.`、`[...]` と `[^...]`、`\d` `\w` `\s`、`^` `$`、`( )` と `(?: )` と `|`、繰り返し `?` `*` `+` `{n}` `{n,m}`(m は 100 まで。0 回だけの `{0}` `{0,0}` は 422 `regex_ambiguous`)。日本語のパスは `%E3%81%82` のようにエンコードした形で書きます
  - 使えないもの: 後方参照、先読み・後読み、名前付きグループ、フラグ、上限のない `{n,}`、最短一致(`*?` など)
  - 上限: 式は 200 字まで、1 つの正規表現は 200 命令(変換後の大きさ。`{n,m}` は展開して数える)まで、1 つのエクスペリエンスの対象 URL の全部の行で 500 命令まで(超えると保存が 422)、サイト全体で 500 命令まで(超えると公開が `ok: false`)。照合するパスが 256 字を超えるページでは、パスの正規表現を判定しません(対象 URL の含める行なら一致しない、除く行ならそのページは対象外になります)
  - 意味: **部分一致**です(全体に一致させるには `^` と `$` を付ける)。**大文字と小文字は区別します**。ホストは小文字にして照合するので、式のホストも小文字で書いてください
- **配信条件(`targeting`)で使える条件**は次のとおりです。`and` / `or` / `not` で組み合わせます。ページの URL・ホスト・パス・パラメータの条件はありません。対象 URL(`urlMatch`)で書きます(レシピ 1 の後の「ページの条件を対象 URL に移す」)

| 条件 | 書き方の例 | 備考 |
|---|---|---|
| ブラウザ | `{"ctx":"browser","op":"in","value":["chrome","safari"]}` | `chrome` / `safari` / `edge` / `firefox` / `samsung` / `other` |
| OS | `{"ctx":"os","op":"in","value":["ios","android"]}` | `ios` / `android` / `windows` / `macos` / `chromeos` / `linux` / `other` |
| 画面の幅 | `{"ctx":"viewport","minWidth":768,"maxWidth":1200}` | px。`minWidth` 以上 `maxWidth` 未満。片方だけでもよい。ページを開いた時点の幅で判定し、viewport の meta が無い・タグが meta より前にあるページでは判定できず配信されません |
| 曜日と時間帯 | `{"ctx":"time","days":["sat","sun"],"from":"09:00","to":"18:00"}` | サイトのタイムゾーンで判定。`from` / `to` は 1 時間刻み(`to` は `24:00` も可)で、両方か、どちらも付けない(終日)。`to` が `from` より前なら日をまたぐ(曜日は開始時刻の曜日で数える) |
| 初回の訪問からの経過 | `{"ctx":"sinceFirstVisit","op":"gte","days":7}` | `op` は `gte`(以上)/ `lt`(未満)。`hours` か `days` のどちらか 1 つ |
| 端末・リファラー | `{"ctx":"device","op":"in","value":["mobile"]}` / `{"ctx":"referrer","op":"contains","value":"google"}` | `device` は `in`(`mobile` / `tablet` / `desktop`)。`referrer` は `equals` / `contains` / `isEmpty` |
| 閲覧したページ | `{"hist":"visited","page":{"part":"path","op":"startsWith","value":"/pricing/"},"min":2,"withinDays":30}` | `min` と `withinDays` は省略できる。`page` の `part` は `url` / `path` / `host` |
| 目標の達成 | `{"hist":"converted","goal":"g_lead","withinDays":30}` | `withinDays` は省略できる |
| オーディエンス | `{"audience":"aud_pricing"}` | サイトのオーディエンスを参照する(エクスペリエンスの `targeting` だけ。オーディエンスの中では使えない) |

- **閲覧・目標の条件の書き方**: 閲覧は `{ "hist": "visited", "page": { "part", "op", "value" }, "min"?, "withinDays"? }`(`min` は 2 以上のときだけ意味があります。否定した閲覧の条件には `min` を付けられません)、目標は `{ "hist": "converted", "goal", "withinDays"? }` です。`withinDays` は 1〜3650 かつサイトの `retentionDays` 以下です
- **URL パターンの ID を参照する古い書式**(`"pattern": "p_xxx"` / `page_view_count`)は、保存が 422 `legacy_targeting`、公開は `ok: false` です。`page` を直接書く形に書き換えてください
- **エクスペリエンスの `targeting` の形の制限**: 条件 1 つ / 否定の形を持つ条件の `not` / `and`・`or` の下に条件か否定の形を持つ条件の `not` が並ぶ形だけです(入れ子とグループの `not` は 422 `invalid_experiment_targeting`)。否定の形を持つ条件は次のとおりです: 端末・ブラウザ・OS、リファラーの含む・空、閲覧(回数なし)、目標、オーディエンス。入れ子が要るときはオーディエンスで作ります
- **オーディエンスの `definition`** は、入れ子を一番外側の中に 4 段まで使えます。`{ "audience": … }`(オーディエンスの中のオーディエンス)と、ページの URL・ホスト・パス・パラメータの条件は使えません(422 `invalid_audience_definition`。ページの条件はエクスペリエンスの対象 URL に書く)。配信条件で参照したオーディエンスは公開のときに参照のたびに展開され、サイト全体で「オーディエンスの条件の数 × 参照の数」の合計が 20,000 を超えると公開が `ok: false`(`audience_expansion_too_large`)になります
- **保存時の正規化**: 子が 1 つのグループの畳み込み、`not(not(x))`、`min: 1` と `part: "url"` の省略をします。応答の値が送った値と違うことがあります
- **削除と参照**: 参照されているオーディエンス(409 `audience_in_use`)と、オーディエンスから参照されている目標(409 `goal_in_use`)は削除できません。存在しないオーディエンス・目標の参照は、保存が 422、公開は `ok: false` です(`unknown_audience` / `unknown_goal`)
- **保存期間(`retentionDays`)を短くする PATCH** は、期間がそれを超える条件(保存済みの定義と公開中の設定)があると 422 `within_days_exceeds_retention` です(`conflicts` に一覧を返します)。先に条件の期間を直して公開してください

- **selector はページ内で一意**に。当たらない selector は `evaluate` では検出できません。レシピ 2 の `matched` で確認してください
- **変更はパターンあたり 100 件まで**、1 つの変更の payload は 64KB まで、compiled config 全体で 512KB まで
- **要求の本文の大きさには上限があります**: 既定は 1MiB、変更の全置換(`PUT …/variants/:vid/changes`)は約 13MB、画像のアップロードは 1 枚の上限(`AB_ASSET_MAX_MB`)+ 1MiB です。超えると 413 `payload_too_large`(画像は 413 `asset_too_large`)を返します
- **ATTRIBUTE には allowlist があります**(`on*` / `style` / `srcdoc` などは拒否。`href` / `src` は http(s) と相対 URL のみ)。拒否は `attribute_not_allowed` / `attribute_url_not_allowed`
- **コードの変更(HTML / CSS / CUSTOM_JS)と CSP**: 対象サイトが CSP を出している場合の条件と、開始直後の必須確認手順は `docs/site-install.md` の「10. コードの変更と CSP」と `docs/operations.md` の「5. 開始直後のチェック」を参照してください。CSP でブロックされた CUSTOM_JS は片側だけ Exposure が出ない(SRM)状態になります。**公開前にレシピ 2 の `getPreviewReport()` で `error` を確認する**のが最も手早い予防です
- **編集者の権限の鍵で公開・開始を呼ぶと 403**(`{"error":"forbidden","required":"admin"}`)。人間に公開を依頼してください
- **ワークスペース・メンバー・招待・システム管理者の書き込みは鍵ではできません**(1.1 の「鍵ではできないこと」。403 `session_required`)。以下の項目は、人が管理画面から操作したときの挙動の参考です
- **公開中の全サイトの配信ファイルの作り直し(`POST /static/rebuild`)も鍵ではできません**(403 `session_required`)。システム管理者が管理画面から行います。エージェントは、サイトごとの `POST /sites/:sid/static/redeploy` を公開中のサイトの数だけ呼びます
- **配信ファイルの状態(`GET /static/status`)は鍵で読めます**: 更新待ち・削除を受け付けたがまだ消えていない配信ファイル・最後のエラー・記録の食い違い・デプロイ専用の Worker の記録に無い公開中のサイト・更新の依頼が届いていないサイトが返ります。システム管理者の、本人と同じ権限のすべてのワークスペースの鍵で読めます(権限を絞った鍵・ワークスペースの鍵は 403 `forbidden`)。作り直しの後の確かめに使います
- **ワークスペースの作成(`POST /workspaces`)はシステム管理者だけ**です(システム管理者 = この導入、つまり Cloudflare アカウント上の 1 デプロイ全体の管理者。初回セットアップの最初のオーナーで、すべてのワークスペースのオーナーを兼ねます)。自分の鍵がシステム管理者として扱われるかは `GET /me` の `instanceAdmin` で確かめます(権限を絞った鍵とワークスペースの鍵では常に `false`)。システム管理者の一覧 `GET /instance-admins` と候補の一覧 `GET /instance-admins/candidates` は、本人と同じ権限のすべてのワークスペースの鍵で読めます(権限を絞った鍵・ワークスペースの鍵は 403 `forbidden`、`required: "instance_admin"`)。追加できるのはどこかのワークスペースのメンバーだけです
- **システム管理者には、ワークスペースの側から手を出せません**: `PATCH` / `DELETE /workspaces/:wid/members/:memberId` は 409 `instance_admin_member`、システム管理者宛てのリセットリンクの発行とシステム管理者の鍵の失効は、システム管理者でない人には 403 です。`GET /workspaces/:wid/members` の各行の `instanceAdmin`、`GET /workspaces/:wid/api-keys` の各行の `owner.instanceAdmin` で見分けます。メンバー宛てのリセットリンクは、発行先のワークスペースで管理者以上の人が、発行先だけに所属する人か自分自身に発行できる。対象が他のワークスペースにも所属するときは、そのすべてでオーナーの人かシステム管理者だけが発行できる(それ以外は 403)。
- **既にそのワークスペースのメンバーへの招待は 409 `already_member`** です。招待リンクの発行(`POST /workspaces/:wid/invitations`。システム管理者はすべてのワークスペースのメンバーなので、そのメールアドレスも対象)と、招待の受諾のどちらでも返ります(招待を使わずにそのままログインすれば入れます)
- **ワークスペースの削除(`DELETE /workspaces/:wid`)もシステム管理者だけ**です。配下のサイトに実行中のエクスペリエンスがあれば 409 `workspace_has_running_experiments`(`siteId` / `experimentId` を返す。先に終了する)。**最後に残った 1 つのワークスペースは削除できず** 409 `last_workspace` を返します(すべて消すと、誰もワークスペースを作れずログインもできない状態になるため)。作り直したいときは、先に新しいワークスペースを作ってから古い方を削除してください
- **サイトの作成(`POST /workspaces/:wid/sites`)で、削除したサイトの ID を指定すると 409 `site_id_taken` になることがあります**。削除したサイトの ID は、そのサイトがあったワークスペースでだけ作り直せます(誤って削除したサイトを戻す使い方はできます)。別のワークスペースから作ろうとすると、今あるサイトの ID を指定したときと同じ 409 `site_id_taken`(`message` は「このサイト ID は既に使われています」、`hint` は「別の ID を指定してください」)で、`reason` は付きません。元のワークスペースを見られる人(そのワークスペースのメンバー。多くの場合はシステム管理者)にだけ、`reason: "retired_elsewhere"` と詳しい `message` を返します。この場合は、別の ID にするか、元のワークスペースで作ってください。元のワークスペースが消えたサイトの ID(ワークスペースごと削除したサイトの ID)を作れるのは、システム管理者のセッションと、上限(`roleCap`)の無いシステム管理者の鍵だけです。上限付きの鍵とワークスペースの鍵、システム管理者でない人は、今あるサイトと同じ 409 になります。削除したサイトの ID の記録は消えません
- **サイトのタグを置くドメインは `domains`(文字列の配列)で書きます**: `POST /workspaces/:wid/sites` と `PATCH /sites/:sid` は `domains` だけを受けます(1〜50 行。`www.example.com` の形、開発用は `http://localhost:8080` の形。`https://` 付き・大文字は保存のときにそろえます)。先頭の行が代表のドメインです。`PATCH` で送ると一覧ごと置き換わり、送らなければ今の一覧のままです。`domain`・`allowedOrigins`・`hosts` を送ると 422 `legacy_domain_fields`、行の誤りは 422 `invalid_domains`(`issues` に行ごとの理由)。`GET /sites/:sid` の `domains` は行ごとの判定(`verdict`)付きの一覧で、`domain`・`allowedOrigins`・`edgeDomains`(Cloudflare 経由と確かめたドメイン)・`outsideDomains`・`uncheckedDomains` は、一覧から決まる読むだけの値です。Mode B のサイトでは、保存のたびに control が一覧のドメインごとに Cloudflare 経由かを確かめ、作成と `PATCH` の応答の `domainChecks` に、判定が変わった行(`changes`)・この保存で確かめなかった行(`deferred`。次の保存で確かめる)・答えが得られなかった行(`unknown`。前の判定のまま)を返します。Route を足した後は、もう一度保存すると確かめ直します
- **招待の一覧(`GET /workspaces/:wid/invitations`)に出るのは、まだ受けられていない招待だけ**です。受諾済み・取り消し済みの行は返りません。API キーで読むと、各行の `id`・`url` は `null` です(招待の ID はそのまま受諾に使えるため、管理画面からログインして読んだときだけ返します)。取り消しは `DELETE /workspaces/:wid/invitations/:id`(管理者。成功すると 204、すでに受諾済み・取り消し済み・別ワークスペースの ID は 404)
- **同じメールアドレスへの再発行**(`POST /workspaces/:wid/invitations`): 有効な招待が既にあり**ロールが同じ**なら、新しい招待は作らずその招待の期限を 7 日後まで延ばし、`extended: true` と**同じ `id` / `url`** を返します。**ロールが違う**ときは 409 `already_invited`(現在のロールを `role` と `message` で返す)で、招待には何も起きません。ロールを変えるときは先に取り消してから発行し直してください。有効な招待が無ければ新規発行で `extended: false` を返し、同じ宛先の期限切れの招待は取り消し済みとして片づけます
- **名前(エクスペリエンス / パターン / 目標の `name`)は管理画面の中だけで使い、訪問者には届きません**(100 字以内)。compiled config・設置タグのファイル・`draft-bootstrap` に入りません。dataLayer の `ab_experiment_name` / `ab_variant_name` / `ab_goal_name` は、外部計測(`analytics.overrides` の `experimentName` / `variantName` / `goalName`)で指定した値、指定が無ければそれぞれの ID です
- **外部計測の値**(名前の指定と `extra` の値)は 1〜100 字で、改行・タブなどの制御文字(U+0000〜U+001F・U+007F〜U+009F)と U+2028 / U+2029 は使えません。違反は 422 `invalid_analytics_value`(`path` が値の位置、`code` が `empty` / `too_long` / `invalid_char`)。保存済みと同じ値は検査しないので、古い値が残っていても、ほかの欄の保存は止まりません。外部計測の値は dataLayer に入り、サイトの訪問者もブラウザで見られます
- **Windows の Git Bash から日本語を含む JSON を送ると文字化けする**ことがあります(`curl -d '{"name":"…"}'` の引数が UTF-8 にならない)。UTF-8 のファイルに書いて `curl --data-binary @body.json -H 'content-type: application/json' …` で送ってください
- **本番のページを headless ブラウザで開くときは、計測系の通信を遮断する**(下書きの検証以外の、設置状況の確認なども同じ)。遮断しないと、確認のたびに GA4 などへ実データが送られます。Playwright なら次のように止められます:

```js
// GA4 / GTM / Google 広告などへの送信を止める(必要に応じてサイトが使う計測先を足す)
await context.route(/google-analytics\.com|googletagmanager\.com\/(g|gtag)\/|analytics\.google\.com|doubleclick\.net/, (r) => r.abort());
```
