import type { BrowserContext, Page, Request } from "@playwright/test";
import { test, expect } from "./fixtures";
import { EXAMPLE_HTTPS_PORT } from "./results-key";

/**
 * ビジュアルエディタ段 1: 配信ファイルに焼いた editorTrust(fixture の CLI の `--admin-origin`)で、試しの opener からつながる。
 * edge:seed が site_demo の配信ファイルを `--admin-origin http://127.0.0.1:4174` で焼く。opener は 4174 番の口の /__e2e/opener.html、
 * ページは http://localhost:4173(hostname が違う組)。設置タグをページと違う origin(4443 の HTTPS)から読む形も 1 件:
 * エディタの別ファイルは、ページや edge の origin ではなく、プレビューの別ファイルの配信元から読まれる
 */
const OPENER = "http://127.0.0.1:4174/__e2e/opener.html";
const PAGE_ORIGIN = "http://localhost:4173";
const TAG_ORIGIN_REMOTE = `https://127.0.0.1:${EXAMPLE_HTTPS_PORT}`;
const NONCE = "E2Eeditor0123456789abc";

/** 帯の Shadow DOM を open で作らせる(帯は closed で作るので、そのままでは locator が中を見られない。中身と動きは変えない。テストの側だけ) */
async function openShadowForBar(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init: ShadowRootInit) {
      return attach.call(this, this.localName === "wtt-editor" ? { ...init, mode: "open" } : init);
    };
  });
}

/** 要求を出したページ。新しい窓の最初の読み込み(フレームができる前の navigation の要求)は frame() が投げるので null */
function requestPage(r: Request): Page | null {
  try {
    return r.frame().page();
  } catch {
    return null;
  }
}

/** opener を開いて対象のページの窓を開き、窓と、その窓の要求の URL を返す */
async function openFromOpener(context: BrowserContext, page: Page, target: string): Promise<{ w: Page; urls: string[] }> {
  const urls: string[] = [];
  context.on("request", (r) => {
    if (requestPage(r) !== page) urls.push(r.url());
  });
  await page.goto(`${OPENER}?target=${encodeURIComponent(target)}`);
  const opened = context.waitForEvent("page");
  await page.getByRole("button", { name: "開く" }).click();
  const w = await opened;
  return { w, urls };
}

const openerLog = (page: Page) => page.evaluate(() => (window as unknown as { __opener: Array<Record<string, unknown>> }).__opener);

for (const c of [
  { name: "editor_connects_from_baked_opener_origin", path: "/preview.html", tagOrigin: PAGE_ORIGIN },
  { name: "preview_file_loads_editor_only_from_own_verified_script_src", path: "/editor-remote.html", tagOrigin: TAG_ORIGIN_REMOTE },
]) {
  test(c.name, async ({ context, page }) => {
    await openShadowForBar(context);
    const target = `${PAGE_ORIGIN}${c.path}#__ab_preview=~edit.${NONCE}`;
    const { w, urls } = await openFromOpener(context, page, target);
    // その opener からつながる(ready が届き、init で帯が「送り先」を出す)
    await expect.poll(async () => (await openerLog(page)).map((e) => e.got)).toEqual(expect.arrayContaining(["hello", "ready"]));
    await expect(w.locator("wtt-editor").getByText("送り先: http://127.0.0.1:4174")).toBeVisible();
    // エディタの別ファイルは、プレビューの別ファイルの配信元(= 設置タグの配信元)から読まれる。ページ・edge の origin ではない
    const preview = urls.filter((u) => /\/s\/preview\/[0-9a-f]{12}\.js$/.test(u));
    const editor = urls.filter((u) => /\/s\/editor\/[0-9a-f]{12}\.js$/.test(u));
    expect(preview).toHaveLength(1);
    expect(editor).toHaveLength(1);
    expect(new URL(editor[0]!).origin).toBe(new URL(preview[0]!).origin);
    expect(new URL(editor[0]!).origin).toBe(c.tagOrigin);
    if (c.tagOrigin !== PAGE_ORIGIN) expect(new URL(editor[0]!).origin).not.toBe(PAGE_ORIGIN);
    // 隔離モード: decision(/v1/)の要求は 0(edge には行かない)
    expect(urls.filter((u) => /\/v1\//.test(new URL(u).pathname))).toEqual([]);
  });
}
