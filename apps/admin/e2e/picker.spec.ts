import { test, expect, type BrowserContext, type Page, type Request } from "@playwright/test";
import { login } from "./fixtures";
import {
  ADMIN_ORIGIN,
  NOT_CONNECTED,
  PAGE_ORIGIN,
  SITE_PICK,
  SITE_PICK_OTHER,
  SYNC_TYPE,
  TRAP_ORIGIN,
  bar,
  barButton,
  barInput,
  changeCard,
  createPickExperiment,
  createPublishedPickSite,
  entries,
  instrumentEditor,
  newEditorContext,
  nonceOf,
  openVariants,
  pageUrlOf,
  pickButton,
  pressAndWaitWindow,
  requestPage,
  selectorInput,
  sentTo,
  syncAdminToWindow,
  type EditorLogEntry,
} from "./editor-fixtures";

/**
 * ビジュアルエディタ段 1(要素を選ぶ)を実際のブラウザで確かめる。happy-dom には MessagePort と postMessage の transfer が無いので、
 * 端の受け渡し・寿命・本物の窓の opener は単体のテストでは確かめられない(editor-link.test.ts・editor-channel.test.ts は手紙の形だけ)。
 *
 * 試しのページは偽の Cloudflare API の `/__e2e/page/<siteId>`(http://127.0.0.1:8791)。設置タグは本物の公開(control → deployer → 偽の API)で配った
 * /s/<siteId>.js で、editorTrust は control の AB_ADMIN_URL(= 管理画面の http://localhost:3000)で焼かれる。準備・記録は editor-fixtures.ts。
 *
 * 待ち時間(ready 15 秒・closing の後の 15 秒・port が通じる 12 秒)は Playwright の時計で進める(製品のコードに待ち時間を変える口は作らない)。
 * 時計は context 全体に入る(ページの窓の ping の時計も同じ)ので、時計を使う test は同じログインの別の context で開く(newEditorContext)。
 * ログインは最初の 1 回だけ(fixtures.ts の login() の予算)
 */
const EXP_MAIN = { id: "exp_e2e_pick_main", name: "E2E picker main" };
const EXP_COOP = { id: "exp_e2e_pick_coop", name: "E2E picker coop" };
const EXP_CSP = { id: "exp_e2e_pick_csp", name: "E2E picker csp" };
const EXP_ANCHOR = { id: "exp_e2e_pick_anchor", name: "E2E picker anchor" };
/** SITE_PICK の実験だが、SITE_PICK_OTHER の設置タグのページを開く(管理画面は ready の siteId が違うので init を送らない) */
const EXP_OTHER = { id: "exp_e2e_pick_other", name: "E2E picker other site" };

/** 段 1 の手紙(spec の段 1 の一覧)。window はつなぎ方の 3 通だけ、ほかは port */
const STAGE1_WINDOW = ["hello", "hello-ack", "ready"];
const STAGE1_PORT = ["picked", "ping", "closing", "init", "pong"];
const RECEIVED_TEXT = /^ページで 1 件に当たりました/;

