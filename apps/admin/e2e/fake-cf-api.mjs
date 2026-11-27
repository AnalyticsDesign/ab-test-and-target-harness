// admin の E2E 用の偽の Cloudflare API(決定 52)。wtt-deployer の CF_API_BASE をここに向ける。
// 受けるのは アップロードの準備 / アップロード / スクリプトの登録 の 3 つだけ。登録された manifest で /s/* を配る(配信専用の Worker の代わり)
// E2E 専用の切り替え(本物の API には無い経路): POST /__e2e/fail { on: boolean } で、on のあいだアップロードの準備を
// 503 + Authentication error にする(トークンの問題で配置が止まった状態。static-delivery.spec.ts が使い、終わりに必ず on: false に戻す)。
// ビジュアルエディタ段 1(要素を選ぶ)の E2E(picker.spec.ts)の試しのページもここで配る(本物の API には無い経路。配った /s/<siteId>.js を同じ origin から読む):
// - GET /__e2e/page/<siteId>[/<名前>]: 設置タグ 1 本の試しのページ(<名前> は同じ origin の別のページへ移す確かめに使う)
// - GET /__e2e/page-coop/<siteId>: Cross-Origin-Opener-Policy: same-origin の付いた同じページ(窓のつながりが切れる)
// - GET /__e2e/page-csp/<siteId>: nonce + 'strict-dynamic' の CSP の付いた同じページ(タグは nonce 付き)
// - GET /__e2e/trap?target=<URL>: 罠のページ(http://localhost:8791 で開く。管理画面でもページでもない origin)。target を開き、届いた手紙と送った手紙を自分で記録する
import http from "node:http";

const PORT = Number(process.env.FAKE_CF_PORT ?? 8791);
// 本文の上限(sample-site の server.mjs と同じ考え方。超えたら 413 で切り、無制限にバッファしない)。
// いちばん大きいのはアップロード(base64 の multipart)で、1 ファイル = runtime(約 28 KB)+ E2E の小さな config。
// E2E の Site は 6 つほどで、一度登録したハッシュは送り直さないので、まとめて送っても 0.5 MiB に届かない
const MAX_BODY = 1024 * 1024;
const blobs = new Map(); // hash -> base64
const sessions = new Map(); // jwt -> manifest
let live = { manifest: {}, headers: {} };
let seq = 0;
let failing = false;

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
class BodyTooLarge extends Error {}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new BodyTooLarge();
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
/** _headers の書式を { name: value } にする(/s/* の 1 規則だけを想定) */
function parseHeaders(text) {
  const out = {};
  for (const line of String(text ?? "").split("\n")) {
    const m = /^\s+([^:]+):\s*(.*)$/.exec(line);
    if (m) out[m[1].toLowerCase()] = m[2];
  }
  return out;
}

http
  .createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (e) {
      // どの例外もここで受ける(投げ直すと async の中の拒否を誰も受けず、プロセスごと落ちる)。
      // 本文の送信途中の切断(ECONNRESET / aborted)・応答の送信後の例外では、もう答えられないので接続を閉じるだけにする
      if (res.headersSent || !res.socket || res.socket.destroyed) {
        res.destroy();
        return;
      }
      if (e instanceof BodyTooLarge) {
        res.writeHead(413, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ success: false, errors: [{ code: 413, message: "payload too large" }] }));
        req.destroy();
        return;
      }
      // 残りは壊れた入力(JSON の誤り・multipart の部分の欠け など)として 400 で返す
      send(res, 400, { success: false, errors: [{ code: 400, message: `bad request: ${e instanceof Error ? e.message : String(e)}` }] });
    }
  })
  // loopback だけで待ち受ける(同じネットワークの第三者に /__e2e/fail を押されたり、偽のファイルを登録されたりしない)
  .listen(PORT, "127.0.0.1", () => console.log(`fake cloudflare api on http://127.0.0.1:${PORT}`));

