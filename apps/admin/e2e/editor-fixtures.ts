import { expect, type Browser, type BrowserContext, type Locator, type Page, type Request } from "@playwright/test";
import { ADMIN_URL, STATIC_URL, controlHeaders, openWorkspace, waitForHydration } from "./fixtures";

/**
 * ビジュアルエディタ段 1(要素を選ぶ)の E2E が共有する準備と記録(picker.spec.ts・request-count.spec.ts)。
 *
 * 試しのページは偽の Cloudflare API(e2e/fake-cf-api.mjs)の `/__e2e/page/<siteId>` で、`http://127.0.0.1:8791` に置く。
 * 管理画面は `http://localhost:3000`(fixtures.ts の ADMIN_URL。control の AB_ADMIN_URL も同じ値なので、deployer が焼く editorTrust はこの origin)。
 * 管理画面とページの hostname が違う(localhost と 127.0.0.1)ので、どちらの側の「同じ hostname は断る」にも当たらない。
 * 罠のページは `http://localhost:8791/__e2e/trap`(管理画面とは port が違う別の origin。ページとは hostname が違う)。
 *
 * 記録はテストの側だけで行う(製品のコードには口を作らない): `context.addInitScript` で、
 * - `wtt-editor` の Shadow DOM を open で作らせる(帯は closed で作るので、そのままでは Playwright の locator が中を見られない。中身と動きは変えない)
 * - MessagePort の postMessage・onmessage・close と、window に届いた手紙(`wtt: "editor"`)を `context.exposeBinding` の記録へ送る
 *   (binding は窓の読み直し・別のページへの移動の後も同じ記録に残る)
 * - 管理画面の `init` を止める(`__wttHoldInit`)・ページの `ping` を落とす(`__wttDropPing`)切り替えを置く(待ち時間・つながりの切れ目を作るため)
 * - `window.open` が返した最後の窓を `__wttLastOpened` に控える(同期の印を、管理画面からページの窓へ window の経路で送るため)
 */

/** ページのサイト(ドメインに開発用の行 http://127.0.0.1:8791 を持つ)。要素を選ぶ窓はここのページを開く */
export const SITE_PICK = { id: "site_e2e_pick", name: "E2E Picker Site" };
/** 別のサイト(管理画面が init を送らない確かめ: SITE_PICK の実験から、このサイトの設置タグのページを開く) */
export const SITE_PICK_OTHER = { id: "site_e2e_pick2", name: "E2E Picker Other Site" };
export const PAGE_ORIGIN = STATIC_URL; // http://127.0.0.1:8791
export const TRAP_ORIGIN = "http://localhost:8791";
export const ADMIN_ORIGIN = new URL(ADMIN_URL).origin;
export const pageUrlOf = (siteId: string, kind: "page" | "page-coop" | "page-csp" = "page", sub?: string) => `${PAGE_ORIGIN}/__e2e/${kind}/${siteId}${sub ? `/${sub}` : ""}`;

/** 記録の 1 行。at = 記録した文書の origin + path、dir = 向き(port-out: 送った / port-in: port で受けた / win-in: window で受けた / port-close: 端を閉じた) */
export type EditorLogEntry = { at: string; origin: string; dir: "port-out" | "port-in" | "win-in" | "port-close"; type?: string; nonce?: string; from?: string; ports?: number; held?: boolean; dropped?: boolean };

