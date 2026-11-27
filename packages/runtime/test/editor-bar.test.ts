import { Window as HappyWindow } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountBar, type Bar } from "../src/editor/bar";
import { createPicker } from "../src/editor/picker";
import { countMatches, selectorFor } from "../src/editor/selector";

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));
const html = (s: string): void => {
  document.body.innerHTML = s;
};
const $ = (q: string): HTMLElement => document.querySelector(q) as HTMLElement;
const btn = (bar: Bar, label: string): HTMLButtonElement | undefined =>
  Array.from(bar.root.querySelectorAll("button")).find((b) => b.textContent === label);
const field = (bar: Bar): HTMLInputElement => bar.root.querySelector("input") as HTMLInputElement;
const countText = (bar: Bar): string => (bar.root.querySelector(".count") as HTMLElement).textContent || "";
/** 帯の中の見えている文字(hidden の要素の中は除く) */
const shadowText = (bar: Bar): string => {
  const out: string[] = [];
  const walk = document.createTreeWalker(bar.root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    let shown = true;
    for (let p = n.parentElement; p; p = p.parentElement) if ((p as HTMLElement).hidden || p.tagName === "STYLE") shown = false;
    if (shown) out.push(n.textContent || "");
  }
  return out.join("\n");
};
/** 人の操作に見せるため isTrusted を立てる(happy-dom は isTrusted を持たない。false でページのスクリプトの el.click() 相当) */
const fire = (el: EventTarget, type: string, trusted = true): Event => {
  const e = type === "submit" ? new Event(type, { bubbles: true, cancelable: true, composed: true }) : new MouseEvent(type, { bubbles: true, cancelable: true, composed: true });
  Object.defineProperty(e, "isTrusted", { value: trusted });
  el.dispatchEvent(e);
  return e;
};
const edit = (bar: Bar, v: string): void => {
  const f = field(bar);
  f.value = v;
  f.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
};
const key = (target: EventTarget, k: string, init: KeyboardEventInit = {}): KeyboardEvent => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, composed: true, ...init });
  target.dispatchEvent(e);
  return e;
};
/** フォーカスのある要素で押す(閉じた Shadow の中なら host に届く形) */
const keyAtFocus = (k: string, init?: KeyboardEventInit): KeyboardEvent => key(document.activeElement || document.body, k, init);

type Sent = { selector: string; count: number; mode: "one" | "many" };
let bar: Bar | null = null;
const pickers: Array<{ destroy(): void }> = [];
const open = (connected: boolean) => {
  bar = mountBar(document);
  const sent: Sent[] = [];
  const onClose = vi.fn();
  const picker = createPicker(bar, document, { connected, onSend: (p) => sent.push(p), onClose });
  pickers.push(picker);
  return { bar, picker, sent, onClose };
};

