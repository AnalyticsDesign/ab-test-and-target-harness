import { runtimeDebug } from "./debug";
import { createPreviewEngine, parseEditorRequest } from "./preview";
import type { EditorApi } from "./editor/entry";

// 決定 50: プレビュー(#__ab_preview。エージェント用)の処理は本番の訪問者が使わないので、同期で読む runtime から外した別ファイル。
// 読まれたら runtime が待つ読み込み口に engine の作り方を置く。下書きの bootstrap は先頭にこれを埋め込み、設置タグ経由は edge の
// /s/preview/<hash>.js から読む(runtime.ts の loadPreviewFactory)

/** build の define(packages/runtime/build.mjs)。エディタの別ファイルの内容のハッシュ */
declare const __WTT_EDITOR_HASH__: string;

/** 自分(プレビューの別ファイル)の path の形。ハッシュの値と origin は確かめない(照らし合わせる値を持たないため) */
const OWN_PATH_RE = /^\/s\/preview\/[0-9a-f]{12}\.js$/;

/**
 * 自分の読み込み元の URL を控える。**実行の最初(トップレベル)**でしか `currentScript` は自分を指さない
 * (factory は runtime が script.onload の後に呼ぶ)。`HTMLScriptElement` を確かめるのは、ページの要素の名前
 * (`<img name="currentScript">`)で `document.currentScript` を上書きされた場合を断つため。
 * path の形を見るのは、下書きの bootstrap に埋め込まれた経路では `currentScript` が設置タグ(/s/<siteId>.js)になるため
 */
export function captureOwnScript(doc: Document): URL | null {
  const cs = doc.currentScript;
  if (!(cs instanceof HTMLScriptElement) || !cs.src) return null;
  try {
    const u = new URL(cs.src);
    return OWN_PATH_RE.test(u.pathname) ? u : null;
  } catch {
    return null;
  }
}

/**
 * ビジュアルエディタの別ファイルを、自分と同じ配信元の /s/editor/<hash>.js から nonce 付きで読み、onload で boot する。
 * 読めない・boot が投げても、プレビューの適用とページは壊さない
 */
function loadEditor(doc: Document, ownUrl: URL, req: { nonce: string; reload?: string }, getNonce: () => string | null): void {
  const s = doc.createElement("script");
  s.src = new URL("/s/editor/" + __WTT_EDITOR_HASH__ + ".js", ownUrl).toString();
  const cspNonce = getNonce();
  if (cspNonce) s.nonce = cspNonce;
  s.onload = () => {
    try {
      const editor = (self as unknown as { __WTT_EDITOR__?: EditorApi }).__WTT_EDITOR__;
      if (!editor) return runtimeDebug("editor unavailable");
      editor.boot({ ...req, doc, getNonce });
    } catch (e) {
      runtimeDebug("editor failed", e);
    }
  };
  s.onerror = () => runtimeDebug("editor unavailable");
  (doc.head ?? doc.documentElement).appendChild(s);
}

/**
 * runtime が呼ぶ形(`factory(doc, config, previewRequests, getNonce)`)のまま `createPreviewEngine` を包む。
 * `start()` は元の start() の後に、`~edit.<n>` があり自分の読み込み元を控えられたときだけエディタを読む
 */
export function createPreviewFactory(ownUrl: URL | null): typeof createPreviewEngine {
  return (doc, config, requests, nonce) => {
    const engine = createPreviewEngine(doc, config, requests, nonce);
    return {
      start() {
        engine.start();
        const req = ownUrl ? parseEditorRequest(requests) : null;
        if (!ownUrl || !req) return;
        // ここで投げても、runtime の start() の呼び出しの例外境界(preview failed)が拾う。適用は済んでいる
        loadEditor(doc, ownUrl, req, typeof nonce === "function" ? nonce : (): string | null => nonce);
      },
      reports: () => engine.reports(),
    };
  };
}

(self as unknown as { __WTT_PREVIEW__?: typeof createPreviewEngine }).__WTT_PREVIEW__ = createPreviewFactory(captureOwnScript(document));
