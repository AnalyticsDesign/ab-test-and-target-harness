// @vitest-environment happy-dom
import { MessageChannel, type MessagePort as NodePort } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildEditorUrl, checkEditorTarget, openPicker, type EditorState } from "@/lib/editor-link";
import { getSnapshot, leavePromptKind, resetFeedbackStoreForTest } from "@/lib/feedback-store";
import type { DomainRow } from "@/lib/types";

// ビジュアルエディタ段 1(要素を選ぶ)の管理画面の側のつなぎ方。happy-dom は MessagePort と transfer を持たないので、
// port は Node の MessageChannel の端を手作りの message のイベントに載せて渡す(実際の受け渡しは E2E)

const realImmediate = setImmediate;
/** Node の port の手紙は timer の外(libuv)で届くので、本物の setImmediate で何回か回して待つ */
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => realImmediate(r));
};

const ADMIN = "https://admin.example";
const PAGE = "https://shop.example/lp?x=1";
const PAGE_ORIGIN = "https://shop.example";
const SITE = "site1";

const row = (value: string): DomainRow => ({ value, verdict: "edge", checkedAt: null, triedAt: null });

type FakeWin = { closed: boolean; postMessage: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> };
let windows: Map<string, FakeWin>;
let opens: Array<{ url: string; name: string; w: FakeWin }>;
let channels: MessageChannel[];
let handles: Array<{ close(): void }>;
let states: EditorState[];
let picks: Array<{ forChange: string; selector: string; count: number }>;

beforeEach(() => {
  resetFeedbackStoreForTest();
  (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${ADMIN}/w/1/sites/${SITE}/experiments/e1`);
  windows = new Map();
  opens = [];
  channels = [];
  handles = [];
  states = [];
  picks = [];
  // 同じ名前の窓が生きていれば同じ窓を返す(ブラウザの window.open と同じ)
  vi.spyOn(window, "open").mockImplementation((url?: string | URL, name?: string) => {
    const key = String(name);
    let w = windows.get(key);
    if (!w || w.closed) {
      w = { closed: false, postMessage: vi.fn(), focus: vi.fn() };
      windows.set(key, w);
    }
    opens.push({ url: String(url), name: key, w });
    return w as unknown as Window;
  });
  vi.spyOn(console, "debug").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  for (const h of handles) h.close();
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function start(forChange = "f1") {
  const h = openPicker({
    pageUrl: PAGE,
    experimentId: "e1",
    tabId: "tab1",
    siteId: SITE,
    forChange,
    onPicked: (p) => picks.push(p),
    onState: (s) => states.push(s),
  });
  handles.push(h);
  return h;
}

const last = () => opens[opens.length - 1]!;
const nonceOf = (url: string) => /#__ab_preview=~edit\.([A-Za-z0-9_-]{22})$/.exec(url)?.[1] ?? "";

/** window に届く message のイベントを手で作る(source・origin・ports を自由に決める) */
function post(data: unknown, opts: { source: unknown; origin?: string; ports?: NodePort[] }) {
  const e = new Event("message");
  Object.defineProperties(e, {
    data: { value: data },
    origin: { value: opts.origin ?? PAGE_ORIGIN },
    source: { value: opts.source },
    ports: { value: opts.ports ?? [] },
  });
  window.dispatchEvent(e);
}

const env = (nonce: string) => ({ wtt: "editor", v: 1, nonce });

/** ページの端を作り、port2 に届く手紙を集める */
function pagePort() {
  const ch = new MessageChannel();
  channels.push(ch);
  const got: Array<Record<string, unknown>> = [];
  ch.port2.on("message", (m) => got.push(m as Record<string, unknown>));
  const close = vi.spyOn(ch.port1, "close");
  return { ch, got, close };
}

function hello(w: FakeWin, nonce: string, origin = PAGE_ORIGIN) {
  post({ ...env(nonce), type: "hello" }, { source: w, origin });
}
function ready(w: FakeWin, nonce: string, port: NodePort, over: Record<string, unknown> = {}, origin = PAGE_ORIGIN) {
  post({ ...env(nonce), type: "ready", doc: "doc1", url: `${PAGE_ORIGIN}/lp`, siteId: SITE, proto: 1, modes: ["pick"], ...over }, { source: w, origin, ports: [port] });
}

/** hello → hello-ack → ready まで進める */
async function connect(doc = "doc1") {
  const { w, url } = last();
  const nonce = nonceOf(url);
  hello(w, nonce);
  const p = pagePort();
  ready(w, nonce, p.ch.port1, { doc });
  await settle();
  return { w, nonce, ...p };
}

const inits = (got: Array<Record<string, unknown>>) => got.filter((m) => m.type === "init");
const picked = (nonce: string, over: Record<string, unknown> = {}) => ({
  ...env(nonce),
  type: "picked",
  url: `${PAGE_ORIGIN}/lp`,
  selector: "#hero",
  count: 2,
  mode: "one",
  forChange: "f1",
  ...over,
});

describe("buildEditorUrl", () => {
  it("editor_open_url_replaces_existing_fragment", () => {
    const n = "A".repeat(22);
    expect(buildEditorUrl("https://shop.example/lp?x=1#top", n)).toEqual({ url: `https://shop.example/lp?x=1#__ab_preview=~edit.${n}`, hadFragment: true });
    expect(buildEditorUrl("https://shop.example/lp?x=1", n)).toEqual({ url: `https://shop.example/lp?x=1#__ab_preview=~edit.${n}`, hadFragment: false });
  });
});