test.describe.serial("selector picker (visual editor stage 1)", () => {
  let context: BrowserContext;
  let page: Page;
  let log: EditorLogEntry[];
  let siteUrl = "";

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    context = await browser.newContext({ baseURL: new URL("/", ADMIN_ORIGIN).href });
    log = await instrumentEditor(context);
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: PAGE_ORIGIN });
    page = await context.newPage();
    await login(page);
    siteUrl = await createPublishedPickSite(page, SITE_PICK, "pick.e2e-picker.example");
    await createPublishedPickSite(page, SITE_PICK_OTHER, "other.e2e-picker.example");
    await createPickExperiment(page, SITE_PICK.id, EXP_MAIN, pageUrlOf(SITE_PICK.id), 2);
    await createPickExperiment(page, SITE_PICK.id, EXP_COOP, pageUrlOf(SITE_PICK.id, "page-coop"));
    await createPickExperiment(page, SITE_PICK.id, EXP_CSP, pageUrlOf(SITE_PICK.id, "page-csp"));
    await createPickExperiment(page, SITE_PICK.id, EXP_ANCHOR, `${pageUrlOf(SITE_PICK.id)}#top`);
    await createPickExperiment(page, SITE_PICK.id, EXP_OTHER, pageUrlOf(SITE_PICK_OTHER.id));
  });
  test.afterAll(async () => {
    await context.close();
  });

  /** 開いている試しのページの窓を閉じ、管理画面が閉じたと知る(1 秒の見張り)まで待つ */
  const closeWindows = async (ctx: BrowserContext, admin: Page) => {
    for (const p of ctx.pages()) if (p !== admin && !p.isClosed()) await p.close();
    await expect(admin.getByText("ページの窓が開いていません。もう一度「要素を選ぶ」を押すと開きます")).toBeVisible().catch(() => undefined);
  };
  test.afterEach(async () => {
    await closeWindows(context, page);
  });

  test("picker_fills_selector_from_the_real_page", async () => {
    await openVariants(page, siteUrl, EXP_MAIN.id);
    const card = changeCard(page);
    const w = await pressAndWaitWindow(page, card);
    const nonce = nonceOf(w.url());
    expect(new URL(w.url()).origin + new URL(w.url()).pathname).toBe(pageUrlOf(SITE_PICK.id));
    // 本物の管理画面からはつながる(この流れが、下の罠の 2 件の前提: 同じ試しのページ・同じ配信ファイル)
    await expect(bar(w).getByText(sentTo())).toBeVisible({ timeout: 15_000 });
    await expect(bar(w).getByText(NOT_CONNECTED)).toBeHidden();
    await expect(card.getByRole("status")).toHaveText("ページの窓で要素をクリックして選び、帯の「管理画面に送る」を押してください");
    // 見出しをクリック → 帯の欄に候補 → 「管理画面に送る」→ カードのセレクタの欄に入る
    await w.locator("h1.e2e-hero").click();
    const picked = await barInput(w).inputValue();
    expect(picked).not.toBe("");
    await expect(bar(w).getByText("このページで 1 件に当たります")).toBeVisible();
    await barButton(w, "管理画面に送る").click();
    await expect(selectorInput(card)).toHaveValue(picked);
    await expect(card.getByText(RECEIVED_TEXT)).toBeVisible();
    // つなぎは 1 通の init だけ(この合言葉の ready・init)
    expect(entries(log, { dir: "win-in", type: "ready", nonce, origin: ADMIN_ORIGIN })).toHaveLength(1);
    expect(entries(log, { dir: "port-in", type: "init", nonce, origin: PAGE_ORIGIN })).toHaveLength(1);

    // 「コピー」でクリップボードに入る(読み戻して同じ値)
    await w.bringToFront();
    await barButton(w, "コピー").click();
    await expect(bar(w).getByText("コピーしました")).toBeVisible();
    expect(await w.evaluate(() => navigator.clipboard.readText())).toBe(picked);
  });

  test("editor_never_sends_network_requests_besides_static_files", async () => {
    await openVariants(page, siteUrl, EXP_MAIN.id);
    // 窓の最初の要求から見るため、押す前に context で受ける(管理画面の要求は除く)
    const seen: string[] = [];
    const onRequest = (r: Request) => {
      if (requestPage(r) !== page) seen.push(r.url());
    };
    context.on("request", onRequest);
    try {
      const card = changeCard(page);
      const w = await pressAndWaitWindow(page, card);
      await expect(bar(w).getByText(sentTo())).toBeVisible({ timeout: 15_000 });
      await w.locator("h1.e2e-hero").click();
      await barButton(w, "管理画面に送る").click();
      await expect(card.getByText(RECEIVED_TEXT)).toBeVisible();
    } finally {
      context.off("request", onRequest);
    }
    const kinds = seen.map((u) => {
      const x = new URL(u);
      if (x.origin !== PAGE_ORIGIN) return `other-origin ${u}`;
      if (x.pathname === `/__e2e/page/${SITE_PICK.id}`) return "page";
      if (x.pathname === `/s/${SITE_PICK.id}.js`) return "tag";
      if (/^\/s\/preview\/[0-9a-f]{12}\.js$/.test(x.pathname)) return "preview";
      if (/^\/s\/editor\/[0-9a-f]{12}\.js$/.test(x.pathname)) return "editor";
      return `other ${x.pathname}`;
    });
    // decision・/event・control への要求は 0(ページ・設置タグ・プレビュー・エディタのファイルだけ)
    expect(kinds).toEqual(["page", "tag", "preview", "editor"]);
  });

  test("editor_rejects_opener_not_matching_editor_trust", async () => {
    // 罠(http://localhost:8791。editorTrust の origin と違う)が試しのページを開く。罠は hello を受けて hello-ack を返したことを自分で記録する
    const mismatch = context.waitForEvent("console", { predicate: (m) => m.text().includes("editorTrust mismatch"), timeout: 15_000 });
    const trap = await context.newPage();
    const target = `${pageUrlOf(SITE_PICK.id)}#__ab_preview=~edit.${"t".repeat(22)}`;
    await trap.goto(`${TRAP_ORIGIN}/__e2e/trap?target=${encodeURIComponent(target)}`);
    const opened = context.waitForEvent("page");
    await trap.getByRole("button", { name: "開く" }).click();
    const w = await opened;
    await mismatch;
    const trapLog = () => trap.evaluate(() => (window as unknown as { __trap: Array<Record<string, unknown>> }).__trap);
    expect(await trapLog()).toEqual(expect.arrayContaining([{ got: "hello", origin: PAGE_ORIGIN, fromTarget: true, ports: 0 }, { sent: "hello-ack" }]));
    // ページから ready が来ない
    expect((await trapLog()).filter((e) => e.got === "ready")).toEqual([]);
    // 罠が window に送った init で帯は変わらない(port の手紙しか使わない)
    expect(await trap.evaluate((id) => (window as unknown as { __trapSendInit(s: string): boolean }).__trapSendInit(id), SITE_PICK.id)).toBe(true);
    await expect.poll(() => entries(log, { dir: "win-in", type: "init", origin: PAGE_ORIGIN, from: TRAP_ORIGIN }).length).toBe(1);
    await expect(bar(w).getByText(NOT_CONNECTED)).toBeVisible();
    await expect(bar(w).getByText(/^送り先:/)).toHaveCount(0);
    await expect(barButton(w, "管理画面に送る")).toBeHidden();
    expect((await trapLog()).filter((e) => e.got === "ready")).toEqual([]);
    await trap.close();
  });

  test("editor_rejects_true_admin_origin_with_foreign_opener", async () => {
    // 本物の管理画面に同じブラウザの別のタブでログインした状態(page)で、罠が試しのページを開く
    await openVariants(page, siteUrl, EXP_MAIN.id);
    await test.step("control: the same page connects when the real admin opens it (ready and init arrive)", async () => {
      // この test だけを流しても対照が残るよう、同じ test の中で正規の管理画面から 1 本開いてつなぐ
      const own = await pressAndWaitWindow(page, changeCard(page));
      const n = nonceOf(own.url());
      await expect(bar(own).getByText(sentTo())).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => entries(log, { dir: "win-in", type: "ready", nonce: n, origin: ADMIN_ORIGIN }).length).toBe(1);
      await expect.poll(() => entries(log, { dir: "port-in", type: "init", nonce: n, origin: PAGE_ORIGIN }).length).toBe(1);
      await closeWindows(context, page);
    });

    const before = log.length;
    const mismatch = context.waitForEvent("console", { predicate: (m) => m.text().includes("editorTrust mismatch"), timeout: 15_000 });
    const trap = await context.newPage();
    const target = `${pageUrlOf(SITE_PICK.id)}#__ab_preview=~edit.${"u".repeat(22)}`;
    await trap.goto(`${TRAP_ORIGIN}/__e2e/trap?target=${encodeURIComponent(target)}`);
    const opened = context.waitForEvent("page");
    await trap.getByRole("button", { name: "開く" }).click();
    const w = await opened;
    await mismatch;
    // 罠とのやり取りはあった: 罠が hello を受けて hello-ack を返し(罠自身の記録)、ページの側にもその hello-ack が届いた(binding の記録。
    // 記録は非同期に届くので、ここまで届いたことを先に待つ)
    const trapLog = () => trap.evaluate(() => (window as unknown as { __trap: Array<Record<string, unknown>> }).__trap);
    expect(await trapLog()).toEqual(expect.arrayContaining([{ got: "hello", origin: PAGE_ORIGIN, fromTarget: true, ports: 0 }, { sent: "hello-ack" }]));
    await expect.poll(() => entries(log.slice(before), { dir: "win-in", type: "hello-ack", origin: PAGE_ORIGIN, from: TRAP_ORIGIN }).length).toBe(1);
    // 拒否の後に、ページから罠へ window の経路で同期の印を送り、罠がそれを受けるまで待つ(同じ送り手から同じ窓への手紙は順に届くので、
    // 拒否の前にページが ready を送っていれば、印より先に罠に届いている)
    await w.evaluate((type) => window.opener?.postMessage({ wtt: "editor", v: 1, type }, "*"), SYNC_TYPE);
    await expect.poll(async () => (await trapLog()).filter((e) => e.got === SYNC_TYPE).length, { message: "罠が同期の印を受ける" }).toBe(1);
    /** 罠の記録を読み直して、ready も端(port)も受けていない */
    const trapGotNothing = async () => {
      const t = await trapLog();
      expect(t.filter((e) => e.got === "ready")).toEqual([]);
      expect(t.filter((e) => typeof e.ports === "number" && e.ports > 0)).toEqual([]);
    };
    await trapGotNothing();
    // ページはつながらない
    await expect(bar(w).getByText(NOT_CONNECTED)).toBeVisible();
    // 帯の表明の後に記録を取り直し、一定時間(2 秒)0 のままであることを見る:
    // 本物の管理画面の側に hello が届かず(管理画面の origin の記録が 0 = window の手紙も port の手紙も無い)、管理画面は何も送らない。ページの port に手紙は 0
    const leaks = () => {
      const after = log.slice(before);
      return {
        admin: entries(after, { origin: ADMIN_ORIGIN }).length,
        fromAdmin: entries(after, { dir: "win-in", origin: PAGE_ORIGIN, from: ADMIN_ORIGIN }).length,
        pagePort: entries(after, { dir: "port-in", origin: PAGE_ORIGIN }).length,
      };
    };
    for (const until = Date.now() + 2_000; Date.now() < until; await page.waitForTimeout(250)) {
      expect(leaks()).toEqual({ admin: 0, fromAdmin: 0, pagePort: 0 });
      await trapGotNothing();
    }
    expect(leaks()).toEqual({ admin: 0, fromAdmin: 0, pagePort: 0 });
    await trapGotNothing();
    await trap.close();
  });

  test("editor_draft_never_reaches_unverified_document", async ({ browser }) => {
    test.setTimeout(120_000);
    const { context: ctx, page: admin, log: l } = await newEditorContext(browser, context, { clock: true });
    try {
      await openVariants(admin, siteUrl, EXP_MAIN.id);
      const card = changeCard(admin);

      await test.step("control: connecting normally delivers exactly one init", async () => {
        const w = await pressAndWaitWindow(admin, card);
        const n = nonceOf(w.url());
        await expect(bar(w).getByText(sentTo())).toBeVisible({ timeout: 15_000 });
        expect(entries(l, { dir: "port-in", type: "init", nonce: n, origin: PAGE_ORIGIN })).toHaveLength(1);
        await closeWindows(ctx, admin);
      });

      await test.step("(a) the window moves to another page of the same origin without the fragment: the held init reaches nothing, and the admin says the link was lost after 15 s", async () => {
        await admin.evaluate(() => ((window as unknown as { __wttHoldInit: number }).__wttHoldInit = 1));
        const w = await pressAndWaitWindow(admin, card);
        const n = nonceOf(w.url());
        // ready を受けて init を止めた(管理画面は送ったつもりで、ページの帯はまだ「つながっていません」)
        await expect.poll(() => entries(l, { dir: "port-out", type: "init", nonce: n, origin: ADMIN_ORIGIN }).filter((e) => e.held).length).toBe(1);
        await expect(bar(w).getByText(NOT_CONNECTED)).toBeVisible();
        await w.goto(pageUrlOf(SITE_PICK.id, "page", "next"));
        await expect(w.locator("h1.e2e-hero")).toBeVisible();
        // 止めた init を古い port へ送る → 新しい文書には port でも window でも 0 通
        const nextA = pageUrlOf(SITE_PICK.id, "page", "next");
        expect(await admin.evaluate(() => (window as unknown as { __wttReleaseHeld(): number }).__wttReleaseHeld())).toBe(1);
        // 放したことの記録を待ち、その後に管理画面から窓へ window の経路で同期の印を送って、移った先の文書が受けたことを待つ
        // (印より前に window の経路で届いた手紙は、印より先に記録される)。この文書にはエディタが無いので port の受け口は無い
        await expect.poll(() => entries(l, { dir: "port-out", type: "init", nonce: n, origin: ADMIN_ORIGIN }).filter((e) => e.held === false).length).toBe(1);
        await syncAdminToWindow(admin, l, nextA, "sync-a");
        expect(entries(l, { dir: "win-in", type: "init", atPrefix: nextA })).toEqual([]);
        expect(entries(l, { dir: "win-in", type: "init", nonce: n, atPrefix: nextA })).toEqual([]);
        expect(entries(l, { dir: "port-in", type: "init", atPrefix: nextA })).toEqual([]);
        // フラグメントの無い文書にはエディタが載らない(帯が「つながった」にならない)
        await expect(bar(w)).toHaveCount(0);
        // closing(unload)の後、同じ合言葉の hello を 15 秒待ってから「切れました」
        await expect.poll(() => entries(l, { dir: "port-in", type: "closing", nonce: n, origin: ADMIN_ORIGIN }).length).toBe(1);
        await admin.clock.fastForward(15_500);
        await expect(card.getByRole("alert").filter({ hasText: "ページの窓とのつながりが切れました。" })).toBeVisible();
        await expect(card.getByRole("button", { name: "開き直す", exact: true })).toBeVisible();
        await closeWindows(ctx, admin);
      });

      await test.step("(b) the window moves to another page of the same origin with the same fragment: the new document reconnects on a new port and the old port's init does not reach it", async () => {
        await openVariants(admin, siteUrl, EXP_MAIN.id);
        await admin.evaluate(() => ((window as unknown as { __wttHoldInit: number }).__wttHoldInit = 1));
        const w = await pressAndWaitWindow(admin, card);
        const n = nonceOf(w.url());
        await expect.poll(() => entries(l, { dir: "port-out", type: "init", nonce: n, origin: ADMIN_ORIGIN }).filter((e) => e.held).length).toBe(1);
        const closesBefore = entries(l, { dir: "port-close", origin: ADMIN_ORIGIN }).length;
        const next = pageUrlOf(SITE_PICK.id, "page", "next");
        await w.goto(`${next}#__ab_preview=~edit.${n}`);
        // 新しい文書の ready(新しい doc)で新しい port につなぎ直す(同じ合言葉の 2 通目の ready)
        await expect(bar(w).getByText(sentTo())).toBeVisible({ timeout: 15_000 });
        expect(entries(l, { dir: "win-in", type: "ready", nonce: n, origin: ADMIN_ORIGIN })).toHaveLength(2);
        // 古い port は閉じた(管理画面が 2 通目の ready で古い端を close する。closing(unload) の時点で閉じることもある)
        expect(entries(l, { dir: "port-close", origin: ADMIN_ORIGIN }).length).toBeGreaterThan(closesBefore);
        // 古い port に送った init は新しい文書に届かない(届いたのは新しい port の 1 通だけ。window の経路でも 0 通)
        expect(await admin.evaluate(() => (window as unknown as { __wttReleaseHeld(): number }).__wttReleaseHeld())).toBe(1);
        await expect.poll(() => entries(l, { dir: "port-out", type: "init", nonce: n, origin: ADMIN_ORIGIN }).filter((e) => e.held === false).length).toBe(1);
        // 放した後の同期: window の経路は管理画面からの印、port の経路は放した後に新しい文書が受けた pong(ping は 5 秒ごと)
        const pongs = entries(l, { dir: "port-in", type: "pong", nonce: n, atPrefix: next }).length;
        await syncAdminToWindow(admin, l, next, "sync-b");
        await expect.poll(() => entries(l, { dir: "port-in", type: "pong", nonce: n, atPrefix: next }).length, { timeout: 15_000, message: "放した後の pong" }).toBeGreaterThan(pongs);
        expect(entries(l, { dir: "port-in", type: "init", atPrefix: next })).toHaveLength(1);
        expect(entries(l, { dir: "port-in", type: "init", nonce: n, atPrefix: next })).toHaveLength(1);
        expect(entries(l, { dir: "win-in", type: "init", atPrefix: next })).toEqual([]);
      });
    } finally {
      await ctx.close();
    }
  });

  test("editor_reconnects_after_hashchange", async ({ browser }) => {
    test.setTimeout(90_000);
    const { context: ctx, page: admin, log: l } = await newEditorContext(browser, context, { clock: true });
    try {
      await openVariants(admin, siteUrl, EXP_MAIN.id);
      const card = changeCard(admin);
      const w = await pressAndWaitWindow(admin, card);
      const n1 = nonceOf(w.url());
      await expect(bar(w).getByText(sentTo())).toBeVisible({ timeout: 15_000 });
      // 窓が生きたまま、最後の ping から 12 秒より先へ時刻を進める(ping の直後に動かし、次の ping が来る前に押す)。
      // 時計は context 全体なので、時刻だけを動かし(setSystemTime はタイマーを動かさない)、ページの ping は落として port が通じない状態にする
      const pings = entries(l, { dir: "port-in", type: "ping", nonce: n1, origin: ADMIN_ORIGIN }).length;
      await expect.poll(() => entries(l, { dir: "port-in", type: "ping", nonce: n1, origin: ADMIN_ORIGIN }).length, { timeout: 15_000 }).toBeGreaterThan(pings);
      await w.evaluate(() => ((window as unknown as { __wttDropPing: boolean }).__wttDropPing = true));
      const now = await admin.evaluate(() => Date.now());
      await admin.clock.setSystemTime(now + 13_000);
      const initsBefore = entries(l, { dir: "port-out", type: "init", nonce: n1, origin: ADMIN_ORIGIN }).length;
      await pickButton(card).click();
      // 1 回目の押し直し: port はまだ採用したままなので、同じ port に init を送って返事を 3 秒待つ(窓は開き直さない)
      await expect.poll(() => entries(l, { dir: "port-out", type: "init", nonce: n1, origin: ADMIN_ORIGIN }).length).toBe(initsBefore + 1);
      await expect(card.getByRole("status")).toHaveText("ページの窓の返事を待っています。ページの窓に切り替えると、早く確かめられます。");
      expect(w.url()).toContain(n1);
      // 3 秒たっても返事(ping は落としている)が無い: port を手放し、赤くない 1 行。自動では開き直さない
      await admin.clock.fastForward(3_100);
      await expect(card.getByRole("status")).toHaveText("ページの窓から返事がありません。もう一度押すと開き直します。");
      await expect(card.getByRole("alert")).toHaveCount(0);
      expect(w.url()).toContain(n1);
      // 2 回目の押し直し: port が無いので、押した操作の中で新しい n で同じ窓を開き直す
      await pickButton(card).click();
      // 新しい n で同じ窓を開き直す → hashchange → 読み直し → つなぎ方の最初から(新しい合言葉の ready、init 1 通)
      await expect.poll(() => (w.isClosed() ? "" : w.url()), { timeout: 15_000 }).not.toContain(n1);
      const n2 = nonceOf(w.url());
      await expect(bar(w).getByText(sentTo())).toBeVisible({ timeout: 15_000 });
      expect(entries(l, { dir: "win-in", type: "ready", nonce: n2, origin: ADMIN_ORIGIN })).toHaveLength(1);
      expect(entries(l, { dir: "port-in", type: "init", nonce: n2, origin: PAGE_ORIGIN })).toHaveLength(1);
      expect(ctx.pages().filter((p) => p !== admin)).toHaveLength(1);
    } finally {
      await ctx.close();
    }
  });

  test("editor_reconnects_after_bar_closed_and_keeps_leave_guard_until_window_closes", async () => {
    await openVariants(page, siteUrl, EXP_MAIN.id);
    const card = changeCard(page);
    const w = await pressAndWaitWindow(page, card);
    const n1 = nonceOf(w.url());
    await expect(bar(w).getByText(sentTo())).toBeVisible({ timeout: 15_000 });
    // 帯を「閉じる」→ ページが closing("user") を送り、帯が消える
    await barButton(w, "閉じる").click();
    await expect(bar(w)).toHaveCount(0);
    await expect.poll(() => entries(log, { dir: "port-in", type: "closing", nonce: n1, origin: ADMIN_ORIGIN }).length).toBe(1);
    await expect(card.getByRole("status")).toHaveText("ページの窓が開いていません。もう一度「要素を選ぶ」を押すと開きます");
    // 窓が開いている間は、離れる前の確かめが残る
    const guard = page.getByRole("alertdialog", { name: "ページの窓を開いています" });
    await page.getByRole("navigation", { name: "メインメニュー" }).getByRole("link", { name: "目標", exact: true }).click();
    await expect(guard).toBeVisible();
    // 確かめは開いた直後のクリックを無視するので、ほかの spec(leave-guard.spec.ts)と同じく Enter で押す
    await guard.getByRole("button", { name: "とどまる", exact: true }).press("Enter");
    await expect(guard).toBeHidden();
    // 押し直す → 新しい n で同じ窓のフラグメントを変える → 読み直し → つながる(新しい合言葉の ready、init 1 通)
    await pickButton(card).click();
    await expect.poll(() => w.url()).not.toContain(n1);
    const n2 = nonceOf(w.url());
    await expect(bar(w).getByText(sentTo())).toBeVisible({ timeout: 15_000 });
    expect(entries(log, { dir: "win-in", type: "ready", nonce: n2, origin: ADMIN_ORIGIN })).toHaveLength(1);
    expect(entries(log, { dir: "port-in", type: "init", nonce: n2, origin: PAGE_ORIGIN })).toHaveLength(1);
    // 窓を閉じると確かめが外れる
    await w.close();
    await expect(card.getByRole("status")).toHaveText("ページの窓が開いていません。もう一度「要素を選ぶ」を押すと開きます");
    await page.getByRole("navigation", { name: "メインメニュー" }).getByRole("link", { name: "目標", exact: true }).click();
    await expect(page).toHaveURL(/\/goals$/);
    await expect(guard).toHaveCount(0);
  });

  test("editor_bar_shows_on_nonce_strict_dynamic_csp_page", async () => {
    await openVariants(page, siteUrl, EXP_CSP.id);
    const card = changeCard(page);
    const w = await pressAndWaitWindow(page, card);
    // nonce + 'strict-dynamic' の CSP の下でも、プレビュー・エディタの別ファイルが読まれ、帯が出てつながる
    await expect(bar(w).getByText(sentTo())).toBeVisible({ timeout: 15_000 });
    await w.locator("h1.e2e-hero").click();
    await barButton(w, "管理画面に送る").click();
    await expect(card.getByText(RECEIVED_TEXT)).toBeVisible();
  });

  test("editor_open_url_replaces_existing_fragment", async () => {
    await openVariants(page, siteUrl, EXP_ANCHOR.id);
    const seen: string[] = [];
    const onRequest = (r: Request) => {
      if (requestPage(r) !== page) seen.push(r.url());
    };
    context.on("request", onRequest);
    try {
      const card = changeCard(page);
      await expect(pickButton(card)).toBeEnabled();
      const w = await pressAndWaitWindow(page, card);
      // アンカー(#top)を置き換えて開く(クエリ・パスは保つ)。最初の読み込みから隔離モード
      expect(w.url()).toMatch(new RegExp(`^${escapeRe(pageUrlOf(SITE_PICK.id))}#__ab_preview=~edit\\.[A-Za-z0-9_-]{22}$`));
      await expect(card.getByText("アドレスの # の後ろは外して開きます。# で画面を切り替えるページでは、意図した画面にならないことがあります")).toBeVisible();
      await expect(bar(w).getByText(sentTo())).toBeVisible({ timeout: 15_000 });
    } finally {
      context.off("request", onRequest);
    }
    // decision・/event は 0 件(ページの origin の外へも出ない)
    expect(seen.filter((u) => /\/v1\/|\/event\b/.test(new URL(u).pathname) || new URL(u).origin !== PAGE_ORIGIN)).toEqual([]);
  });

  test("editor_falls_back_to_copy_when_init_missing", async () => {
    // SITE_PICK の実験から SITE_PICK_OTHER の設置タグのページを開く: ready の siteId が違うので管理画面は init を送らない
    await openVariants(page, siteUrl, EXP_OTHER.id);
    const card = changeCard(page);
    const w = await pressAndWaitWindow(page, card);
    const n = nonceOf(w.url());
    await expect(card.getByRole("alert").filter({ hasText: "このページは別のサイトの設置タグです" })).toBeVisible({ timeout: 15_000 });
    expect(entries(log, { dir: "port-in", type: "init", nonce: n })).toEqual([]);
    await expect(bar(w).getByText(NOT_CONNECTED)).toBeVisible();
    // 送るボタンは無い(init の前の帯はコピーだけ)
    await expect(barButton(w, "管理画面に送る")).toBeHidden();
    // 要素を選ぶ → 欄を手で直す → 「コピー」→ クリップボードから読み戻すと直した値
    await w.locator("h1.e2e-hero").click();
    await expect(barInput(w)).not.toHaveValue("");
    const edited = "h1.e2e-hero:first-of-type";
    await barInput(w).fill(edited);
    await w.bringToFront();
    await barButton(w, "コピー").click();
    await expect(bar(w).getByText("コピーしました")).toBeVisible();
    expect(await w.evaluate(() => navigator.clipboard.readText())).toBe(edited);
    await expect(barButton(w, "管理画面に送る")).toBeHidden();
    // 選んだ後(選ぶのが止まっている)は、ページのリンクが押せる
    await w.locator("#e2e-next").click();
    await expect(w).toHaveURL(pageUrlOf(SITE_PICK_OTHER.id, "page", "next"));
  });

  test("picker_completes_with_stage1_messages_only", async () => {
    await openVariants(page, siteUrl, EXP_MAIN.id);
    const before = log.length;
    const first = changeCard(page, 0);
    const second = changeCard(page, 1);
    // つなぐ
    const w = await pressAndWaitWindow(page, first);
    await expect(bar(w).getByText(sentTo())).toBeVisible({ timeout: 15_000 });
    // 選ぶ・選び直す・送る
    await w.locator("h1.e2e-hero").click();
    await barButton(w, "選び直す").click();
    await w.locator("h2.e2e-sub").click();
    const sub = await barInput(w).inputValue();
    await barButton(w, "管理画面に送る").click();
    await expect(selectorInput(first)).toHaveValue(sub);
    // 別のカードで押す(同じ窓・同じ port で init を送り直す)→ 選んで送ると 2 つ目のカードだけに入る
    await page.bringToFront();
    await pickButton(second).click();
    await expect.poll(() => entries(log.slice(before), { dir: "port-in", type: "init", origin: PAGE_ORIGIN }).length).toBe(2);
    await barButton(w, "選び直す").click();
    await w.locator("h1.e2e-hero").click();
    const hero = await barInput(w).inputValue();
    await barButton(w, "管理画面に送る").click();
    await expect(selectorInput(second)).toHaveValue(hero);
    await expect(selectorInput(first)).toHaveValue(sub);
    // port に流れた手紙の type が段 1 の手紙だけ。window の手紙はつなぎ方の 3 通だけ
    const after = log.slice(before);
    const windowTypes = new Set(entries(after, { dir: "win-in" }).filter((e) => e.from === PAGE_ORIGIN || e.from === ADMIN_ORIGIN).map((e) => e.type));
    const portTypes = new Set(after.filter((e) => e.dir === "port-in" || e.dir === "port-out").map((e) => e.type));
    expect([...windowTypes].filter((t) => !STAGE1_WINDOW.includes(t!))).toEqual([]);
    expect([...portTypes].filter((t) => !STAGE1_PORT.includes(t!))).toEqual([]);
    for (const t of ["hello", "hello-ack", "ready"]) expect(windowTypes, `window の ${t}`).toContain(t);
    for (const t of ["init", "picked"]) expect(portTypes, `port の ${t}`).toContain(t);
    // 窓が 1 つのまま(別のカードで押しても開き直さない)
    expect(context.pages().filter((p) => p !== page)).toHaveLength(1);
  });

  test("editor_coop_page_falls_back_to_copy_only_bar", async () => {
    // COOP(same-origin)のページは窓のつながりが切れる(opener が null)ので、hello も出さず、帯はコピーだけ(送るボタンが無い)
    await openVariants(page, siteUrl, EXP_COOP.id);
    const before = log.length;
    const w = await pressAndWaitWindow(page, changeCard(page));
    await expect(bar(w).getByText(NOT_CONNECTED)).toBeVisible({ timeout: 15_000 });
    await expect(barButton(w, "コピー")).toBeVisible();
    await expect(barButton(w, "管理画面に送る")).toBeHidden();
    await w.locator("h1.e2e-hero").click();
    await expect(barInput(w)).not.toHaveValue("");
    await expect(barButton(w, "管理画面に送る")).toBeHidden();
    expect(entries(log.slice(before), { dir: "win-in", origin: ADMIN_ORIGIN })).toEqual([]);
  });

  test("editor_coop_page_admin_guides_after_15s", async ({ browser }) => {
    test.setTimeout(90_000);
    // COOP で窓のつながりが切れると、opener の側の w.closed は窓が開いたままでも true になる。管理画面は hello を受ける前の w.closed を
    // 「閉じた」とせず、開いてから 15 秒で、つながらないときの案内(「別の窓とのつながりを切る設定のようです」を含む)を出す
    const { context: ctx, page: admin } = await newEditorContext(browser, context, { clock: true });
    try {
      await openVariants(admin, siteUrl, EXP_COOP.id);
      const card = changeCard(admin);
      const w = await pressAndWaitWindow(admin, card);
      await expect(bar(w).getByText(NOT_CONNECTED)).toBeVisible({ timeout: 15_000 });
      // 管理画面は 15 秒(時計で進める)で案内を出す。窓は開いたまま
      await admin.clock.fastForward(15_500);
      expect(w.isClosed()).toBe(false);
      await expect(card.getByRole("alert").filter({ hasText: "このサイトは別の窓とのつながりを切る設定のようです" })).toBeVisible();
    } finally {
      await ctx.close();
    }
  });
});

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