beforeEach(() => {
  document.head.textContent = "";
});
afterEach(() => {
  pickers.splice(0).forEach((p) => p.destroy()); // window の capture の掛け方を外す
  bar?.destroy();
  bar = null;
  document.querySelectorAll("wtt-editor").forEach((e) => e.remove());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("mountBar", () => {
  it("picker_host_does_not_change_body_child_indices", async () => {
    html(
      `<div class="a"><p>1</p><p>2</p></div><div><span>x</span><p>3</p></div><section><div><i></i><i></i></div></section>` +
        `<p class="lead">4</p><div id="last"><ul><li>a</li><li>b</li><li>c</li></ul></div><span>tail</span>`,
    );
    const handWritten = [
      "body > div:nth-of-type(1)",
      "body > div:nth-of-type(2)",
      "body > div:nth-of-type(3)",
      "body > p:nth-of-type(1)",
      "body > span:nth-of-type(1)",
      "body > section:nth-of-type(1) > div > i:nth-of-type(2)",
      "div:nth-of-type(2) > p:nth-of-type(1)",
      "div:nth-of-type(1) > p:nth-of-type(2)",
      "body > :nth-of-type(1)",
      "#last li:nth-of-type(3)",
      "html > body",
      "section > div > i:nth-of-type(1)",
    ];
    const els = Array.from(document.body.querySelectorAll("*"));
    // selectorFor が作るものを重ならない分だけ足して 20 例にする
    const generated = els.map((e) => selectorFor(e, document, { mode: "one" }).selector).filter((g) => handWritten.indexOf(g) < 0);
    const all = handWritten.concat(generated.filter((g, i) => generated.indexOf(g) === i).slice(0, 20 - handWritten.length));
    expect(new Set(all).size).toBe(20);
    const before = all.map((s) => Array.from(document.querySelectorAll(s)));
    before.forEach((els, i) => expect(els.length, all[i]).toBeGreaterThan(0));
    const htmlKids = countMatches("html > *", document);
    const check = (): void => {
      all.forEach((s, i) => expect(Array.from(document.querySelectorAll(s)), s).toEqual(before[i]));
      expect(countMatches(`wtt-editor`, document)).toBe(0); // selector.ts の数えない要素と同じタグ名
      expect(countMatches("html > *", document)).toBe(htmlKids);
    };

    const b = (bar = mountBar(document));
    expect(b.host.tagName).toBe("WTT-EDITOR");
    expect(b.host.parentNode).toBe(document.documentElement);
    expect(b.host.nextSibling).toBe(document.body);
    expect(document.body.contains(b.host)).toBe(false);
    check();
    b.setPosition("bottom");
    check();
    b.host.remove();
    await tick();
    expect(b.host.nextSibling).toBe(document.body);
    check();
  });

  it("uses a closed shadow root with the host styles", () => {
    const b = (bar = mountBar(document));
    expect(b.host.shadowRoot).toBeNull(); // 閉じた Shadow
    const css = (b.root as ShadowRoot & { adoptedStyleSheets: CSSStyleSheet[] }).adoptedStyleSheets
      .map((s) => Array.from(s.cssRules).map((r) => r.cssText).join(""))
      .join("");
    expect(css).toMatch(/all: initial/);
    expect(css).toMatch(/position: sticky/);
    expect(css).toMatch(/z-index: 2147483647/);
    expect(b.root.querySelector("style")).toBeNull(); // adoptedStyleSheets がある環境ではインラインの style を作らない
  });

  it("falls back to a <style> in the shadow root when constructable stylesheets are missing", () => {
    const win = document.defaultView as unknown as { CSSStyleSheet?: unknown };
    const saved = win.CSSStyleSheet;
    win.CSSStyleSheet = undefined;
    try {
      const b = (bar = mountBar(document));
      expect(b.root.querySelector("style")!.textContent).toMatch(/all: initial/);
      b.setPosition("bottom");
      expect(Array.from(b.root.querySelectorAll("style")).map((s) => s.textContent).join("")).toMatch(/position: fixed/);
    } finally {
      win.CSSStyleSheet = saved;
    }
  });

  it("puts the host back up to 3 times when the page removes it, and not after destroy", async () => {
    const b = (bar = mountBar(document));
    for (let i = 0; i < 3; i++) {
      b.host.remove();
      await tick();
      expect(b.host.isConnected).toBe(true);
    }
    b.host.remove();
    await tick();
    expect(b.host.isConnected).toBe(false);

    const c = (bar = mountBar(document));
    c.destroy();
    await tick();
    expect(c.host.isConnected).toBe(false);
  });
});

describe("createPicker", () => {
  it("blocks clicks outside the bar while picking, releases after a pick and re-blocks on 選び直す", () => {
    html(`<form><a href="#x" id="go">go</a><button id="b">b</button></form>`);
    const { bar } = open(false);
    const seen: string[] = [];
    for (const t of ["click", "mousedown", "pointerdown", "submit", "auxclick"]) document.body.addEventListener(t, () => seen.push(t));
    const go = $("#go");
    for (const t of ["mousedown", "pointerdown", "auxclick"]) expect(fire(go, t).defaultPrevented, t).toBe(true);
    expect(fire($("form"), "submit").defaultPrevented).toBe(true);
    expect(seen).toEqual([]);

    // クリックで選ぶ: そのクリックも止め、選ぶモードを止める
    expect(fire(go, "click").defaultPrevented).toBe(true);
    expect(seen).toEqual([]);
    expect(field(bar).value).toBe("#go");
    expect(countText(bar)).toBe("このページで 1 件に当たります");

    // 選んだ後は帯の外のクリックを止めない
    expect(fire(go, "click").defaultPrevented).toBe(false);
    expect(fire(go, "mousedown").defaultPrevented).toBe(false);
    expect(seen).toEqual(["click", "mousedown"]);
    expect(field(bar).value).toBe("#go");

    // 選び直す → また止める
    btn(bar, "選び直す")!.click();
    seen.length = 0;
    expect(fire($("#b"), "click").defaultPrevented).toBe(true);
    expect(seen).toEqual([]);
    expect(field(bar).value).toBe("#b");
  });

  it("clicks and typing inside the bar are not picks", () => {
    html(`<p id="t">t</p>`);
    const { bar } = open(false);
    const f = field(bar);
    fire(f, "mousedown");
    fire(f, "click");
    edit(bar, "#t");
    btn(bar, "コピー")!.click();
    btn(bar, "下へ移す")!.click();
    expect(f.value).toBe("#t"); // 欄の値は選んだ結果で上書きされない
    // まだ選ぶモードのまま(帯の中の操作で止まらない)
    expect(fire($("#t"), "click").defaultPrevented).toBe(true);
  });

  it("shows no send button and the not-connected text until setConnected(true), in both directions", () => {
    html(`<p id="t">t</p>`);
    const { bar, picker, sent } = open(false);
    const visibleSend = (): boolean => {
      const s = btn(bar, "管理画面に送る");
      return !!s && !s.hidden;
    };
    expect(visibleSend()).toBe(false);
    expect(shadowText(bar)).toContain("管理画面とはつながっていません");
    fire($("#t"), "click");
    expect(btn(bar, "コピー")!.hidden).toBe(false);

    picker.setConnected(true, "c1");
    expect(visibleSend()).toBe(true);
    expect(shadowText(bar)).not.toContain("管理画面とはつながっていません");
    expect(field(bar).value).toBe("#t"); // 選んだものは残る
    expect(fire($("#t"), "click").defaultPrevented).toBe(false); // 選ぶモードは変えない
    btn(bar, "管理画面に送る")!.click();
    expect(sent).toEqual([{ selector: "#t", count: 1, mode: "one" }]);

    picker.setConnected(false);
    expect(visibleSend()).toBe(false);
    expect(shadowText(bar)).toContain("管理画面とはつながっていません");
  });

  it("recounts a hand-edited selector and sends and copies the field value", async () => {
    const longId = "a".repeat(499);
    html(`<div id="a.b"></div><p>1</p><p>2</p><p>3</p><span id="${longId}"></span><span id="${longId}a"></span>`);
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { bar, picker, sent } = open(true);
    picker.setConnected(true, "c1");
    const send = (): HTMLButtonElement => btn(bar, "管理画面に送る")!;

    // CSS.escape が要る名前
    edit(bar, "#a\\.b");
    expect(countText(bar)).toBe("このページで 1 件に当たります");
    expect(send().disabled).toBe(false);
    send().click();
    expect(sent.pop()).toEqual({ selector: "#a\\.b", count: 1, mode: "one" });

    // 複数の一致
    edit(bar, "p");
    expect(countText(bar)).toBe("このページで 3 件に当たります(すべてに変更がかかります)");
    send().click();
    expect(sent.pop()).toEqual({ selector: "p", count: 3, mode: "one" });

    // 正しく 0 件(送れる。管理画面の側で警告する)
    edit(bar, ".nothing");
    expect(countText(bar)).toBe("このページで 0 件(どこにも当たりません)");
    expect(send().disabled).toBe(false);

    // 書き方の誤り(0 件と別の文言・送れない)
    edit(bar, "div[");
    expect(countText(bar)).toBe("セレクタの書き方が正しくありません");
    expect(send().disabled).toBe(true);
    send().click();
    expect(sent).toEqual([]);

    // 空
    edit(bar, "");
    expect(send().disabled).toBe(true);

    // 500 字の境目
    edit(bar, "#" + longId);
    expect(field(bar).value).toHaveLength(500);
    expect(countText(bar)).toBe("このページで 1 件に当たります");
    expect(send().disabled).toBe(false);
    edit(bar, "#" + longId + "a");
    expect(field(bar).value).toHaveLength(501);
    expect(send().disabled).toBe(true);
    expect(shadowText(bar)).toContain("500 字");

    // コピーは欄の今の値(書き方の誤りでもコピーはできる)
    edit(bar, "p:not(");
    btn(bar, "コピー")!.click();
    await tick();
    expect(writeText).toHaveBeenLastCalledWith("p:not(");
    edit(bar, "p");
    btn(bar, "コピー")!.click();
    expect(writeText).toHaveBeenLastCalledWith("p");
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("shows how the selector was chosen and which names were skipped", () => {
    html(`<div class="css-1x2y3z card"></div><div></div>`);
    const { bar } = open(false);
    fire($(".card"), "click");
    expect(field(bar).value).toBe("div.card");
    const text = shadowText(bar);
    expect(text).toContain("タグ名と class で 1 件に絞れた");
    expect(text).toContain("css-1x2y3z");
  });

  it("selects the parent with the button and ↑, stopping at body; ↑ in the field does nothing", () => {
    html(`<section id="s"><div class="in"><b id="leaf">x</b></div></section>`);
    const { bar } = open(false);
    fire($("#leaf"), "click");
    expect(field(bar).value).toBe("#leaf");
    expect(document.activeElement).toBe(bar.host); // 選んだらフォーカスを帯へ(↑・Esc がすぐ効く)
    btn(bar, "親の要素を選ぶ")!.click();
    expect(field(bar).value).toBe("div.in");
    expect(keyAtFocus("ArrowUp").defaultPrevented).toBe(true);
    expect(field(bar).value).toBe("#s");
    field(bar).focus();
    expect(key(field(bar), "ArrowUp").defaultPrevented).toBe(false); // 欄の中のキャレットの移動
    expect(field(bar).value).toBe("#s");
    btn(bar, "親の要素を選ぶ")!.focus();
    keyAtFocus("ArrowUp");
    expect(field(bar).value).toBe("html > body"); // body で止まる
    keyAtFocus("ArrowUp");
    expect(field(bar).value).toBe("html > body");
  });

  it("leaves keys to the page once picking stopped and focus is outside the bar, and ignores IME and modifiers", async () => {
    html(`<section id="s"><b id="leaf">x</b></section><input id="q"><div role="listbox" tabindex="0" id="lb"></div>`);
    const { bar, onClose } = open(false);
    // 選んでいる間でも、変換中の Esc と修飾キー付きは素通し
    expect(keyAtFocus("Escape", { isComposing: true }).defaultPrevented).toBe(false);
    expect(keyAtFocus("Escape", { metaKey: true }).defaultPrevented).toBe(false);
    expect(bar.host.isConnected).toBe(true);
    fire($("#leaf"), "click");
    expect(keyAtFocus("ArrowUp", { metaKey: true }).defaultPrevented).toBe(false); // Cmd+↑
    expect(keyAtFocus("ArrowUp", { shiftKey: true }).defaultPrevented).toBe(false);
    expect(field(bar).value).toBe("#leaf");
    // ページの入力欄・自作の部品・body(スクロール)にフォーカスがあれば、↑ も Esc もページのもの
    for (const target of [$("#q"), $("#lb")]) {
      target.focus();
      expect(document.activeElement).toBe(target);
      expect(key(target, "ArrowUp").defaultPrevented).toBe(false);
      expect(key(target, "Escape").defaultPrevented).toBe(false);
    }
    ($("#lb") as HTMLElement).blur();
    expect(key(document.body, "ArrowUp").defaultPrevented).toBe(false);
    expect(key(document.body, "Escape").defaultPrevented).toBe(false);
    expect(field(bar).value).toBe("#leaf"); // 欄は上書きされない
    await tick();
    expect(bar.host.isConnected).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    // 選び直すと、また Esc で閉じられる
    btn(bar, "選び直す")!.click();
    $("#q").focus();
    expect(key($("#q"), "Escape").defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("blocks but does not pick on clicks made by page scripts (untrusted)", () => {
    html(`<a id="go" href="#x">go</a><p id="t">t</p>`);
    const { bar } = open(false);
    const seen = vi.fn();
    document.body.addEventListener("click", seen);
    expect(fire($("#go"), "click", false).defaultPrevented).toBe(true); // タイマーやタグの el.click()
    expect(seen).not.toHaveBeenCalled();
    expect(field(bar).value).toBe("");
    // 選ぶモードのまま: 人のクリックで選べる
    fire($("#t"), "click");
    expect(field(bar).value).toBe("#t");
  });

  it("closes once when the bar is lost after the reinsert limit", async () => {
    html(`<a id="go" href="#x">go</a>`);
    const { bar, onClose } = open(false);
    for (let i = 0; i < 4; i++) {
      bar.host.remove();
      await tick();
    }
    expect(bar.host.isConnected).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(fire($("#go"), "click").defaultPrevented).toBe(false); // ページへの掛け方が残らない
    expect(key(document.body, "Escape").defaultPrevented).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("閉じる and Esc remove the bar, stop blocking and call onClose once", async () => {
    html(`<a id="go" href="#x">go</a>`);
    const first = open(false);
    btn(first.bar, "閉じる")!.click();
    await tick();
    expect(first.bar.host.isConnected).toBe(false);
    expect(first.onClose).toHaveBeenCalledTimes(1);
    expect(fire($("#go"), "click").defaultPrevented).toBe(false);
    first.picker.setConnected(true, "c1"); // 後から呼ばれても何もしない
    first.picker.destroy();
    expect(first.onClose).toHaveBeenCalledTimes(1);

    const second = open(true);
    fire($("#go"), "click");
    field(second.bar).focus();
    key(field(second.bar), "Escape"); // 選んだ後でも、欄の中からなら閉じる
    await tick();
    expect(second.bar.host.isConnected).toBe(false);
    expect(second.onClose).toHaveBeenCalledTimes(1);
    expect(fire($("#go"), "click").defaultPrevented).toBe(false);
    key(document.body, "Escape");
    expect(second.onClose).toHaveBeenCalledTimes(1);
  });

  it("toggles 下へ移す / 上へ戻す", () => {
    const { bar } = open(false);
    const spy = vi.spyOn(bar, "setPosition");
    btn(bar, "下へ移す")!.click();
    expect(spy).toHaveBeenLastCalledWith("bottom");
    btn(bar, "上へ戻す")!.click();
    expect(spy).toHaveBeenLastCalledWith("top");
    expect(btn(bar, "下へ移す")).toBeDefined();
  });

  it("dotted frames for 同じ種類をまとめて選ぶ follow the elements after scroll and resize", async () => {
    html(`<ul class="list"><li class="item">1</li><li class="item">2</li><li class="item">3</li></ul>`);
    const items = Array.from(document.querySelectorAll("li"));
    let dy = 0;
    items.forEach((el, i) => {
      el.getBoundingClientRect = () => ({ x: 10, y: 100 + i * 50 - dy, left: 10, top: 100 + i * 50 - dy, width: 200, height: 40, right: 210, bottom: 140 + i * 50 - dy, toJSON() {} }) as DOMRect;
    });
    const { bar, sent } = open(true); // 作るときの connected: true だけで送るボタンが出る
    expect(btn(bar, "管理画面に送る")!.hidden).toBe(false);
    fire(items[1]!, "click");
    expect(countText(bar)).toBe("このページで 1 件に当たります");
    btn(bar, "同じ種類をまとめて選ぶ")!.click();
    expect(field(bar).value).toBe("body > ul.list > li.item");
    expect(countText(bar)).toBe("このページで 3 件に当たります(すべてに変更がかかります)");
    const boxes = (): HTMLElement[] => Array.from(bar.root.querySelectorAll<HTMLElement>(".box")).filter((b) => b.style.display !== "none");
    expect(boxes()).toHaveLength(3);
    expect(boxes().every((b) => b.classList.contains("many"))).toBe(true);
    expect(boxes().map((b) => b.style.top)).toEqual(["100px", "150px", "200px"]);

    dy = 30;
    window.dispatchEvent(new Event("scroll"));
    await frame();
    expect(boxes().map((b) => b.style.top)).toEqual(["70px", "120px", "170px"]);

    dy = 60;
    items.forEach((el) => {
      const old = el.getBoundingClientRect;
      el.getBoundingClientRect = () => ({ ...old(), width: 120 }) as DOMRect;
    });
    window.dispatchEvent(new Event("resize"));
    await frame();
    expect(boxes().map((b) => b.style.top)).toEqual(["40px", "90px", "140px"]);
    expect(boxes().map((b) => b.style.width)).toEqual(["120px", "120px", "120px"]);

    // 下へ移す / 上へ戻すでページがずれても、scroll・resize を待たずに付いていく
    dy = 0;
    btn(bar, "下へ移す")!.click();
    expect(boxes().map((b) => b.style.top)).toEqual(["100px", "150px", "200px"]);

    btn(bar, "管理画面に送る")!.click();
    expect(sent).toEqual([{ selector: "body > ul.list > li.item", count: 3, mode: "many" }]);
  });

  it("never adds attributes to page elements (hover, pick, many, parent, close)", async () => {
    html(`<main class="m"><ul><li class="i">1</li><li class="i">2</li></ul><a href="#z" id="z">z</a></main>`);
    const snap = (): string => document.head.outerHTML + document.body.outerHTML + Array.from(document.documentElement.attributes).map((a) => a.name).join();
    const before = snap();
    const { bar } = open(true);
    fire($("li"), "mouseover");
    await frame(); // ホバーの枠は次の描画の前にまとめて動かす
    expect(Array.from(bar.root.querySelectorAll<HTMLElement>(".hover")).some((h) => h.style.display !== "none")).toBe(true);
    fire($("li"), "click");
    btn(bar, "同じ種類をまとめて選ぶ")!.click();
    btn(bar, "親の要素を選ぶ")!.click();
    btn(bar, "選び直す")!.click();
    fire($("#z"), "mouseover");
    expect(snap()).toBe(before);
    btn(bar, "閉じる")!.click();
    await tick();
    expect(snap()).toBe(before);
  });

  it("renders with DOM creation and textContent only (no innerHTML / insertAdjacentHTML / outerHTML)", () => {
    html(`<ul><li class="i">1</li><li class="i">2</li></ul>`);
    const calls: string[] = [];
    const undo: Array<() => void> = [];
    const watch = (proto: object, name: string, kind: "set" | "value"): void => {
      const d = Object.getOwnPropertyDescriptor(proto, name);
      if (!d) throw new Error(`${name} is not defined on this prototype`);
      const wrapped: PropertyDescriptor =
        kind === "set"
          ? { ...d, set(v: string) { calls.push(name); d.set!.call(this, v); } }
          : { ...d, value(...a: unknown[]) { calls.push(name); return (d.value as (...x: unknown[]) => unknown).apply(this, a); } };
      Object.defineProperty(proto, name, wrapped);
      undo.push(() => Object.defineProperty(proto, name, d));
    };
    watch(Element.prototype, "innerHTML", "set");
    watch(ShadowRoot.prototype, "innerHTML", "set");
    watch(Element.prototype, "insertAdjacentHTML", "value");
    watch(Element.prototype, "outerHTML", "set");
    try {
      // 見張りが効いていることを先に確かめる
      const scratch = document.createElement("div");
      scratch.innerHTML = "<i></i>";
      scratch.attachShadow({ mode: "open" }).innerHTML = "<i></i>";
      scratch.insertAdjacentHTML("beforeend", "<b></b>");
      document.body.appendChild(scratch);
      scratch.outerHTML = "<span></span>";
      expect(calls).toEqual(["innerHTML", "innerHTML", "insertAdjacentHTML", "outerHTML"]);
      calls.length = 0;

      const { bar, picker } = open(false);
      fire($("li"), "mouseover");
      fire($("li"), "click");
      btn(bar, "同じ種類をまとめて選ぶ")!.click();
      edit(bar, "div[");
      edit(bar, "li");
      picker.setConnected(true, "c1");
      btn(bar, "管理画面に送る")!.click();
      btn(bar, "下へ移す")!.click();
      btn(bar, "選び直す")!.click();
      picker.setConnected(false);
      btn(bar, "閉じる")!.click();
      expect(calls).toEqual([]);
    } finally {
      undo.reverse().forEach((f) => f());
    }
  });
  it("shows the admin origin it sends to while connected (textContent only) and hides it when disconnected", () => {
    html(`<p id="t">t</p>`);
    const { bar, picker } = open(false);
    expect(shadowText(bar)).not.toContain("送り先");
    picker.setConnected(true, "c1", "https://admin.example");
    expect(shadowText(bar)).toContain("送り先: https://admin.example");
    expect(shadowText(bar)).not.toContain("管理画面とはつながっていません");
    // origin の文字は HTML として読まない
    picker.setConnected(true, "c1", "https://<b>x</b>.example");
    expect(bar.root.querySelector("b")).toBeNull();
    expect(shadowText(bar)).toContain("送り先: https://<b>x</b>.example");
    picker.setConnected(false);
    expect(shadowText(bar)).not.toContain("送り先");
    expect(shadowText(bar)).toContain("管理画面とはつながっていません");
    // origin を渡さずにつながったときは送り先の行を出さない
    picker.setConnected(true, "c1");
    expect(shadowText(bar)).not.toContain("送り先");
  });

  it("searches the document once per input, draws frames from the same result, and tells when frames are capped at 100", async () => {
    html(Array.from({ length: 250 }, (_, i) => `<p>${i}</p>`).join(""));
    const { bar } = open(false);
    const qsa = vi.spyOn(document, "querySelectorAll");
    edit(bar, "p");
    expect(qsa).toHaveBeenCalledTimes(1);
    expect(countText(bar)).toBe("このページで 250 件に当たります(すべてに変更がかかります)");
    expect(shadowText(bar)).toContain("枠は先頭 100 件だけに出しています");
    await frame();
    const shown = Array.from(bar.root.querySelectorAll<HTMLElement>(".box:not(.hover)")).filter((b) => b.style.display === "block");
    expect(shown).toHaveLength(100);
    expect(qsa).toHaveBeenCalledTimes(1); // 枠を描くときに検索し直さない
    edit(bar, "p:first-child");
    expect(qsa).toHaveBeenCalledTimes(2);
    expect(shadowText(bar)).not.toContain("枠は先頭 100 件だけに出しています");
  });

  it("coalesces input and hover redraws into the next frame and reads all positions before writing any", async () => {
    html(`<ul><li>1</li><li>2</li><li>3</li></ul>`);
    const items = Array.from(document.querySelectorAll("li"));
    const reads: number[] = [];
    let firstTopAtLastRead: string | undefined;
    const { bar } = open(false);
    const firstBox = (): HTMLElement => bar.root.querySelectorAll<HTMLElement>(".box:not(.hover)")[0]!;
    items.forEach((el, i) => {
      el.getBoundingClientRect = () => {
        reads.push(i);
        if (i === items.length - 1 && bar.root.querySelectorAll(".box:not(.hover)").length) firstTopAtLastRead = firstBox().style.top;
        return { x: 0, y: 10 * (i + 1), left: 0, top: 10 * (i + 1), width: 50, height: 5, right: 50, bottom: 10 * (i + 1) + 5, toJSON() {} } as DOMRect;
      };
    });
    // 入力を続けて 3 回: その場では位置を読まず、次の描画で 1 回だけ描く
    edit(bar, "li");
    edit(bar, "ul > li");
    edit(bar, "li");
    expect(reads).toEqual([]);
    await frame();
    expect(reads).toEqual([0, 1, 2]);
    expect(firstBox().style.top).toBe("10px");
    // 2 回目の描画: 最後の要素の位置を読む時点で、1 つ目の枠はまだ書き換えていない(読んでから書く)
    items[0]!.getBoundingClientRect = () => {
      reads.push(0);
      return { x: 0, y: 99, left: 0, top: 99, width: 50, height: 5, right: 50, bottom: 104, toJSON() {} } as DOMRect;
    };
    reads.length = 0;
    edit(bar, "li");
    await frame();
    expect(reads).toEqual([0, 1, 2]);
    expect(firstTopAtLastRead).toBe("10px");
    expect(firstBox().style.top).toBe("99px");
    // ホバーを続けて 3 回: 次の描画で、最後にホバーした要素の位置だけを読む(まとめた枠は読み直さない)
    reads.length = 0;
    for (const el of items) fire(el, "mouseover");
    expect(reads).toEqual([]);
    await frame();
    expect(reads).toEqual([2]);
    const hover = bar.root.querySelector<HTMLElement>(".hover")!;
    expect(hover.style.display).toBe("block");
    expect(hover.style.top).toBe("30px");
  });
});

describe("帯の置き場の文書の <html> が差し替わったとき", () => {
  it("closes once via the lost path and stops blocking the page", async () => {
    const hw = new HappyWindow({ url: "https://site.test/" });
    try {
      const doc = hw.document as unknown as Document;
      doc.body.innerHTML = `<a id="go" href="#x">go</a>`;
      const b = mountBar(doc);
      const onClose = vi.fn();
      const p = createPicker(b, doc, { connected: false, onSend() {}, onClose });
      const click = (el: Element): Event => {
        const e = new hw.MouseEvent("click", { bubbles: true, cancelable: true, composed: true }) as unknown as Event;
        Object.defineProperty(e, "isTrusted", { value: true });
        el.dispatchEvent(e);
        return e;
      };
      expect(click(doc.getElementById("go")!).defaultPrevented).toBe(true); // 選んでいる間は止める(比べる物)
      // 選び直して、また選ぶモードにしてから <html> を差し替える(フレームワークの文書の描き直し)
      Array.from(b.root.querySelectorAll("button")).find((x) => x.textContent === "選び直す")!.click();
      const html2 = doc.createElement("html");
      const body2 = doc.createElement("body");
      body2.innerHTML = `<a id="go2" href="#y">go2</a>`;
      html2.appendChild(body2);
      // happy-dom 20.12.0 の replaceChild は文書の要素を 2 つにする途中で投げるので、外してから足す(同じ「<html> が替わる」)
      doc.documentElement.remove();
      doc.appendChild(html2);
      await new Promise((r) => hw.setTimeout(r, 0));
      expect(b.host.isConnected).toBe(false);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(click(doc.getElementById("go2")!).defaultPrevented).toBe(false); // ページへの掛け方が残らない
      p.destroy();
      b.destroy();
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      await hw.happyDOM.close();
    }
  });
});
