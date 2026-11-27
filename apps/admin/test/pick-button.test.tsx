// @vitest-environment happy-dom
import { MessageChannel } from "node:worker_threads";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ANALYTICS } from "@wtt/core";
import { ChangeEditor } from "@/components/ChangeEditor";
import { ExperimentEditor } from "@/components/ExperimentEditor";
import { EditorLinkContext, useEditorLink, type PickBlocked } from "@/components/editor/PickButton";
import { getSnapshot, leavePromptKind, resetFeedbackStoreForTest } from "@/lib/feedback-store";
import type { Change, DomainRow, Experiment, Site, Variant } from "@/lib/types";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), prefetch: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/w/w/sites/site1/experiments/e1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/ConfirmProvider", () => ({ useConfirm: () => vi.fn() }));

// 「要素を選ぶ」のボタンと、つなぎの持ち方(実験の編集画面に 1 つ)。port は Node の MessageChannel の端を手作りのイベントで渡す

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const realImmediate = setImmediate;
const settle = async () => {
  await act(async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => realImmediate(r));
  });
};

const ADMIN = "https://admin.example";
const PAGE_ORIGIN = "https://shop.example";
const PAGE = `${PAGE_ORIGIN}/lp`;
const row = (value: string): DomainRow => ({ value, verdict: "edge", checkedAt: null, triedAt: null });
const site = { id: "site1", domains: [row("shop.example"), row("admin.example")], activeVersion: 3 } as unknown as Site;

const text = (id: string, selector = ""): Change => ({ id, type: "TEXT", selector, payload: { text: "" } });
const variant = (id: string, changes: Change[], original = false): Variant => ({ id, name: id.toUpperCase(), weight: 50, original, description: "", analytics: null, changes });

type FakeWin = { closed: boolean; postMessage: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> };
let wins: FakeWin[];
let channels: MessageChannel[];
let root: Root | null;
let host: HTMLDivElement | null;
/** 描いた harness の今の値と操作(テストから下書きを変える・状態を切り替える) */
const ctl: {
  variants: Variant[];
  setVariants(fn: (vs: Variant[]) => Variant[]): void;
  setSelected(id: string): void;
  setBlocked(v: PickBlocked | null): void;
} = { variants: [], setVariants: () => {}, setSelected: () => {}, setBlocked: () => {} };