/** テストの側だけの記録の仕掛け(ブラウザの文書ごとに、ページのどのスクリプトよりも先に走る) */
const INIT_SCRIPT = `(() => {
  if (window.__wttE2eInstrumented) return;
  window.__wttE2eInstrumented = true;
  const rec = (e) => {
    try {
      const f = window.__wttE2eLog;
      if (typeof f === "function") f(Object.assign({ at: location.origin + location.pathname, origin: location.origin }, e));
    } catch (_) {}
  };
  const typeOf = (d) => (d && typeof d === "object" && d.wtt === "editor" ? d : null);
  // window.open が返した最後の窓を控える(返す値は変えない)
  const open = window.open;
  window.open = function (...args) {
    const w = open.apply(this, args);
    window.__wttLastOpened = w;
    return w;
  };
  // 帯の Shadow DOM を open にする(locator が中を見られるように)
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    return attach.call(this, this.localName === "wtt-editor" ? Object.assign({}, init, { mode: "open" }) : init);
  };
  // port で送った手紙。__wttHoldInit(数)があれば、その数だけ init を止めて __wttHeld に置く
  const post = MessagePort.prototype.postMessage;
  const held = [];
  window.__wttHeld = held;
  MessagePort.prototype.postMessage = function (data, ...rest) {
    const d = typeOf(data);
    if (d && d.type === "init" && window.__wttHoldInit > 0) {
      window.__wttHoldInit--;
      held.push([this, data, rest]);
      rec({ dir: "port-out", type: d.type, nonce: d.nonce, held: true });
      return;
    }
    if (d && d.type === "ping" && window.__wttDropPing) {
      rec({ dir: "port-out", type: d.type, nonce: d.nonce, dropped: true });
      return;
    }
    if (d) rec({ dir: "port-out", type: d.type, nonce: d.nonce });
    return post.call(this, data, ...rest);
  };
  // 止めた init を、止めたときの端へ送る(端がもう閉じていれば何も届かない)
  window.__wttReleaseHeld = () => {
    const n = held.length;
    for (const [port, data, rest] of held.splice(0)) {
      rec({ dir: "port-out", type: data.type, nonce: data.nonce, held: false });
      post.call(port, data, ...rest);
    }
    return n;
  };
  const close = MessagePort.prototype.close;
  MessagePort.prototype.close = function () {
    rec({ dir: "port-close" });
    return close.call(this);
  };
  // port で受けた手紙(onmessage に入れた関数を包む)
  const desc = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage");
  Object.defineProperty(MessagePort.prototype, "onmessage", {
    configurable: true,
    enumerable: desc.enumerable,
    get: desc.get,
    set(fn) {
      desc.set.call(this, typeof fn === "function" ? function (e) {
        const d = typeOf(e.data);
        if (d) rec({ dir: "port-in", type: d.type, nonce: d.nonce });
        return fn.call(this, e);
      } : fn);
    },
  });
  // window に届いた手紙(capture で、ページの受け口より先に)
  window.addEventListener("message", (e) => {
    const d = typeOf(e.data);
    if (d) rec({ dir: "win-in", type: d.type, nonce: d.nonce, from: e.origin, ports: e.ports.length });
  }, true);
})();`;

/** 記録の仕掛けを context に入れ、記録の配列を返す(呼ぶのは context の最初のページを開く前) */
export async function instrumentEditor(context: BrowserContext): Promise<EditorLogEntry[]> {
  const log: EditorLogEntry[] = [];
  await context.exposeBinding("__wttE2eLog", (_source, entry: EditorLogEntry) => void log.push(entry));
  await context.addInitScript({ content: INIT_SCRIPT });
  return log;
}

/** 記録から絞る(at は origin + path の前方一致) */
export const entries = (log: EditorLogEntry[], q: Partial<Pick<EditorLogEntry, "dir" | "type" | "nonce" | "origin" | "from">> & { atPrefix?: string }) =>
  log.filter(
    (e) =>
      (q.dir === undefined || e.dir === q.dir) &&
      (q.type === undefined || e.type === q.type) &&
      (q.nonce === undefined || e.nonce === q.nonce) &&
      (q.origin === undefined || e.origin === q.origin) &&
      (q.from === undefined || e.from === q.from) &&
      (q.atPrefix === undefined || e.at.startsWith(q.atPrefix)),
  );

/**
 * 要求を出したページ。新しい窓の最初の読み込み(窓のフレームができる前の navigation の要求)は frame() が投げるので null を返す
 * (押す前から context で受ける記録で、管理画面の要求と窓の要求を分けるため。管理画面のページは常にフレームがある)
 */
export function requestPage(r: Request): Page | null {
  try {
    return r.frame().page();
  } catch {
    return null;
  }
}

