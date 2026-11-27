// ビジュアルエディタ: `pick` モードの帯(ピッカーの spec 6.3・6.4、ビジュアルエディタの spec 4.4)
// 選んでいる間は帯の外の操作を capture 段で止め、クリックした要素からセレクタを作る。選ぶと止まり、「選び直す」で再開する。
// 枠は帯の Shadow の中の `position: fixed` の箱で、ページの要素に class・style・属性を付けない。描くのは DOM の作成と textContent だけ
import { addSheet, type Bar } from "./bar";
import { countMatches, matchesOf, selectorFor } from "./selector";

type Mode = "one" | "many";
export type PickedSelector = { selector: string; count: number; mode: Mode };
export type Picker = {
  setConnected(on: boolean, forChange?: string, adminOrigin?: string): void;
  /** つながった後に切れた(pong が途絶えた): 帯を「つながりが切れました」にし、送るボタンを隠す */
  setLost(): void;
  destroy(): void;
};

/** 管理画面が受けるセレクタは 1〜500 字 */
const MAX_LEN = 500;
/** 選んでいる間に止める操作(リンク・送信・ページの click の処理を動かさない) */
const BLOCKED = ["click", "mousedown", "pointerdown", "submit", "auxclick"];
/** 枠を描く要素の上限(とても多く当たるセレクタで描画を重くしない。件数の表示は全件。超えたら帯にそう出す) */
const MAX_BOXES = 100;

const CSS =
  ".bar{box-sizing:border-box;display:grid;gap:4px;padding:8px 12px;font:13px/1.5 system-ui,sans-serif;color:#111;background:#fff;border-bottom:2px solid #2563eb}" +
  "p{margin:0}.row,.tools{display:flex;flex-wrap:wrap;gap:6px;align-items:center}" +
  "input{flex:1 1 320px;min-width:0;padding:4px 6px;font:12px ui-monospace,monospace;color:#111;background:#fff;border:1px solid #999;border-radius:4px}" +
  ".ok{color:#15803d}.warn{color:#a16207}.bad,.len{color:#b91c1c}.conn{font-weight:600;color:#b45309}.msg,.reason,.skipped{color:#444;white-space:pre-line}" +
  "button{padding:3px 10px;font:inherit;color:#111;background:#f4f4f5;border:1px solid #888;border-radius:4px;cursor:pointer}" +
  "button[aria-pressed=true]{background:#dbeafe;border-color:#2563eb}button:disabled{opacity:.5;cursor:default}[hidden]{display:none!important}" +
  ".box{position:fixed;box-sizing:border-box;pointer-events:none;border:2px solid #2563eb;background:rgba(37,99,235,.08)}" +
  ".many{border-style:dotted}.hover{border-color:#f97316;background:rgba(249,115,22,.08)}";