describe("checkEditorTarget", () => {
  const site = { domains: [row("shop.example"), row("admin.example"), row("http://localhost:8080"), row("http://127.0.0.1:8080")] };

  it("editor_refuses_same_origin_or_plain_http_admin", () => {
    // 同じ origin
    expect(checkEditorTarget("https://admin.example/lp", site, ADMIN)).toEqual({ ok: false, reason: "same_host" });
    // 同じ hostname の別ポート(https)
    expect(checkEditorTarget("https://admin.example:8443/lp", { domains: [row("https://admin.example:8443")] }, ADMIN)).toEqual({ ok: false, reason: "same_host" });
    // 同じ hostname の別ポート(localhost)
    expect(checkEditorTarget("http://localhost:8080/", site, "http://localhost:3000")).toEqual({ ok: false, reason: "same_host" });
    // 末尾の . だけが違う hostname も同じホスト
    expect(checkEditorTarget("https://admin.example./lp", { domains: [row("admin.example.")] }, ADMIN)).toEqual({ ok: false, reason: "same_host" });
    // http の対象(管理画面は https)
    expect(checkEditorTarget("http://shop.example/lp", { domains: [row("http://shop.example")] }, ADMIN)).toEqual({ ok: false, reason: "insecure" });
    // http の管理画面(localhost でない)
    expect(checkEditorTarget("https://shop.example/lp", site, "http://admin.example")).toEqual({ ok: false, reason: "insecure" });
    // 両方が localhost / 127.0.0.1 なら http も可
    expect(checkEditorTarget("http://127.0.0.1:8080/", site, "http://localhost:3000")).toEqual({ ok: true });
    expect(checkEditorTarget("https://shop.example/lp", site, ADMIN)).toEqual({ ok: true });
    // 読めない URL・http(s) でない URL
    expect(checkEditorTarget("not a url", site, ADMIN)).toEqual({ ok: false, reason: "bad_url" });
    expect(checkEditorTarget("ftp://shop.example/", site, ADMIN)).toEqual({ ok: false, reason: "bad_url" });
  });

  it("editor_refuses_same_origin_or_plain_http_admin: openPicker does not open a window for a refused pair", () => {
    const h = openPicker({ pageUrl: "https://admin.example:8443/lp", experimentId: "e1", tabId: "tab1", siteId: SITE, forChange: "f1", onPicked: () => {}, onState: (s) => states.push(s) });
    handles.push(h);
    expect(window.open).not.toHaveBeenCalled();
    expect(states).toEqual(["closed"]);
    expect(leavePromptKind(getSnapshot())).toBeNull();
  });

  it("editor_page_url_must_be_on_site_domains", () => {
    // ホスト名の行は https://<value> と比べる
    expect(checkEditorTarget("https://shop.example/lp", { domains: [row("shop.example")] }, ADMIN)).toEqual({ ok: true });
    expect(checkEditorTarget("https://SHOP.example/lp", { domains: [row("shop.example")] }, ADMIN)).toEqual({ ok: true });
    expect(checkEditorTarget("https://evil.example/lp", { domains: [row("shop.example")] }, ADMIN)).toEqual({ ok: false, reason: "not_site_domain" });
    expect(checkEditorTarget("https://sub.shop.example/lp", { domains: [row("shop.example")] }, ADMIN)).toEqual({ ok: false, reason: "not_site_domain" });
    expect(checkEditorTarget("https://shop.example:8443/lp", { domains: [row("shop.example")] }, ADMIN)).toEqual({ ok: false, reason: "not_site_domain" });
    // 開発用の origin の行はそのまま比べる
    expect(checkEditorTarget("http://127.0.0.1:8080/lp", { domains: [row("http://127.0.0.1:8080")] }, "http://localhost:3000")).toEqual({ ok: true });
    expect(checkEditorTarget("http://127.0.0.1:9090/lp", { domains: [row("http://127.0.0.1:8080")] }, "http://localhost:3000")).toEqual({ ok: false, reason: "not_site_domain" });
  });
});