beforeEach(() => {
  resetFeedbackStoreForTest();
  (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${ADMIN}/w/1/sites/site1/experiments/e1`);
  wins = [];
  channels = [];
  vi.spyOn(window, "open").mockImplementation(() => {
    const live = wins.find((w) => !w.closed);
    if (live) return live as unknown as Window;
    const w = { closed: false, postMessage: vi.fn(), focus: vi.fn() };
    wins.push(w);
    return w as unknown as Window;
  });
  vi.spyOn(console, "debug").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 実験の編集画面の代わり: 下書き・選んでいるパターン・編集できるかを持ち、つなぎを 1 つ持つ */
function Harness({ initial, selected0, canPick, s, pageUrl }: { initial: Variant[]; selected0: string; canPick: boolean; s: Site; pageUrl: string | null }) {
  const [variants, setVariants] = useState(initial);
  const [selected, setSelected] = useState(selected0);
  const [blocked, setBlocked] = useState<PickBlocked | null>(null);
  const editable = blocked === null;
  ctl.variants = variants;
  ctl.setVariants = (fn) => setVariants(fn);
  ctl.setSelected = setSelected;
  ctl.setBlocked = setBlocked;
  const link = useEditorLink({ site: s, experimentId: "e1", variants, blocked, updateVariants: (fn) => setVariants((vs) => fn(vs)) });
  const v = variants.find((x) => x.id === selected);
  return (
    <EditorLinkContext.Provider value={link}>
      {v && !v.original
        ? v.changes.map((c, i) => (
            <ChangeEditor
              key={c.id}
              change={c}
              variantId={v.id}
              site={s}
              canPick={canPick}
              pageUrl={pageUrl}
              imageMode="url"
              disabled={!editable}
              onChange={(next) => setVariants((vs) => vs.map((x) => (x.id === v.id ? { ...x, changes: x.changes.map((y, j) => (j === i ? next : y)) } : x)))}
              onRemove={() => setVariants((vs) => vs.map((x) => (x.id === v.id ? { ...x, changes: x.changes.filter((_, j) => j !== i) } : x)))}
            />
          ))
        : null}
    </EditorLinkContext.Provider>
  );
}

async function render(opts: { variants?: Variant[]; selected?: string; canPick?: boolean; site?: Site; pageUrl?: string | null } = {}) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <Harness
        initial={opts.variants ?? [variant("a", [text("c1")], true), variant("b", [text("c1"), text("c2")])]}
        selected0={opts.selected ?? "b"}
        canPick={opts.canPick ?? true}
        s={opts.site ?? site}
        pageUrl={opts.pageUrl === undefined ? PAGE : opts.pageUrl}
      />,
    );
  });
  return host;
}

const pickButtons = () => [...host!.querySelectorAll("button")].filter((b) => b.textContent === "要素を選ぶ");
const click = (b: HTMLElement) => act(async () => b.click());
const nonceOf = (url: string) => /~edit\.([A-Za-z0-9_-]{22})$/.exec(url)?.[1] ?? "";

function post(data: unknown, source: unknown, ports: unknown[] = []) {
  const e = new Event("message");
  Object.defineProperties(e, { data: { value: data }, origin: { value: PAGE_ORIGIN }, source: { value: source }, ports: { value: ports } });
  act(() => {
    window.dispatchEvent(e);
  });
}

/** 最後に開いた窓と hello → ready でつなぐ。init で受けた forChange を返す */
async function connect() {
  const call = vi.mocked(window.open).mock.calls.at(-1)!;
  const nonce = nonceOf(String(call[0]));
  const w = wins.at(-1)!;
  const env = { wtt: "editor", v: 1, nonce };
  post({ ...env, type: "hello" }, w);
  const ch = new MessageChannel();
  channels.push(ch);
  const got: Array<Record<string, unknown>> = [];
  ch.port2.on("message", (m) => got.push(m as Record<string, unknown>));
  post({ ...env, type: "ready", doc: "d1", url: PAGE, siteId: "site1", proto: 1, modes: ["pick"] }, w, [ch.port1]);
  await settle();
  const forChange = () => String(got.filter((m) => m.type === "init").at(-1)?.forChange ?? "");
  const sendPicked = async (selector: string, count = 1, fc = forChange()) => {
    ch.port2.postMessage({ ...env, type: "picked", url: PAGE, selector, count, mode: "one", forChange: fc });
    await settle();
  };
  return { w, ch, got, forChange, sendPicked };
}

const buttonNamed = (label: string) => {
  const b = [...host!.querySelectorAll("button")].find((x) => x.textContent === label);
  if (!b) throw new Error(`「${label}」ボタンがありません: ${host!.textContent}`);
  return b;
};
const typeInto = (input: HTMLInputElement, v: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

/** 変更の ID を出しているカード(ChangeEditor の枠) */
const cardOf = (cid: string): HTMLElement => {
  const c = [...host!.querySelectorAll<HTMLElement>(".card")].find((x) => x.querySelector("code")?.textContent === cid);
  if (!c) throw new Error(`カード ${cid} がありません`);
  return c;
};
const selectorOf = (vid: string, cid: string) => ctl.variants.find((v) => v.id === vid)?.changes.find((c) => c.id === cid)?.selector;

describe("PickButton", () => {
  it("is not shown to viewers", async () => {
    await render({ canPick: false });
    expect(pickButtons()).toHaveLength(0);
    expect(host!.textContent).toContain("ブラウザの開発者ツールで要素を調べ、CSS セレクタを入力してください。");
  });

  it("shows the pick hint next to the selector when the button is shown", async () => {
    await render();
    expect(pickButtons()).toHaveLength(2);
    expect(host!.textContent).toContain("『要素を選ぶ』でページの要素を選ぶか、セレクタを入力してください。");
  });

  it("cannot be pressed on a site that has never been published", async () => {
    await render({ site: { ...site, activeVersion: null } });
    const [b] = pickButtons();
    expect(b!.disabled).toBe(true);
    expect(host!.textContent).toContain("このサイトはまだ公開していないので、ページで選べません。管理者が一度公開すると使えます");
    await click(b!);
    expect(window.open).not.toHaveBeenCalled();
  });

  it("is not shown on CSS changes", async () => {
    await render({ variants: [variant("b", [{ id: "c9", type: "CSS", payload: { css: "" } }])] });
    expect(pickButtons()).toHaveLength(0);
  });

  it("editor_leave_guard_active_while_window_open", async () => {
    await render();
    await click(pickButtons()[0]!);
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
    wins[0]!.closed = true;
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(leavePromptKind(getSnapshot())).toBeNull();
  });

  it("editor_refuses_same_origin_or_plain_http_admin: refused targets never call window.open", async () => {
    await render({ pageUrl: `${ADMIN}/lp` });
    await click(pickButtons()[0]!);
    expect(window.open).not.toHaveBeenCalled();
    expect(host!.textContent).toContain("管理画面と同じホストのページは開けません");
  });

  it("puts the picked selector into the field and shows the hit count", async () => {
    await render();
    await click(pickButtons()[1]!);
    const c = await connect();
    await c.sendPicked("#hero", 3);
    expect(selectorOf("b", "c2")).toBe("#hero");
    expect(selectorOf("b", "c1")).toBe("");
    expect(host!.textContent).toContain("ページで 3 件に当たりました(送った時点。後でページが変われば変わります)");
  });

  it("asks for a URL when the page cannot be derived, and checks it against the site domains", async () => {
    await render({ pageUrl: null });
    await click(pickButtons()[0]!);
    expect(window.open).not.toHaveBeenCalled();
    const input = host!.querySelector<HTMLInputElement>('input[aria-label="開くページの URL"]')!;
    expect(input).not.toBeNull();
    const type = (v: string) =>
      act(async () => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        set.call(input, v);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const open = () => click([...host!.querySelectorAll("button")].find((b) => b.textContent === "開く")!);
    await type("https://evil.example/lp");
    await open();
    expect(window.open).not.toHaveBeenCalled();
    expect(host!.textContent).toContain("このサイトのタグを置くドメインのページだけ開けます");
    await type("https://shop.example/lp#top");
    await open();
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(window.open).mock.calls[0]![0])).toMatch(/^https:\/\/shop\.example\/lp#__ab_preview=~edit\./);
    expect(host!.textContent).toContain("アドレスの # の後ろは外して開きます。# で画面を切り替えるページでは、意図した画面にならないことがあります");
  });

  it("a derived page URL that is refused opens the URL input, and the entered URL is used afterwards", async () => {
    // 代表のドメインが管理画面と同じホスト・開発用の origin の行のときは、対象 URL から作った URL が必ず断られる
    await render({ pageUrl: `${ADMIN}/lp` });
    await click(pickButtons()[0]!);
    expect(window.open).not.toHaveBeenCalled();
    expect(host!.textContent).toContain("管理画面と同じホストのページは開けません");
    const input = host!.querySelector<HTMLInputElement>('input[aria-label="開くページの URL"]')!;
    expect(input).not.toBeNull();
    expect(input.value).toBe(`${ADMIN}/lp`);
    await typeInto(input, "https://shop.example/lp");
    await click(buttonNamed("開く"));
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(window.open).mock.calls[0]![0])).toMatch(/^https:\/\/shop\.example\/lp#/);
    // 別のカードで押すと、入れた URL をそのまま使う(作った URL に戻らない・入力を出さない)
    await click(pickButtons()[1]!);
    expect(vi.mocked(window.open).mock.calls.every((c) => String(c[0]).startsWith("https://shop.example/lp#"))).toBe(true);
    expect(host!.querySelector('input[aria-label="開くページの URL"]')).toBeNull();
  });

  it("changing the page while the popup is blocked keeps the leave guard until the old window closes", async () => {
    await render({ pageUrl: null });
    await click(pickButtons()[0]!);
    await typeInto(host!.querySelector<HTMLInputElement>('input[aria-label="開くページの URL"]')!, "https://shop.example/lp");
    await click(buttonNamed("開く"));
    expect(window.open).toHaveBeenCalledTimes(1);
    await connect();
    // 開くページを変える → 開き直しをポップアップで止められる
    vi.mocked(window.open).mockImplementation(() => null);
    await click(buttonNamed("開くページを変える"));
    await typeInto(host!.querySelector<HTMLInputElement>('input[aria-label="開くページの URL"]')!, "https://shop.example/other");
    await click(buttonNamed("開く"));
    expect(window.open).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTime(5_000));
    expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
    wins[0]!.closed = true;
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(leavePromptKind(getSnapshot())).toBeNull();
  });

  it("shows the anchor notice when the page URL has a fragment", async () => {
    await render({ pageUrl: `${PAGE}#top` });
    await click(pickButtons()[0]!);
    expect(host!.textContent).toContain("アドレスの # の後ろは外して開きます。# で画面を切り替えるページでは、意図した画面にならないことがあります");
  });

  it("shows the 15-second guidance when the page does not answer", async () => {
    await render();
    await click(pickButtons()[0]!);
    await act(async () => vi.advanceTimersByTime(15_000));
    const t = host!.textContent!;
    expect(t).toContain("ページで設置タグが動いていないようです。タグを置いたページか、URL を確かめてください。転送されるページなら、転送の後の URL を開いてください");
    expect(t).toContain("このサイトは別の窓とのつながりを切る設定のようです");
    expect(t).toContain("管理画面を、導入で設定したアドレスで開いているか確かめてください");
    expect(t).toContain("管理者が『配信ファイルを作り直す』を押すと直ります");
    expect(t).toContain("Copy selector");
  });

  it("shows wrong_site and unsupported messages", async () => {
    await render();
    await click(pickButtons()[0]!);
    const w = wins[0]!;
    const nonce = nonceOf(String(vi.mocked(window.open).mock.calls[0]![0]));
    post({ wtt: "editor", v: 1, nonce, type: "hello" }, w);
    const ch = new MessageChannel();
    channels.push(ch);
    post({ wtt: "editor", v: 1, nonce, type: "ready", doc: "d1", url: PAGE, siteId: "other", proto: 1, modes: ["pick"] }, w, [ch.port1]);
    await settle();
    expect(host!.textContent).toContain("このページは別のサイトの設置タグです");
  });

  it("offers to reopen after the link is lost", async () => {
    await render();
    await click(pickButtons()[0]!);
    const c = await connect();
    c.ch.port2.postMessage({ wtt: "editor", v: 1, nonce: nonceOf(String(vi.mocked(window.open).mock.calls[0]![0])), type: "closing", reason: "unload" });
    await settle();
    await act(async () => vi.advanceTimersByTime(15_000));
    expect(host!.textContent).toContain("ページの窓とのつながりが切れました。");
    await click([...host!.querySelectorAll("button")].find((b) => b.textContent === "開き直す")!);
    expect(window.open).toHaveBeenCalledTimes(2);
  });

  it("while waiting for the reloaded page, says so instead of asking to choose", async () => {
    await render();
    await click(pickButtons()[0]!);
    const c = await connect();
    expect(host!.textContent).toContain("ページの窓で要素をクリックして選び");
    c.ch.port2.postMessage({ wtt: "editor", v: 1, nonce: nonceOf(String(vi.mocked(window.open).mock.calls[0]![0])), type: "closing", reason: "unload" });
    await settle();
    const card = cardOf("c1");
    expect(card.querySelector('[role="status"]')?.textContent).toBe("ページの窓の読み直しを待っています");
    expect(card.textContent).not.toContain("ページの窓で要素をクリックして選び");
    expect(card.querySelector('[role="alert"]')).toBeNull();
  });

  it("a liveness gap while the window is open is a quiet note (no alert); pressing again tries the same port, and with no reply the next press reopens", async () => {
    await render();
    await click(pickButtons()[0]!);
    const c = await connect();
    await act(async () => vi.advanceTimersByTime(13_000));
    const card = cardOf("c1");
    const status = () => card.querySelector('[role="status"]')?.textContent;
    expect(status()).toBe("ページの窓が裏にある間は、つながりを確かめられません。ページの窓に切り替えると、つながりを確かめ直します。");
    expect(card.querySelector('[role="alert"]')).toBeNull();
    expect(card.textContent).not.toContain("つながりが切れました");
    await click(pickButtons()[0]!);
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(wins[0]!.focus).toHaveBeenCalled();
    expect(c.got.filter((m) => m.type === "init")).toHaveLength(2);
    // 返事を待つ間(窓が前に出るとは言わない)
    expect(status()).toBe("ページの窓の返事を待っています。ページの窓に切り替えると、早く確かめられます。");
    expect(card.querySelector('[role="alert"]')).toBeNull();
    // 3 秒返事が無い: 赤くない 1 行。窓は開かない
    await act(async () => vi.advanceTimersByTime(3_000));
    expect(status()).toBe("ページの窓から返事がありません。もう一度押すと開き直します。");
    expect(card.querySelector('[role="alert"]')).toBeNull();
    expect(window.open).toHaveBeenCalledTimes(1);
    // 次に押すと、押した操作の中で開き直す
    await click(pickButtons()[0]!);
    expect(window.open).toHaveBeenCalledTimes(2);
  });
});

