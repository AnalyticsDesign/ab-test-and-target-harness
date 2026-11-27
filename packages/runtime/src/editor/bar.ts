// ビジュアルエディタ: ページの上の帯の殻(ピッカーの spec 6.4・ビジュアルエディタの spec 4.7)
// `<html>` の直下・`<body>` の前に `<wtt-editor>` を差し込む(`<body>` の子の並びを変えない)。中身は閉じた Shadow DOM。
// スタイルは adoptedStyleSheets(インラインの `<style>` を作らないので style-src の nonce が要らない)。無い環境だけ `<style>` で代える

export type Bar = {
  root: ShadowRoot;
  host: HTMLElement;
  setPosition(pos: "top" | "bottom"): void;
  /** 差し込み直しの上限を使い切ったか `<html>` が差し替わって帯を失ったときに呼ぶ(1 回だけ。destroy の後は呼ばない) */
  onLost(cb: () => void): void;
  destroy(): void;
};

/** 帯の置き場のタグ名(selector.ts の数えない要素と同じ名前。editor-bar.test.ts が結ぶ) */
export const HOST_TAG = "wtt-editor";

const HOST_CSS = ":host { all: initial; display: block; position: sticky; top: 0; z-index: 2147483647 }";
// sticky の bottom は `<body>` の前の要素では効かない(流れの位置が画面の下より上にあるため)。下へ移すときは fixed にする
const BOTTOM_CSS = ":host { position: fixed; top: auto; bottom: 0; left: 0; right: 0 }";
/** フレームワークの描き直しと取り合わないよう、差し込み直しは 3 回まで */
const MAX_REINSERT = 3;

type Sheet = { set(css: string): void };

/** Shadow の中にスタイルを 1 枚足し、後から中身を差し替えられるようにする(帯の中身のスタイルも picker.ts がこれで足す) */
export function addSheet(root: ShadowRoot, doc: Document, css: string): Sheet {
  const win = doc.defaultView as (Window & { CSSStyleSheet?: typeof CSSStyleSheet }) | null;
  const r = root as ShadowRoot & { adoptedStyleSheets?: CSSStyleSheet[] };
  if (win && win.CSSStyleSheet && r.adoptedStyleSheets) {
    try {
      const s = new win.CSSStyleSheet();
      s.replaceSync(css);
      r.adoptedStyleSheets = r.adoptedStyleSheets.concat(s);
      return { set: (c) => s.replaceSync(c) };
    } catch {
      // 構築できるスタイルシートが無い古いブラウザは下の代わりへ
    }
  }
  const el = doc.createElement("style");
  el.textContent = css;
  root.appendChild(el);
  return { set: (c) => (el.textContent = c) };
}

export function mountBar(doc: Document): Bar {
  const host = doc.createElement(HOST_TAG);
  const root = host.attachShadow({ mode: "closed" });
  addSheet(root, doc, HOST_CSS);
  const pos = addSheet(root, doc, "");
  const html = doc.documentElement;
  // body がまだ無いときは html の末尾に置く(insertBefore(…, null) = 追加)
  const insert = (): void => void html.insertBefore(host, doc.body);
  insert();

  let reinserted = 0;
  let destroyed = false;
  const lost: Array<() => void> = [];
  const Observer = (doc.defaultView && doc.defaultView.MutationObserver) || MutationObserver;
  /** 帯を失った: 使う側に止めてもらう(ページへの掛け方を残さない) */
  const lose = (): void => {
    destroyed = true;
    mo.disconnect();
    lost.forEach((f) => f());
  };
  const mo = new Observer(() => {
    if (destroyed) return;
    // `<html>` そのものが替わった(host は古い `<html>` の子のまま文書から外れる)。新しい `<html>` には差し込まない
    if (doc.documentElement !== html) return lose();
    if (host.parentNode === html) return;
    // 描き直しと取り合わずに諦める。帯は見えないので止める
    if (reinserted >= MAX_REINSERT) return lose();
    reinserted++;
    insert(); // 同じ host を戻す(Shadow の中身と描いた状態を保つ)
  });
  mo.observe(html, { childList: true });
  mo.observe(doc, { childList: true }); // 文書の直下だけ(`<html>` の差し替えを見る。ページ全体の subtree は見ない)

  return {
    root,
    host,
    setPosition: (p) => pos.set(p === "bottom" ? BOTTOM_CSS : ""),
    onLost: (cb) => void lost.push(cb),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      mo.disconnect(); // 先に止める(消したことに反応して差し込み直さないように)
      host.remove();
    },
  };
}