async function handle(req, res) {
  // 壊れた要求の URL(例 `//[`)で投げると async の中の拒否を誰も受けずプロセスごと落ちるので、400 で返す
  let url;
  try {
    url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  } catch {
    return send(res, 400, { success: false, errors: [{ code: 400, message: "bad request url" }] });
  }
  const p = url.pathname;
  if (req.method === "POST" && p === "/__e2e/fail") {
    const body = await readBody(req); // 上限超えの 413 は外の catch に任せる(下の JSON の誤りと分ける)
    let on;
    try {
      on = JSON.parse(body.toString("utf8")).on;
    } catch {
      on = undefined;
    }
    if (typeof on !== "boolean") return send(res, 400, { success: false, errors: [{ code: 400, message: "body must be { on: boolean }" }] });
    failing = on;
    return send(res, 200, { success: true, result: { failing } });
  }
  if (req.method === "POST" && p.endsWith("/assets-upload-session")) {
    if (failing) {
      await readBody(req); // 本文は読み捨てる(接続を正しく閉じるため)
      return send(res, 503, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });
    }
    const { manifest } = JSON.parse((await readBody(req)).toString("utf8"));
    const jwt = `s${++seq}`;
    sessions.set(jwt, manifest);
    const missing = [...new Set(Object.values(manifest).map((e) => e.hash))].filter((h) => !blobs.has(h));
    return send(res, 200, { success: true, result: { jwt, buckets: missing.length ? [missing] : [] } });
  }
  if (req.method === "POST" && p.endsWith("/workers/assets/upload")) {
    const jwt = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const form = await new Request(`http://x${req.url}`, { method: "POST", headers: req.headers, body: await readBody(req) }).formData();
    for (const [hash, file] of form.entries()) blobs.set(hash, await file.text());
    return send(res, 201, { success: true, result: { jwt: `done:${jwt}` } });
  }
  if (req.method === "PUT" && /\/workers\/scripts\/[^/]+$/.test(p)) {
    const form = await new Request(`http://x${req.url}`, { method: "PUT", headers: req.headers, body: await readBody(req) }).formData();
    const meta = JSON.parse(await form.get("metadata").text());
    const manifest = sessions.get(String(meta.assets.jwt).replace(/^done:/, ""));
    if (!manifest) return send(res, 400, { success: false, errors: [{ code: 1, message: "unknown jwt" }] });
    live = { manifest, headers: parseHeaders(meta.assets.config?._headers) };
    return send(res, 200, { success: true, result: { id: "wtt-static" } });
  }
  if (req.method === "GET" && p.startsWith("/s/")) {
    const entry = live.manifest[p];
    if (!entry) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      return res.end("not found");
    }
    res.writeHead(200, live.headers);
    return res.end(Buffer.from(blobs.get(entry.hash), "base64"));
  }
  if (req.method === "GET" && p.startsWith("/__e2e/")) {
    const html = e2ePage(p, url.searchParams);
    if (html) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...html.headers });
      return res.end(html.body);
    }
  }
  if (req.method === "GET" && p === "/") return res.end("fake-cf-api");
  send(res, 404, { success: false, errors: [{ code: 404, message: "not found" }] });
}

// ---- ビジュアルエディタ段 1 の E2E の試しのページ(picker.spec.ts) ----

/** CSP のページの nonce(テスト専用の固定値) */
const CSP_NONCE = "wttE2Enonce";

/** 試しのページの本文。見出し(選ぶ対象)・2 つ目の見出し(選び直す対象)・同じ origin の別のページへのリンク */
function testPage(siteId, title, nonce) {
  const n = nonce ? ` nonce="${nonce}"` : "";
  // favicon の要求を出さない(窓の中の要求を数える E2E が、ページ・設置タグ・プレビュー・エディタのファイルだけを見るため)
  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <link rel="icon" href="data:," />
  <title>${title}</title>
  <script${n} src="/s/${siteId}.js"></script>
</head>
<body>
  <h1 class="e2e-hero">E2E の見出し</h1>
  <h2 class="e2e-sub">E2E の小見出し</h2>
  <p><a id="e2e-next" href="/__e2e/page/${siteId}/next">次のページ</a></p>
</body>
</html>`;
}

/** 罠のページ: target を開き(押した操作で)、hello に hello-ack を "*" で返す。届いた手紙と送った手紙を window.__trap に残す */
const TRAP = `<!doctype html>
<html lang="ja">
<head><meta charset="utf-8" /><link rel="icon" href="data:," /><title>E2E trap</title></head>
<body>
  <button id="open" type="button">開く</button>
  <script>
    (() => {
      const log = [];
      window.__trap = log;
      const target = new URLSearchParams(location.search).get("target");
      let w = null;
      let nonce = null;
      document.getElementById("open").addEventListener("click", () => {
        w = window.open(target, "wtt-e2e-trap-target");
      });
      window.addEventListener("message", (e) => {
        const d = e.data;
        if (!d || typeof d !== "object" || d.wtt !== "editor") return;
        log.push({ got: d.type, origin: e.origin, fromTarget: e.source === w, ports: e.ports.length });
        if (d.type === "hello" && e.source === w) {
          nonce = d.nonce;
          w.postMessage({ wtt: "editor", v: 1, type: "hello-ack", nonce }, "*");
          log.push({ sent: "hello-ack" });
        }
      });
      // 罠が window に直接 init を送る(ページは port の手紙しか使わないので、帯は変わらないはず)
      window.__trapSendInit = (siteId) => {
        if (!w || !nonce) return false;
        w.postMessage({ wtt: "editor", v: 1, type: "init", nonce, siteId, mode: "pick", runCode: false }, "*");
        log.push({ sent: "init" });
        return true;
      };
    })();
  </script>
</body>
</html>`;

/** /__e2e/* の試しのページ。知らない形は null(404) */
function e2ePage(p, params) {
  if (p === "/__e2e/trap") return params.get("target") ? { body: TRAP, headers: {} } : null;
  const m = /^\/__e2e\/(page|page-coop|page-csp)\/([a-z0-9_]{1,64})(?:\/([a-z0-9-]{1,32}))?$/.exec(p);
  if (!m) return null;
  const [, kind, siteId, sub] = m;
  if (kind === "page") return { body: testPage(siteId, sub ? `E2E page ${sub}` : "E2E page", null), headers: {} };
  if (sub) return null;
  if (kind === "page-coop") return { body: testPage(siteId, "E2E page (COOP)", null), headers: { "cross-origin-opener-policy": "same-origin" } };
  return {
    body: testPage(siteId, "E2E page (CSP)", CSP_NONCE),
    headers: { "content-security-policy": `script-src 'nonce-${CSP_NONCE}' 'strict-dynamic'; style-src 'nonce-${CSP_NONCE}'` },
  };
}