describe("つなぎの持ち方(実験の編集画面に 1 つ)", () => {
  const twoVariants = () => [variant("a", [text("c1", "#a")]), variant("b", [text("c1", "#b"), text("c2")])];

  it("switching to another pattern with the same change id does not write into that card", async () => {
    await render({ variants: twoVariants(), selected: "a" });
    await click(pickButtons()[0]!);
    const c = await connect();
    act(() => ctl.setSelected("b"));
    await c.sendPicked("#picked");
    expect(selectorOf("b", "c1")).toBe("#b");
    expect(selectorOf("a", "c1")).toBe("#picked");
  });

  it("editing another field while picking is not rolled back", async () => {
    await render({ variants: twoVariants(), selected: "b" });
    await click(pickButtons()[0]!);
    const c = await connect();
    act(() => ctl.setVariants((vs) => vs.map((v) => (v.id === "b" ? { ...v, changes: v.changes.map((x) => (x.id === "c2" ? { ...x, selector: "#typed" } : x.id === "c1" ? { ...x, payload: { text: "新しい文" } } : x)) } : v))));
    await c.sendPicked("#picked");
    expect(selectorOf("b", "c1")).toBe("#picked");
    expect(selectorOf("b", "c2")).toBe("#typed");
    expect(ctl.variants.find((v) => v.id === "b")!.changes[0]!.payload).toEqual({ text: "新しい文" });
  });

  it("a deleted card is not revived", async () => {
    await render({ variants: twoVariants(), selected: "b" });
    await click(pickButtons()[0]!);
    const c = await connect();
    const before = ctl.variants.map((v) => ({ ...v, changes: v.changes.filter((x) => !(v.id === "b" && x.id === "c1")) }));
    act(() => ctl.setVariants(() => before));
    await c.sendPicked("#picked");
    expect(ctl.variants).toEqual(before);
  });

  it("nothing changes while saving or after the experience is archived", async () => {
    await render({ variants: twoVariants(), selected: "b" });
    await click(pickButtons()[0]!);
    const c = await connect();
    const before = ctl.variants;
    // 保存中・終了した(どちらも編集できない状態)
    act(() => ctl.setBlocked("saving"));
    await c.sendPicked("#picked");
    expect(ctl.variants).toBe(before);
    // 捨てたことを押したカードに 1 行出す(理由は短く)
    const card = () => cardOf("c1");
    expect(card().textContent).toContain("ページから届いたセレクタを受け取れませんでした(保存中のため)。もう一度『要素を選ぶ』を押してください");
    expect(cardOf("c2").textContent).not.toContain("受け取れませんでした");
    act(() => ctl.setBlocked("archived"));
    await c.sendPicked("#picked2");
    expect(ctl.variants).toBe(before);
    expect(card().textContent).toContain("ページから届いたセレクタを受け取れませんでした(終了したエクスペリエンスは編集できないため)");
    act(() => ctl.setBlocked(null));
    await c.sendPicked("#again");
    expect(selectorOf("b", "c1")).toBe("#again");
    // 受け取れたら消える
    expect(card().textContent).not.toContain("受け取れませんでした");
  });

  it("a dropped notice is cleared by the next press", async () => {
    await render({ variants: twoVariants(), selected: "b" });
    await click(pickButtons()[0]!);
    const c = await connect();
    act(() => ctl.setBlocked("saving"));
    await c.sendPicked("#picked");
    expect(cardOf("c1").textContent).toContain("受け取れませんでした");
    act(() => ctl.setBlocked(null));
    await click(pickButtons()[0]!);
    expect(cardOf("c1").textContent).not.toContain("受け取れませんでした");
  });

  it("a picked sent for the previous card shows the notice on that card, not on the new one", async () => {
    await render({ variants: twoVariants(), selected: "b" });
    await click(pickButtons()[0]!);
    const c = await connect();
    const first = c.forChange();
    await click(pickButtons()[1]!);
    await settle();
    await c.sendPicked("#old", 1, first);
    expect(selectorOf("b", "c1")).toBe("#b");
    expect(cardOf("c1").textContent).toContain("ページから届いたセレクタを受け取れませんでした(別のカードで『要素を選ぶ』を押したため)。もう一度『要素を選ぶ』を押してください");
    expect(cardOf("c2").textContent).not.toContain("受け取れませんでした");
  });

  it("a picked for a card switched to CSS shows the notice on that card", async () => {
    await render({ variants: twoVariants(), selected: "b" });
    await click(pickButtons()[0]!);
    const c = await connect();
    act(() => ctl.setVariants((vs) => vs.map((v) => (v.id === "b" ? { ...v, changes: v.changes.map((x) => (x.id === "c1" ? { id: "c1", type: "CSS", payload: { css: "" } } : x)) } : v))));
    await c.sendPicked("#picked");
    expect(cardOf("c1").textContent).toContain("ページから届いたセレクタを受け取れませんでした(CSS の変更はセレクタを使わないため)");
  });

  it("switching the card to CSS while waiting leaves the draft unchanged", async () => {
    await render({ variants: twoVariants(), selected: "b" });
    await click(pickButtons()[0]!);
    const c = await connect();
    // CSS に切り替えても id は同じ
    act(() => ctl.setVariants((vs) => vs.map((v) => (v.id === "b" ? { ...v, changes: v.changes.map((x) => (x.id === "c1" ? { id: "c1", type: "CSS", payload: { css: "" } } : x)) } : v))));
    const afterCss = ctl.variants;
    await c.sendPicked("#picked");
    expect(ctl.variants).toBe(afterCss);
  });

  // オリジナルに切り替えても、変更は下書きに残して隠すだけ(VariantEditor)。隠れた変更にセレクタを入れない
  it("a picked for a card whose pattern became the original changes nothing", async () => {
    await render({ variants: twoVariants(), selected: "a" });
    await click(pickButtons()[0]!);
    const c = await connect();
    act(() => ctl.setVariants((vs) => vs.map((v) => (v.id === "a" ? { ...v, original: true } : v))));
    const after = ctl.variants;
    await c.sendPicked("#picked");
    expect(ctl.variants).toBe(after);
  });

  it("pressing on another card right after connecting reuses the window and retargets", async () => {
    await render({ variants: twoVariants(), selected: "b" });
    await click(pickButtons()[0]!);
    const c = await connect();
    const first = c.forChange();
    await click(pickButtons()[1]!);
    await settle();
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(c.got.filter((m) => m.type === "init")).toHaveLength(2);
    // 前の対象の値で届いた picked は捨てる
    await c.sendPicked("#old", 1, first);
    expect(selectorOf("b", "c1")).toBe("#b");
    await c.sendPicked("#new");
    expect(selectorOf("b", "c2")).toBe("#new");
  });
});