/** 同期の印の type(段 1 の手紙に無い type。製品のコードは使わずに捨てる) */
export const SYNC_TYPE = "e2e-sync";

/**
 * 管理画面が最後に開いた窓へ、window の経路で同期の印を送り、その窓の今の文書(atPrefix)が受けたと記録されるまで待つ。
 * 印より前に同じ経路で送られた手紙は、印より先に届いて記録される(同じ送り手から同じ窓への postMessage は順に届く)
 */
export async function syncAdminToWindow(admin: Page, log: EditorLogEntry[], atPrefix: string, mark: string): Promise<void> {
  const sent = await admin.evaluate(
    ([type, nonce]) => {
      const w = (window as unknown as { __wttLastOpened?: Window | null }).__wttLastOpened;
      if (!w || w.closed) return false;
      w.postMessage({ wtt: "editor", v: 1, type, nonce }, "*");
      return true;
    },
    [SYNC_TYPE, mark] as const,
  );
  expect(sent, "管理画面が開いた窓へ同期の印を送る").toBe(true);
  await expect.poll(() => entries(log, { dir: "win-in", type: SYNC_TYPE, nonce: mark, atPrefix }).length, { message: `同期の印 ${mark} が ${atPrefix} に届く` }).toBe(1);
}

/** ページの窓の URL の `~edit.<n>` の n */
export function nonceOf(url: string): string {
  const m = /#__ab_preview=~edit\.([A-Za-z0-9_-]{22})$/.exec(url);
  if (!m) throw new Error(`the editor window URL has no ~edit.<n>: ${url}`);
  return m[1]!;
}

/** 帯(試しのページの `<wtt-editor>`。記録の仕掛けで Shadow DOM が open になっている) */
export const bar = (page: Page): Locator => page.locator("wtt-editor");
export const barInput = (page: Page): Locator => bar(page).getByRole("textbox", { name: "セレクタ" });
export const barButton = (page: Page, name: string): Locator => bar(page).getByRole("button", { name, exact: true });
export const NOT_CONNECTED = "管理画面とはつながっていません";
export const sentTo = (origin = ADMIN_ORIGIN) => `送り先: ${origin}`;

/** 実験の編集画面(パターンのタブ)のパターン b の変更のカード(n 番目の TEXT) */
export function changeCard(page: Page, n = 0): Locator {
  return page.getByTestId("variant-b").getByTestId("change-TEXT").nth(n);
}
export const pickButton = (card: Locator): Locator => card.getByRole("button", { name: "要素を選ぶ", exact: true });
export const selectorInput = (card: Locator): Locator => card.locator('input[maxlength="500"]');

/** パターンのタブを開き、パターン b を選ぶ */
export async function openVariants(page: Page, siteUrl: string, experimentId: string): Promise<void> {
  await page.goto(`${siteUrl}/experiments/${experimentId}?tab=variants`);
  await waitForHydration(page);
  await page.getByTestId("variant-pick-b").click();
  await expect(page.getByTestId("variant-b")).toBeVisible();
}

type Ctl = (method: "POST" | "PATCH" | "PUT", path: string, data: unknown) => Promise<number>;
const ctlOf =
  (page: Page): Ctl =>
  async (method, path, data) =>
    (await page.request.fetch(`${ADMIN_URL}/api/control${path}`, { method, headers: controlHeaders(), data })).status();

/** 実験を下書きで作り、パターン b に TEXT の変更を n 件置く(url = 対象 URL の「URL と完全一致」。管理画面はこの URL で窓を開く) */
export async function createPickExperiment(page: Page, siteId: string, exp: { id: string; name: string }, url: string, changes = 1): Promise<void> {
  const ctl = ctlOf(page);
  expect(await ctl("POST", `/sites/${siteId}/experiments`, { ...exp, urlMatch: { include: [{ page: { op: "equals", value: url } }] } }), `${exp.id} の作成`).toBe(201);
  const list = Array.from({ length: changes }, (_, i) => ({ id: `c${i + 1}`, type: "TEXT", selector: `.e2e-placeholder-${i + 1}`, payload: { text: `E2E ${i + 1}` } }));
  expect(await ctl("PUT", `/sites/${siteId}/experiments/${exp.id}/variants/b/changes`, list), `${exp.id} の変更`).toBe(200);
}