export function createPicker(bar: Bar, doc: Document, opts: { connected: boolean; onSend(p: PickedSelector): void; onClose(): void }): Picker {
  const win = (doc.defaultView || window) as Window & typeof globalThis;
  const root = bar.root;
  const add = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent: Node, text = ""): HTMLElementTagNameMap[K] => {
    const e = doc.createElement(tag);
    e.className = cls;
    e.textContent = text;
    parent.appendChild(e);
    return e;
  };
  addSheet(root, doc, CSS);

  // 帯の中身
  const wrap = add("div", "bar", root);
  const conn = add("p", "conn", wrap);
  const dest = add("p", "msg", wrap); // 送り先: 照らし合わせた管理画面の origin(つながっている間だけ)
  const msg = add("p", "msg", wrap);
  const row = add("div", "row", wrap);
  const input = add("input", "", row);
  input.type = "text";
  input.spellcheck = false;
  input.setAttribute("aria-label", "セレクタ");
  const count = add("span", "count", row);
  const capped = add("p", "msg", wrap, `枠は先頭 ${MAX_BOXES} 件だけに出しています`);
  const len = add("p", "len", wrap);
  const reason = add("p", "reason", wrap);
  const skipped = add("p", "skipped", wrap);
  const tools = add("div", "tools", wrap);
  const button = (label: string, onClick: () => void): HTMLButtonElement => {
    const b = add("button", "", tools, label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  };
  // 枠(ページの要素の上に重ねる。pointer-events: none でホバー・クリックを下の要素へ通す)
  const layer = add("div", "", root);
  const hoverBox = add("div", "box hover", layer);
  const boxes: HTMLDivElement[] = [];

  let picking = true;
  let connected = opts.connected;
  /** つながった後に切れたか(起動直後の「つながっていません」と文言を分ける) */
  let lost = false;
  let adminOrigin = "";
  let destroyed = false;
  let mode: Mode = "one";
  let selected: Element | null = null;
  let hovered: Element | null = null;
  let targets: Element[] = [];
  let note = "";
  let atBottom = false;
  let raf = 0;
  /** 次の描画で枠を全部置き直すか(false ならホバーの枠だけ) */
  let all = false;
  const RO = win.ResizeObserver;
  const ro = RO ? new RO(() => schedule(true)) : null;

  /** 欄の今の値(送る・コピー・数え直しはすべてこれを使う) */
  const value = (): string => input.value.trim();
  const inBar = (e: Event): boolean => e.composedPath().indexOf(bar.host) >= 0;
  const isEl = (t: EventTarget | null): t is Element => !!t && (t as Node).nodeType === 1;
  /** キーを受けてよいか: 選んでいる間か、フォーカスが帯の中のとき(閉じた Shadow の中のフォーカスは host に寄る)。それ以外のキーはページのもの */
  const ownsKeys = (): boolean => picking || doc.activeElement === bar.host;

  /** 要素の位置を読む(文書から外れていれば null) */
  const rectOf = (el: Element | null): DOMRect | null => (el && el.isConnected ? el.getBoundingClientRect() : null);
  /** 読んだ位置を枠に書く(読み終えてから書く。読みと書きを交互にすると、読むたびにレイアウトの計算を待つ) */
  const draw = (box: HTMLElement, r: DOMRect | null): void => {
    const s = box.style;
    if (!r) {
      s.display = "none";
      return;
    }
    s.display = "block";
    s.top = r.top + "px";
    s.left = r.left + "px";
    s.width = r.width + "px";
    s.height = r.height + "px";
  };
  /** 枠の位置を要素に合わせる(スクロール・リサイズの後も付いていく)。位置をすべて読んでから枠へ書く */
  const layout = (): void => {
    const hr = rectOf(picking ? hovered : null);
    const rects = targets.map(rectOf);
    const dashed = mode === "many" || targets.length > 1;
    while (boxes.length < targets.length) boxes.push(add("div", "box", layer));
    draw(hoverBox, hr);
    boxes.forEach((b, i) => {
      b.className = dashed ? "box many" : "box";
      draw(b, rects[i] || null);
    });
  };
  /** 描き直しを次の描画の前に 1 回にまとめる(スクロール・リサイズ・入力・ホバー)。full: 枠を全部置き直す / false: ホバーの枠だけ */
  function schedule(full: boolean): void {
    if (full) all = true;
    if (!raf && !destroyed)
      raf = win.requestAnimationFrame(() => {
        raf = 0;
        if (all) layout();
        else draw(hoverBox, rectOf(picking ? hovered : null));
        all = false;
      });
  }

  /**
   * 欄の値から件数・押せるボタン・枠を描き直す。文書の検索は 1 回で、件数と枠の対象を同じ結果から取る。
   * 件数とボタンはその場で、枠は defer のとき(入力)だけ次の描画の前にまとめる
   */
  const refresh = (defer = false): void => {
    if (destroyed) return;
    const v = value();
    const found = v ? matchesOf(v, doc) : null;
    const n = found && found.length;
    count.className = "count " + (!v ? "" : n === 1 ? "ok" : n && n > 1 ? "warn" : "bad");
    count.textContent = !v
      ? ""
      : n === null
        ? "セレクタの書き方が正しくありません"
        : n === 0
          ? "このページで 0 件(どこにも当たりません)"
          : n === 1
            ? "このページで 1 件に当たります"
            : `このページで ${n} 件に当たります(すべてに変更がかかります)`;
    len.textContent = v.length > MAX_LEN ? `セレクタは ${MAX_LEN} 字までです(今 ${v.length} 字)。管理画面に送れません` : "";
    len.hidden = v.length <= MAX_LEN;
    conn.hidden = connected;
    conn.textContent = lost ? "管理画面とのつながりが切れました" : "管理画面とはつながっていません";
    dest.textContent = connected && adminOrigin ? "送り先: " + adminOrigin : "";
    dest.hidden = !dest.textContent;
    capped.hidden = !(n && n > MAX_BOXES);
    send.hidden = !connected;
    send.disabled = !v || n === null || v.length > MAX_LEN;
    many.disabled = parent.disabled = !selected;
    many.setAttribute("aria-pressed", String(mode === "many"));
    msg.textContent = note || (picking ? "ページの要素をクリックして選んでください" : "");
    targets = found ? found.slice(0, MAX_BOXES) : [];
    if (ro) {
      ro.disconnect();
      targets.forEach((t) => ro.observe(t));
    }
    if (defer) schedule(true);
    else layout();
  };

  /** 要素を選んで候補を欄に出す */
  const pick = (el: Element, m: Mode): void => {
    selected = el;
    mode = m;
    const r = selectorFor(el, doc, { mode: m });
    input.value = r.selector;
    reason.textContent = r.reason;
    skipped.textContent = r.skipped.join("\n");
    note = "";
    refresh();
    // ↑・Esc がすぐ効くようフォーカスを帯へ(欄を直している間は動かさない。Safari はボタンを押してもフォーカスを移さない)
    if (bar.root.activeElement !== input) parent.focus({ preventScroll: true });
  };
  const toParent = (): void => {
    const p = selected && selected !== doc.body ? selected.parentElement : null;
    if (p) pick(p, mode);
  };

  const many = button("同じ種類をまとめて選ぶ", () => selected && pick(selected, mode === "many" ? "one" : "many"));
  const parent = button("親の要素を選ぶ", toParent);
  parent.setAttribute("aria-keyshortcuts", "ArrowUp");
  button("選び直す", () => {
    picking = true;
    selected = null;
    note = "";
    refresh();
  });
  const send = button("管理画面に送る", () => {
    const v = value();
    const n = v ? countMatches(v, doc) : null; // 押した時点で数え直す
    if (!connected || n === null || v.length > MAX_LEN) return;
    opts.onSend({ selector: v, count: n, mode });
    note = "管理画面に送りました";
    refresh();
  });
  button("コピー", () => {
    const v = value();
    if (!v) return;
    const done = (ok: boolean): void => {
      if (!ok) input.select(); // 手でコピーできるよう欄を選んでおく
      note = ok ? "コピーしました" : "コピーできませんでした。欄の文字を選んでコピーしてください";
      refresh();
    };
    const clip = win.navigator.clipboard;
    if (clip && clip.writeText) clip.writeText(v).then(() => done(true), () => done(false));
    else {
      input.select();
      done(typeof doc.execCommand === "function" && doc.execCommand("copy"));
    }
  });
  const move = button("下へ移す", () => {
    atBottom = !atBottom;
    bar.setPosition(atBottom ? "bottom" : "top");
    move.textContent = atBottom ? "上へ戻す" : "下へ移す";
    layout(); // 帯の高さの分だけページがずれる(scroll も resize も起きない)
  });
  button("閉じる", close).setAttribute("aria-keyshortcuts", "Escape");
  input.addEventListener("input", () => {
    note = "";
    refresh(true); // 打つたびに位置を読まない(枠は次の描画の前に 1 回)
  });

  // ページへの掛け方(window の capture 段。帯の中から来たものは通す)
  const onBlock = (e: Event): void => {
    if (!picking || inBar(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    // 選ぶのは人の操作だけ(ページのスクリプトの el.click() は止めるが選ばない)
    if (e.type === "click" && e.isTrusted && isEl(e.target)) {
      picking = false;
      hovered = null;
      pick(e.target, "one");
    }
  };
  const onOver = (e: Event): void => {
    if (!picking) return;
    hovered = inBar(e) || !isEl(e.target) ? null : e.target;
    schedule(false); // ホバーの枠だけ動かす(まとめた枠の位置は読み直さない)。次の描画の前に 1 回
  };
  const onKey = (e: KeyboardEvent): void => {
    // 変換中・修飾キー付き(Cmd+↑ など)・ページを操作している間のキーは素通し
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !ownsKeys()) return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "ArrowUp" && selected && bar.root.activeElement !== input) {
      e.preventDefault();
      toParent();
    }
  };
  const onMove = (): void => schedule(true);
  const listen = (on: boolean): void => {
    const f = on ? win.addEventListener.bind(win) : win.removeEventListener.bind(win);
    BLOCKED.forEach((t) => f(t, onBlock, true));
    f("mouseover", onOver, true);
    f("keydown", onKey as EventListener, true);
    f("scroll", onMove, true); // capture: 中のスクロール領域の scroll は泡立たない
    f("resize", onMove);
  };
  listen(true);
  bar.onLost(close);
  refresh();

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    listen(false);
    if (ro) ro.disconnect();
    if (raf) win.cancelAnimationFrame(raf);
    wrap.remove();
    layer.remove();
  }
  /** 「閉じる」・Esc: 帯を消して止める(1 回だけ onClose) */
  function close(): void {
    if (destroyed) return;
    destroy();
    bar.destroy();
    opts.onClose();
  }

  return {
    // 送り先のカード(forChange)は呼ぶ側が picked に付ける。ここでは送るボタン・「つながっていません」・送り先の origin の出し分けだけ(選ぶモードは変えない)
    setConnected(on: boolean, _forChange?: string, origin?: string): void {
      if (destroyed) return;
      connected = on;
      lost = false;
      adminOrigin = on && origin ? origin : "";
      note = "";
      refresh();
    },
    setLost(): void {
      if (destroyed) return;
      connected = false;
      lost = true;
      adminOrigin = "";
      note = "";
      refresh();
    },
    destroy,
  };
}