describe("openPicker: つなぎ方", () => {
  it("opens the named window with a fresh 22-char nonce and arms the leave guard", () => {
    start();
    expect(opens).toHaveLength(1);
    expect(last().name).toBe("wtt-editor-e1-tab1");
    expect(last().url.startsWith(`${PAGE}#__ab_preview=~edit.`)).toBe(true);
    expect(nonceOf(last().url)).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(states).toEqual(["waiting"]);
    expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
  });

  it("editor_message_uses_explicit_target_origin", () => {
    start();
    const { w, url } = last();
    hello(w, nonceOf(url));
    expect(w.postMessage).toHaveBeenCalledTimes(1);
    const [msg, target] = w.postMessage.mock.calls[0]!;
    expect(msg).toEqual({ wtt: "editor", v: 1, type: "hello-ack", nonce: nonceOf(url) });
    expect(target).toBe(PAGE_ORIGIN);
    expect(target).not.toBe("*");
  });

  it("connects on a valid ready and sends init over the adopted port", async () => {
    start();
    const { got, w } = await connect();
    expect(states).toEqual(["waiting", "connected"]);
    expect(inits(got)).toEqual([{ wtt: "editor", v: 1, nonce: nonceOf(last().url), type: "init", mode: "pick", siteId: SITE, forChange: "f1", runCode: false }]);
    // window の postMessage は hello-ack だけ
    expect(w.postMessage).toHaveBeenCalledTimes(1);
  });

  it("answers ping with pong on the port", async () => {
    start();
    const { ch, got, nonce } = await connect();
    ch.port2.postMessage({ ...env(nonce), type: "ping" });
    await settle();
    expect(got.filter((m) => m.type === "pong")).toEqual([{ ...env(nonce), type: "pong" }]);
  });

  it("delivers a valid picked from the adopted port", async () => {
    start();
    const { ch, nonce } = await connect();
    ch.port2.postMessage(picked(nonce));
    await settle();
    expect(picks).toEqual([{ forChange: "f1", selector: "#hero", count: 2 }]);
  });

  describe("editor_message_rejected_on_origin_window_or_nonce_mismatch", () => {
    // siteId 違い・modes に pick が無い ready は、wrong_site / unsupported のテストで端の close() と init 0 通を確かめる
    it("handshake: wrong source, origin, nonce, url, proto or version never sends init, and the ready port is closed", async () => {
      start();
      const { w, url } = last();
      const nonce = nonceOf(url);
      const other = { closed: false, postMessage: vi.fn() };
      // hello の確かめ: 窓違い・origin 違い・合言葉違いには hello-ack を返さない
      hello(other as unknown as FakeWin, nonce);
      hello(w, nonce, "https://evil.example");
      hello(w, "B".repeat(22));
      expect(w.postMessage).not.toHaveBeenCalled();
      expect(other.postMessage).not.toHaveBeenCalled();
      hello(w, nonce);
      expect(w.postMessage).toHaveBeenCalledTimes(1);

      // ready の確かめ: 窓違い・origin 違い・合言葉違い・url の origin 違い・proto 違い・封筒の版違い
      const cases: Array<{ source: unknown; nonce: string; origin?: string; over?: Record<string, unknown> }> = [
        { source: other, nonce },
        { source: w, nonce, origin: "https://evil.example" },
        { source: w, nonce: "B".repeat(22) },
        { source: w, nonce, over: { url: "https://evil.example/lp" } },
        { source: w, nonce, over: { proto: 2 } },
        { source: w, nonce, over: { v: 2 } },
      ];
      const ports = cases.map(() => pagePort());
      cases.forEach((c, i) => {
        post(
          { ...env(c.nonce), type: "ready", doc: `doc${i}`, url: `${PAGE_ORIGIN}/lp`, siteId: SITE, proto: 1, modes: ["pick"], ...c.over },
          { source: c.source, origin: c.origin ?? PAGE_ORIGIN, ports: [ports[i]!.ch.port1] },
        );
      });
      await settle();
      for (const p of ports) {
        expect(inits(p.got)).toEqual([]);
        expect(p.close).toHaveBeenCalled();
      }
      expect(states).toEqual(["waiting"]);
    });

    it("port: malformed, wrong nonce, wrong forChange, or foreign url picked do not reach onPicked", async () => {
      start();
      const { ch, nonce } = await connect();
      const bad = [
        { ...picked(nonce), wtt: "picker" },
        { ...picked(nonce), v: 2 },
        picked("B".repeat(22)),
        picked(nonce, { selector: "" }),
        picked(nonce, { selector: "x".repeat(501) }),
        picked(nonce, { selector: 42 }),
        picked(nonce, { count: -1 }),
        picked(nonce, { count: 1.5 }),
        picked(nonce, { count: "2" }),
        picked(nonce, { mode: "all" }),
        picked(nonce, { forChange: "f2" }),
        picked(nonce, { forChange: undefined }),
        picked(nonce, { url: "https://evil.example/lp" }),
        picked(nonce, { url: "https://shop.example.evil.example/lp" }),
        picked(nonce, { url: "not a url" }),
        null,
        "picked",
      ];
      for (const m of bad) ch.port2.postMessage(m);
      await settle();
      expect(picks).toEqual([]);
      // 境目の値は通る(500 字・0 件)
      ch.port2.postMessage(picked(nonce, { selector: "x".repeat(500), count: 0 }));
      await settle();
      expect(picks).toEqual([{ forChange: "f1", selector: "x".repeat(500), count: 0 }]);
    });

    it("window: a picked posted to window is never used", async () => {
      start();
      const { w, nonce } = await connect();
      post(picked(nonce), { source: w });
      await settle();
      expect(picks).toEqual([]);
    });

    it("after adoption, a duplicate ready changes neither the link nor the field", async () => {
      start();
      const { w, nonce, got, ch } = await connect("doc1");
      // hello の無い重複の ready
      const dup = pagePort();
      ready(w, nonce, dup.ch.port1, { doc: "doc1" });
      // hello の後でも、採用した doc と同じ ready は重複
      hello(w, nonce);
      const dup2 = pagePort();
      ready(w, nonce, dup2.ch.port1, { doc: "doc1" });
      await settle();
      for (const p of [dup, dup2]) {
        expect(p.close).toHaveBeenCalled();
        expect(inits(p.got)).toEqual([]);
        p.ch.port2.postMessage(picked(nonce));
      }
      await settle();
      expect(picks).toEqual([]);
      expect(inits(got)).toHaveLength(1);
      expect(states).toEqual(["waiting", "connected"]);
      // 採用した端はそのまま使える
      ch.port2.postMessage(picked(nonce));
      await settle();
      expect(picks).toHaveLength(1);
    });

    it("a later ready for another site also stops using the adopted port", async () => {
      start();
      const { w, nonce, close } = await connect("doc1");
      hello(w, nonce);
      const p = pagePort();
      ready(w, nonce, p.ch.port1, { doc: "doc2", siteId: "other" });
      await settle();
      expect(close).toHaveBeenCalled();
      expect(p.close).toHaveBeenCalled();
      expect(states).toEqual(["waiting", "connected", "wrong_site"]);
    });
  });

  it("a second ready (new doc) closes the old port, drops its late picked and re-inits on the new port", async () => {
    start();
    const first = await connect("doc1");
    // 古い端で picked を出した直後に、新しい文書の hello → ready が届く
    first.ch.port2.postMessage(picked(first.nonce, { selector: "#old" }));
    hello(first.w, first.nonce);
    const second = pagePort();
    ready(first.w, first.nonce, second.ch.port1, { doc: "doc2" });
    await settle();
    expect(first.close).toHaveBeenCalled();
    expect(picks).toEqual([]);
    expect(inits(second.got)).toHaveLength(1);
    second.ch.port2.postMessage(picked(first.nonce, { selector: "#new" }));
    await settle();
    expect(picks).toEqual([{ forChange: "f1", selector: "#new", count: 2 }]);
  });

  it("closing(unload) without a hello in 15 s becomes disconnected (reloading while waiting)", async () => {
    start();
    const { ch, nonce } = await connect();
    ch.port2.postMessage({ ...env(nonce), type: "closing", reason: "unload" });
    await settle();
    // 読み直しを待つ間は「選んでください」(connected)を出さない
    expect(states).toEqual(["waiting", "connected", "reloading"]);
    vi.advanceTimersByTime(14_999);
    expect(states).toEqual(["waiting", "connected", "reloading"]);
    vi.advanceTimersByTime(1);
    expect(states).toEqual(["waiting", "connected", "reloading", "disconnected"]);
    // 窓は開いたままなので、離れる前の確かめは続く
    expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
  });

  it("closing(unload) followed by a hello with the same nonce reconnects on the new port", async () => {
    start();
    const first = await connect("doc1");
    first.ch.port2.postMessage({ ...env(first.nonce), type: "closing", reason: "unload" });
    await settle();
    vi.advanceTimersByTime(5_000);
    hello(first.w, first.nonce);
    // hello の後、ready を待つ間も読み直しの待ち(reloading)のまま
    vi.advanceTimersByTime(1_000);
    expect(states).toEqual(["waiting", "connected", "reloading"]);
    const second = pagePort();
    ready(first.w, first.nonce, second.ch.port1, { doc: "doc2" });
    await settle();
    // 読み直しの前の 15 秒の待ちが後から disconnected にしない(新しい文書の ping は 5 秒ごとに届く)
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(5_000);
      second.ch.port2.postMessage({ ...env(first.nonce), type: "ping" });
      await settle();
    }
    expect(states).toEqual(["waiting", "connected", "reloading", "connected"]);
    expect(inits(second.got)).toHaveLength(1);
    expect(opens).toHaveLength(1);
  });

  it("a ready for another site sends nothing and reports wrong_site", async () => {
    start();
    const { w, url } = last();
    const nonce = nonceOf(url);
    hello(w, nonce);
    const p = pagePort();
    ready(w, nonce, p.ch.port1, { siteId: "other" });
    await settle();
    expect(inits(p.got)).toEqual([]);
    expect(p.got).toEqual([]);
    expect(p.close).toHaveBeenCalled();
    expect(states).toEqual(["waiting", "wrong_site"]);
  });

  it("a ready without the pick mode reports unsupported and sends nothing", async () => {
    start();
    const { w, url } = last();
    const nonce = nonceOf(url);
    hello(w, nonce);
    const p = pagePort();
    ready(w, nonce, p.ch.port1, { modes: ["view"] });
    await settle();
    expect(p.got).toEqual([]);
    expect(p.close).toHaveBeenCalled();
    expect(states).toEqual(["waiting", "unsupported"]);
  });

  it("no ready in 15 s becomes timeout; the guard stays while the window is open", () => {
    start();
    vi.advanceTimersByTime(14_999);
    expect(states).toEqual(["waiting"]);
    vi.advanceTimersByTime(1);
    expect(states).toEqual(["waiting", "timeout"]);
    expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
  });

  it("watches w.closed every second and releases the guard when the window closes", async () => {
    start();
    const { w, close } = await connect();
    w.closed = true;
    vi.advanceTimersByTime(1_000);
    expect(states).toEqual(["waiting", "connected", "closed"]);
    expect(close).toHaveBeenCalled();
    expect(leavePromptKind(getSnapshot())).toBeNull();
  });

  // 導入先の COOP などで窓のつながりを切られると、窓が開いたままでも w.closed が true になる(本当に閉じたのと区別できない)
  it("w.closed before any hello shows the no-connection guidance at 15 s instead of closed", () => {
    start();
    const { w } = last();
    vi.advanceTimersByTime(2_000);
    w.closed = true;
    vi.advanceTimersByTime(1_000);
    expect(states).toEqual(["waiting"]);
    // ページは opener を持たないので、離れる前の確かめは外してよい
    expect(leavePromptKind(getSnapshot())).toBeNull();
    vi.advanceTimersByTime(11_999);
    expect(states).toEqual(["waiting"]);
    vi.advanceTimersByTime(1);
    expect(states).toEqual(["waiting", "timeout"]);
  });

  it("w.closed before any hello after 15 s passed shows the guidance right away", () => {
    start();
    const { w } = last();
    vi.advanceTimersByTime(15_000);
    expect(states).toEqual(["waiting", "timeout"]);
    w.closed = true;
    vi.advanceTimersByTime(1_000);
    expect(states).toEqual(["waiting", "timeout", "timeout"]);
    expect(states).not.toContain("closed");
    expect(leavePromptKind(getSnapshot())).toBeNull();
  });

  it("w.closed after a hello (before ready) still means closed", () => {
    start();
    const { w, url } = last();
    hello(w, nonceOf(url));
    w.closed = true;
    vi.advanceTimersByTime(1_000);
    expect(states).toEqual(["waiting", "closed"]);
    vi.advanceTimersByTime(20_000);
    expect(states).toEqual(["waiting", "closed"]);
    expect(leavePromptKind(getSnapshot())).toBeNull();
  });

  it("editor_reuses_live_window_with_same_nonce", async () => {
    const h = start("f1");
    const { ch, got, nonce } = await connect();
    // 最後の ping から 12 秒以内なら、同じ port に init を送り直す
    vi.advanceTimersByTime(5_000);
    ch.port2.postMessage({ ...env(nonce), type: "ping" });
    await settle();
    vi.advanceTimersByTime(12_000);
    h.retarget("f2");
    await settle();
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(inits(got).map((m) => m.forChange)).toEqual(["f1", "f2"]);
    // 送り先の対象カードも変わる(古い対象の picked は捨てる)
    ch.port2.postMessage(picked(nonce, { forChange: "f1" }));
    ch.port2.postMessage(picked(nonce, { forChange: "f2" }));
    await settle();
    expect(picks).toEqual([{ forChange: "f2", selector: "#hero", count: 2 }]);
    // 12 秒を超えても port があり窓が開いていれば、まず同じ port に init を送って窓を前に出す(すぐには開き直さない)
    // (最後の生存の確認は f2 の picked。12 秒を過ぎた直後で、見張りが quiet にする前でも同じ)
    vi.advanceTimersByTime(12_001);
    h.retarget("f3");
    await settle();
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(inits(got).map((m) => m.forChange)).toEqual(["f1", "f2", "f3"]);
    // 3 秒のうちに返事が無ければ port を手放す(自動では開き直さない。押した操作の外の window.open は止められうる)
    vi.advanceTimersByTime(3_000);
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(states[states.length - 1]).toBe("unanswered");
    // 次に押すと、押した操作の中で新しい n で同じ名前の窓を開き直す
    h.retarget("f4");
    expect(window.open).toHaveBeenCalledTimes(2);
    expect(last().name).toBe("wtt-editor-e1-tab1");
    expect(nonceOf(last().url)).not.toBe(nonce);
    expect(inits(got)).toHaveLength(3);
  });

  it("a well-formed picked for the previous card reports only its token through onStalePick (never applied)", async () => {
    const stale: string[] = [];
    const h = openPicker({ pageUrl: PAGE, experimentId: "e1", tabId: "tab1", siteId: SITE, forChange: "f1", onPicked: (p) => picks.push(p), onStalePick: (t) => stale.push(t), onState: (s) => states.push(s) });
    handles.push(h);
    const { ch, nonce } = await connect();
    h.retarget("f2");
    // 形・url の origin・合言葉が合わないものは知らせない
    ch.port2.postMessage(picked(nonce, { forChange: "f1", url: "https://evil.example/lp" }));
    ch.port2.postMessage(picked(nonce, { forChange: "f1", selector: "" }));
    ch.port2.postMessage(picked("B".repeat(22), { forChange: "f1" }));
    await settle();
    expect(stale).toEqual([]);
    ch.port2.postMessage(picked(nonce, { forChange: "f1" }));
    await settle();
    expect(stale).toEqual(["f1"]);
    expect(picks).toEqual([]);
  });

  it("right after connecting (before the first ping) another card reuses the same port", async () => {
    const h = start("f1");
    const { got } = await connect();
    h.retarget("f2");
    await settle();
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(inits(got).map((m) => m.forChange)).toEqual(["f1", "f2"]);
  });

  it("closing(user) closes the port and reports closed, keeps the guard until the window closes, and the next press reopens with a new nonce", async () => {
    const h = start("f1");
    const { ch, nonce, close, w } = await connect();
    ch.port2.postMessage({ ...env(nonce), type: "closing", reason: "user" });
    await settle();
    expect(states).toEqual(["waiting", "connected", "closed"]);
    expect(close).toHaveBeenCalled();
    // 窓は残りうるので、離れる前の確かめは続く
    vi.advanceTimersByTime(30_000);
    expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
    // 同じ合言葉の hello にはもう答えない
    hello(w, nonce);
    expect(w.postMessage).toHaveBeenCalledTimes(1);
    // 押し直しは新しい n で同じ名前の窓を開き直す
    h.retarget("f2");
    expect(window.open).toHaveBeenCalledTimes(2);
    expect(last().name).toBe("wtt-editor-e1-tab1");
    expect(nonceOf(last().url)).not.toBe(nonce);
    expect(states[states.length - 1]).toBe("waiting");
    // 窓が閉じたら確かめが外れる
    w.closed = true;
    vi.advanceTimersByTime(1_000);
    expect(leavePromptKind(getSnapshot())).toBeNull();
  });

  it("close() removes the listener, the port and the guard", async () => {
    const h = start();
    const { ch, nonce, close } = await connect();
    h.close();
    expect(close).toHaveBeenCalled();
    expect(leavePromptKind(getSnapshot())).toBeNull();
    ch.port2.postMessage(picked(nonce));
    await settle();
    expect(picks).toEqual([]);
  });

  it("a blocked popup reports closed without arming the guard", () => {
    vi.mocked(window.open).mockImplementation(() => null);
    start();
    expect(states).toEqual(["closed"]);
    expect(leavePromptKind(getSnapshot())).toBeNull();
  });

  it("retarget with another page URL reopens the same named window with a new nonce", async () => {
    const h = start("f1");
    const { nonce, close } = await connect();
    h.retarget("f2", "https://shop.example/other");
    expect(close).toHaveBeenCalled();
    expect(window.open).toHaveBeenCalledTimes(2);
    expect(last().name).toBe("wtt-editor-e1-tab1");
    expect(last().url).toMatch(/^https:\/\/shop\.example\/other#__ab_preview=~edit\./);
    expect(nonceOf(last().url)).not.toBe(nonce);
    expect(states[states.length - 1]).toBe("waiting");
  });

  it("a blocked reopen for another page URL keeps the guard while the old window is open", async () => {
    const h = start("f1");
    const { w } = await connect();
    vi.mocked(window.open).mockImplementation(() => null);
    h.retarget("f2", "https://shop.example/other");
    expect(states[states.length - 1]).toBe("closed");
    vi.advanceTimersByTime(5_000);
    expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
    w.closed = true;
    vi.advanceTimersByTime(1_000);
    expect(leavePromptKind(getSnapshot())).toBeNull();
  });

  it("a blocked reopen keeps watching the window that is still open", () => {
    const h = start();
    const { w } = last();
    vi.advanceTimersByTime(15_000); // timeout: 押し直しは開き直す
    vi.mocked(window.open).mockImplementation(() => null);
    h.retarget("f2");
    expect(states[states.length - 1]).toBe("closed");
    expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
    w.closed = true;
    vi.advanceTimersByTime(1_000);
    expect(leavePromptKind(getSnapshot())).toBeNull();
  });

  // 開き直しで別の窓が返った(元の窓の名前をページが変えた など): 手紙は新しい窓だけから受け、離れる前の確かめは開いた窓のすべてが閉じるまで残す
  describe("a reopen that returns another window", () => {
    const otherWindow = (): FakeWin => {
      const w2: FakeWin = { closed: false, postMessage: vi.fn(), focus: vi.fn() };
      vi.mocked(window.open).mockImplementationOnce((url?: string | URL, name?: string) => {
        opens.push({ url: String(url), name: String(name), w: w2 });
        return w2 as unknown as Window;
      });
      return w2;
    };

    it("keeps the guard while the old window is open after the new one closes before its hello", async () => {
      const h = start("f1");
      const { w: w1 } = await connect();
      const w2 = otherWindow();
      h.retarget("f2", "https://shop.example/other");
      expect(last().w).toBe(w2);
      w2.closed = true;
      vi.advanceTimersByTime(1_000);
      // 古い窓はまだ開いていて opener を持つ(管理画面のタブを動かせる)
      expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
      vi.advanceTimersByTime(20_000);
      expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
      w1.closed = true;
      vi.advanceTimersByTime(1_000);
      expect(leavePromptKind(getSnapshot())).toBeNull();
    });

    it("keeps the guard while the old window is open after the new one closes after its hello", async () => {
      const h = start("f1");
      const { w: w1 } = await connect();
      const w2 = otherWindow();
      h.retarget("f2", "https://shop.example/other");
      hello(w2, nonceOf(last().url));
      w2.closed = true;
      vi.advanceTimersByTime(1_000);
      expect(states[states.length - 1]).toBe("closed");
      expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
      // 古い窓からの手紙は使わない(受けるのは最新の窓だけ)
      hello(w1, nonceOf(last().url));
      expect(w1.postMessage).toHaveBeenCalledTimes(1);
      w1.closed = true;
      vi.advanceTimersByTime(1_000);
      expect(leavePromptKind(getSnapshot())).toBeNull();
    });

    it("keeps the guard while the new window is open after the old one closes", async () => {
      const h = start("f1");
      const { w: w1 } = await connect();
      const w2 = otherWindow();
      h.retarget("f2", "https://shop.example/other");
      w1.closed = true;
      vi.advanceTimersByTime(1_000);
      expect(states[states.length - 1]).toBe("waiting");
      expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
      w2.closed = true;
      vi.advanceTimersByTime(1_000);
      expect(leavePromptKind(getSnapshot())).toBeNull();
    });
  });

  it("a reopen of the same window resets the hello: a COOP cut before the new hello shows the guidance, not closed", () => {
    const h = start("f1");
    const { w, url } = last();
    hello(w, nonceOf(url)); // 前の文書の hello
    vi.advanceTimersByTime(15_000);
    expect(states).toEqual(["waiting", "timeout"]);
    h.retarget("f2"); // 同じ名前の窓が返る(新しい合言葉)
    expect(last().w).toBe(w);
    expect(nonceOf(last().url)).not.toBe(nonceOf(url));
    vi.advanceTimersByTime(2_000);
    w.closed = true; // 新しい文書の hello の前に切れた
    vi.advanceTimersByTime(1_000);
    expect(states).not.toContain("closed");
    vi.advanceTimersByTime(12_000);
    expect(states).toEqual(["waiting", "timeout", "waiting", "timeout"]);
  });

  describe("liveness after connecting (no closing, pings stop)", () => {
    it("12 s after the last message the state becomes quiet (not disconnected) and the verified port is kept; the guard stays until the window closes", async () => {
      start("f1");
      const { close, w } = await connect();
      vi.advanceTimersByTime(12_000);
      expect(states).toEqual(["waiting", "connected"]);
      vi.advanceTimersByTime(1_000);
      // 裏に回った窓は時計が間引かれ ping が遅れるので、切れたとは言わない
      expect(states).toEqual(["waiting", "connected", "quiet"]);
      // 確かめ済みの端は手放さない
      expect(close).not.toHaveBeenCalled();
      expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
      // 窓が開いている間は quiet のまま(disconnected にしない)
      vi.advanceTimersByTime(60_000);
      expect(states).toEqual(["waiting", "connected", "quiet"]);
      w.closed = true;
      vi.advanceTimersByTime(1_000);
      expect(states[states.length - 1]).toBe("closed");
      expect(leavePromptKind(getSnapshot())).toBeNull();
    });

    it("re-press while quiet: one init on the same port, focus, no window.open; a ping within 3 s returns to connected", async () => {
      const h = start("f1");
      const { ch, nonce, got, w, close } = await connect();
      vi.advanceTimersByTime(13_000);
      expect(states[states.length - 1]).toBe("quiet");
      h.retarget("f2");
      await settle();
      expect(window.open).toHaveBeenCalledTimes(1);
      expect(inits(got).map((m) => m.forChange)).toEqual(["f1", "f2"]);
      expect(w.focus).toHaveBeenCalledTimes(1);
      // 返事を待つ間は checking
      expect(states[states.length - 1]).toBe("checking");
      vi.advanceTimersByTime(2_000);
      ch.port2.postMessage({ ...env(nonce), type: "ping" });
      await settle();
      expect(states[states.length - 1]).toBe("connected");
      // 返事が来たので、3 秒の時点で開き直さない
      vi.advanceTimersByTime(5_000);
      expect(window.open).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();
      ch.port2.postMessage(picked(nonce, { forChange: "f2" }));
      await settle();
      expect(picks).toEqual([{ forChange: "f2", selector: "#hero", count: 2 }]);
    });

    it("re-press while quiet: the page answers the init with an immediate ping (focus does nothing), so after 3 s the link stays connected on the same port", async () => {
      const h = start("f1");
      const { ch, nonce, w, close } = await connect();
      // ページの側(entry.ts / channel.ts)と同じく、受けた init にだけその場で ping を返す。5 秒ごとの ping は間引かれて来ない
      ch.port2.on("message", (m: Record<string, unknown>) => {
        if (m.type === "init" && m.nonce === nonce && m.siteId === SITE) ch.port2.postMessage({ ...env(nonce), type: "ping" });
      });
      await settle(); // 最初の init への ping
      vi.advanceTimersByTime(13_000);
      expect(states[states.length - 1]).toBe("quiet");
      h.retarget("f2");
      expect(w.focus).toHaveBeenCalledTimes(1); // 窓は前に出ない(何もしない)
      await settle();
      vi.advanceTimersByTime(3_000);
      expect(states[states.length - 1]).toBe("connected");
      expect(states).not.toContain("unanswered");
      expect(close).not.toHaveBeenCalled();
      expect(window.open).toHaveBeenCalledTimes(1);
      // 後からページで選んだ値も届く
      ch.port2.postMessage(picked(nonce, { forChange: "f2" }));
      await settle();
      expect(picks).toEqual([{ forChange: "f2", selector: "#hero", count: 2 }]);
    });

    it("re-press while quiet: a valid picked within 3 s also counts as an answer", async () => {
      const h = start("f1");
      const { ch, nonce } = await connect();
      vi.advanceTimersByTime(13_000);
      h.retarget("f2");
      ch.port2.postMessage(picked(nonce, { forChange: "f2" }));
      await settle();
      expect(picks).toEqual([{ forChange: "f2", selector: "#hero", count: 2 }]);
      expect(states[states.length - 1]).toBe("connected");
      vi.advanceTimersByTime(3_000);
      expect(window.open).toHaveBeenCalledTimes(1);
    });

    it("re-press while quiet: no answer in 3 s closes the port without opening a window; the next press reopens inside the press (one timer for repeated presses)", async () => {
      const h = start("f1");
      const { ch, nonce, got, close } = await connect();
      const n0 = nonceOf(last().url);
      vi.advanceTimersByTime(13_000);
      h.retarget("f2");
      // もう一度押しても時計は 1 つ(送り直す init は今の対象)
      vi.advanceTimersByTime(1_000);
      h.retarget("f3");
      await settle();
      expect(inits(got).map((m) => m.forChange)).toEqual(["f1", "f2", "f3"]);
      vi.advanceTimersByTime(1_999);
      expect(close).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      // 返事が無い: port を閉じ、unanswered にする。window.open は呼ばない
      expect(close).toHaveBeenCalled();
      expect(states[states.length - 1]).toBe("unanswered");
      expect(window.open).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(30_000);
      expect(window.open).toHaveBeenCalledTimes(1);
      expect(states[states.length - 1]).toBe("unanswered");
      // 閉じた port に遅れて届いた手紙は使わない
      ch.port2.postMessage(picked(nonce, { forChange: "f3" }));
      await settle();
      expect(picks).toEqual([]);
      // 次に押すと、押した操作の中で(同期で)新しい合言葉の同じ名前の窓を開く
      h.retarget("f4");
      expect(window.open).toHaveBeenCalledTimes(2);
      expect(last().name).toBe("wtt-editor-e1-tab1");
      expect(nonceOf(last().url)).not.toBe(n0);
      expect(states[states.length - 1]).toBe("waiting");
    });

    it("re-press while quiet: an invalid message within 3 s is not an answer", async () => {
      const h = start("f1");
      const { ch } = await connect();
      vi.advanceTimersByTime(13_000);
      h.retarget("f2");
      ch.port2.postMessage({ ...env("B".repeat(22)), type: "ping" });
      await settle();
      vi.advanceTimersByTime(3_000);
      expect(states[states.length - 1]).toBe("unanswered");
      expect(window.open).toHaveBeenCalledTimes(1);
    });

    it("re-press while quiet: after no answer the guard stays while the window is open", async () => {
      const h = start("f1");
      const { w } = await connect();
      vi.advanceTimersByTime(13_000);
      h.retarget("f2");
      vi.advanceTimersByTime(3_000);
      expect(states[states.length - 1]).toBe("unanswered");
      expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
      w.closed = true;
      vi.advanceTimersByTime(1_000);
      expect(states[states.length - 1]).toBe("closed");
      expect(leavePromptKind(getSnapshot())).toBeNull();
    });

    it("re-press while quiet: the window closing within 3 s does not reopen it", async () => {
      const h = start("f1");
      const { w } = await connect();
      vi.advanceTimersByTime(13_000);
      h.retarget("f2");
      w.closed = true;
      vi.advanceTimersByTime(3_000);
      expect(window.open).toHaveBeenCalledTimes(1);
      expect(states[states.length - 1]).toBe("closed");
    });

    it("re-press after 12 s but before the watch tick (still connected) also tries the same port first", async () => {
      const h = start("f1");
      const { got } = await connect();
      vi.advanceTimersByTime(12_500);
      expect(states[states.length - 1]).toBe("connected");
      h.retarget("f2");
      await settle();
      expect(window.open).toHaveBeenCalledTimes(1);
      expect(inits(got).map((m) => m.forChange)).toEqual(["f1", "f2"]);
      vi.advanceTimersByTime(3_000);
      expect(window.open).toHaveBeenCalledTimes(1);
      expect(states[states.length - 1]).toBe("unanswered");
    });

    it("pings every 5 s keep the link connected", async () => {
      start("f1");
      const { ch, nonce } = await connect();
      for (let i = 0; i < 6; i++) {
        vi.advanceTimersByTime(5_000);
        ch.port2.postMessage({ ...env(nonce), type: "ping" });
        await settle();
      }
      expect(states).toEqual(["waiting", "connected"]);
    });

    it("a later valid ping on the same port returns to connected (and is answered)", async () => {
      const h = start("f1");
      const { ch, nonce, got } = await connect();
      vi.advanceTimersByTime(13_000);
      expect(states[states.length - 1]).toBe("quiet");
      ch.port2.postMessage({ ...env(nonce), type: "ping" });
      await settle();
      expect(states).toEqual(["waiting", "connected", "quiet", "connected"]);
      expect(got.filter((m) => m.type === "pong")).toHaveLength(1);
      // 戻った後は同じ port で押し直せる
      h.retarget("f2");
      await settle();
      expect(window.open).toHaveBeenCalledTimes(1);
      expect(inits(got).map((m) => m.forChange)).toEqual(["f1", "f2"]);
    });

    it("a later valid picked on the same port is applied and returns to connected", async () => {
      start("f1");
      const { ch, nonce } = await connect();
      vi.advanceTimersByTime(13_000);
      expect(states[states.length - 1]).toBe("quiet");
      ch.port2.postMessage(picked(nonce));
      await settle();
      expect(picks).toEqual([{ forChange: "f1", selector: "#hero", count: 2 }]);
      expect(states[states.length - 1]).toBe("connected");
    });

    it("while quiet, invalid messages on the same port do not reconnect or apply", async () => {
      start("f1");
      const { ch, nonce } = await connect();
      vi.advanceTimersByTime(13_000);
      for (const m of [
        { ...env("B".repeat(22)), type: "ping" },
        picked("B".repeat(22)),
        picked(nonce, { forChange: "f2" }),
        picked(nonce, { url: "https://evil.example/lp" }),
        picked(nonce, { selector: "" }),
      ])
        ch.port2.postMessage(m);
      await settle();
      expect(picks).toEqual([]);
      expect(states[states.length - 1]).toBe("quiet");
    });

    it("while quiet, messages on any other port or on window are ignored", async () => {
      start("f1");
      const first = await connect("doc1");
      // 新しい文書の ready で端が替わる(古い端は閉じる)
      hello(first.w, first.nonce);
      const second = pagePort();
      ready(first.w, first.nonce, second.ch.port1, { doc: "doc2" });
      await settle();
      vi.advanceTimersByTime(13_000);
      expect(states[states.length - 1]).toBe("quiet");
      first.ch.port2.postMessage({ ...env(first.nonce), type: "ping" });
      first.ch.port2.postMessage(picked(first.nonce));
      const other = pagePort();
      other.ch.port2.postMessage(picked(first.nonce));
      post(picked(first.nonce), { source: first.w });
      post({ ...env(first.nonce), type: "ping" }, { source: first.w });
      await settle();
      expect(picks).toEqual([]);
      expect(states[states.length - 1]).toBe("quiet");
    });
  });
});