/**
 * ページのサイトを作って公開する(BFF から)。ドメインは代表の行(他の spec と登録ドメインを分ける)と開発用の行 http://127.0.0.1:8791。
 * 公開は「公開用」の実験 1 つを開始して行い(結果を記録しない設定)、偽の API が /s/<siteId>.js(editorTrust 入り)を配るまで待つ。
 * 返すのはサイトの画面の URL(/w/<wid>/sites/<sid>)
 */
export async function createPublishedPickSite(page: Page, site: { id: string; name: string }, host: string): Promise<string> {
  await openWorkspace(page);
  const wid = new URL(page.url()).pathname.split("/")[2]!;
  const ctl = ctlOf(page);
  expect(await ctl("POST", `/workspaces/${wid}/sites`, { name: site.name, domains: [host, PAGE_ORIGIN], id: site.id }), `${site.id} の作成`).toBe(201);
  expect(await ctl("PATCH", `/sites/${site.id}`, { resultsEnabled: false }), `${site.id} の結果を記録しない設定`).toBe(200);
  const pub = { id: `exp_${site.id.replace(/^site_/, "")}_pub`, name: `${site.name} publish` };
  expect(await ctl("POST", `/sites/${site.id}/experiments`, { ...pub, urlMatch: { include: [{ page: { op: "contains", value: "/never-matches-e2e" } }] } }), `${pub.id} の作成`).toBe(201);
  expect(await ctl("PUT", `/sites/${site.id}/experiments/${pub.id}/variants/b/changes`, [{ id: "c1", type: "TEXT", selector: ".e2e-never", payload: { text: "pub" } }]), `${pub.id} の変更`).toBe(200);
  // 開始(static-delivery.spec.ts と同じく BFF から。公開が成功し、配信ファイルの依頼が出る)
  const started = await page.request.post(`${ADMIN_URL}/api/control/sites/${site.id}/experiments/${pub.id}/status`, { headers: controlHeaders(), data: { status: "running" } });
  expect(started.status(), `${pub.id} の開始`).toBe(200);
  expect(await started.json()).toMatchObject({ publish: { ok: true } });
  await waitForStaticFile(page, site.id);
  return `/w/${wid}/sites/${site.id}`;
}

/** 偽の API が /s/<siteId>.js を配り、その中に editorTrust が焼かれるまで待つ(配置は flush の 1 秒後) */
export async function waitForStaticFile(page: Page, siteId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const r = await page.request.get(`${PAGE_ORIGIN}/s/${siteId}.js`);
        return r.ok() ? /"editorTrust":"[0-9a-f]{32}"/.test(await r.text()) : false;
      },
      { message: `${siteId} の配信ファイル(editorTrust 入り)が偽の API に届く`, timeout: 30_000, intervals: [500, 1_000] },
    )
    .toBe(true);
}

/** 押してページの窓を待つ(同じ名前の窓が無いときは新しい窓。COOP のページは opener が切れるので context の page で待つ) */
export async function pressAndWaitWindow(page: Page, card: Locator): Promise<Page> {
  const popup = page.context().waitForEvent("page");
  await pickButton(card).click();
  const w = await popup;
  await w.waitForLoadState("domcontentloaded");
  return w;
}

/** 記録の仕掛けを入れた、同じログインの新しい context(時計を入れる test が、ほかの test に時計を持ち越さないため。sign-in の予算を使わない) */
export async function newEditorContext(browser: Browser, from: BrowserContext, opts: { clock?: boolean } = {}): Promise<{ context: BrowserContext; page: Page; log: EditorLogEntry[] }> {
  const context = await browser.newContext({ baseURL: ADMIN_URL, storageState: await from.storageState() });
  const log = await instrumentEditor(context);
  if (opts.clock) await context.clock.install();
  const page = await context.newPage();
  return { context, page, log };
}