// 本物の編集画面(ExperimentEditor)を通す: 対象 URL から開くページを決め、受け取りを下書きに入れ、アーカイブ済みでは入れない
describe("ExperimentEditor に組み込んだ形", () => {
  const exp = (status: Experiment["status"]): Experiment => ({
    id: "e1", siteId: "site1", name: "見出し", kind: "single", status, publishedStatus: null,
    urlMatch: { include: [{ page: { part: "path", op: "equals", value: "/lp" } }] }, targeting: null,
    trafficPercentage: 100, persistAssignment: false, analytics: null, description: "",
    createdBy: "u", updatedBy: "u", createdAt: 1, updatedAt: 2, unpublished: true, runId: null,
    variants: [variant("v1", [text("c1")])],
  });
  const realSite = { ...site, domain: "shop.example", retentionDays: 90, timezone: "Asia/Tokyo", analytics: DEFAULT_ANALYTICS } as unknown as Site;
  const editor = (status: Experiment["status"]) => (
    <ExperimentEditor site={realSite} experiment={exp(status)} goals={[]} audiences={[]} role="editor" imageMode="off" initialTab="variants" initialVariant="v1" wid="w" initialPlan={null} recording={false} resultsStore={false} />
  );
  const selectorInput = () => host!.querySelector<HTMLInputElement>('[data-testid="change-TEXT"] input[maxlength="500"]')!;

  async function mountEditor() {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(editor("draft")));
  }

  it("opens the page derived from the target URL and writes the picked selector into the draft", async () => {
    await mountEditor();
    await click(pickButtons()[0]!);
    expect(String(vi.mocked(window.open).mock.calls[0]![0])).toMatch(/^https:\/\/shop\.example\/lp#__ab_preview=~edit\.[A-Za-z0-9_-]{22}$/);
    expect(leavePromptKind(getSnapshot())).toBe("editorWindow");
    const c = await connect();
    await c.sendPicked("#hero", 1);
    expect(selectorInput().value).toBe("#hero");
    // 下書きが変わったので、離れる前の確かめは未保存の文言になる
    expect(leavePromptKind(getSnapshot())).toBe("unsaved");
  });

  it("does not write into an archived experience", async () => {
    await mountEditor();
    await click(pickButtons()[0]!);
    const c = await connect();
    await act(async () => root!.render(editor("archived")));
    await c.sendPicked("#hero", 1);
    expect(selectorInput().value).toBe("");
    expect(host!.querySelector('[data-testid="pick-dropped"]')?.textContent).toContain("終了したエクスペリエンスは編集できないため");
  });
});
