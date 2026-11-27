// @vitest-environment-options {"url":"https://shop.example/lp"}
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { captureOwnScript, createPreviewFactory } from "../src/preview-entry";
import { parsePreviewHash } from "../src/preview";
import { baseConfig } from "./fixtures";
import { spyPageConsoleError } from "./dom";
// パスの結び付けの確かめだけに使う(staticPaths は zod のスキーマと同じファイルにあるので、プレビューの別ファイルからは import しない)
import { staticPaths } from "../../core/src/static-deploy";
import { EDITOR_HASH, PREVIEW_HASH, PREVIEW_SOURCE } from "../generated/source";

/**
 * ビジュアルエディタの別ファイルは、プレビューの別ファイル自身の読み込み元(currentScript の src)から読む。
 * このファイルはページを https://shop.example に置き、プレビューの別ファイルを別の origin(https://static.test)から
 * 読んだ形にする(edge と静的配信の origin が違う構成)
 */
const N = "AAAAAAAAAAAAAAAAAAAAAA";
type EditorGlobal = { __WTT_EDITOR__?: { boot: (o: unknown) => void } };

const editorScripts = (): HTMLScriptElement[] => Array.from(document.querySelectorAll<HTMLScriptElement>('script[src*="/s/editor/"]'));

/** currentScript だけを持つ文書の代わり(happy-dom の currentScript を差し替えずに、ページの上書きの形を作る) */
const docWith = (currentScript: unknown): Document => ({ currentScript }) as unknown as Document;

function scriptWithSrc(src: string): HTMLScriptElement {
  const s = document.createElement("script");
  s.src = src;
  return s;
}

/** 包んだ factory で engine を作って start() し、足された <script> を返す */
function startWith(ownUrl: URL | null, hash: string): HTMLScriptElement[] {
  const factory = createPreviewFactory(ownUrl);
  const engine = factory(document, baseConfig, parsePreviewHash(hash).requests, () => "n0nce");
  engine.start();
  return editorScripts();
}

// engine は MutationObserver を外さない(1 ページ = 1 engine)。テストが作った observer はここで後始末する
const RealMutationObserver = MutationObserver;
const observers: MutationObserver[] = [];
class TrackedMutationObserver extends RealMutationObserver {
  constructor(cb: MutationCallback) {
    super(cb);
    observers.push(this);
  }
}

describe("プレビューの別ファイルがエディタの別ファイルを読む", () => {
  let consoleError: MockInstance<typeof console.error>;
  beforeEach(() => {
    vi.stubGlobal("MutationObserver", TrackedMutationObserver);
    consoleError = spyPageConsoleError(); // happy-dom は外部スクリプトを読まず、append の時点で読込失敗を記録する
    document.head.innerHTML = "";
    document.body.innerHTML = `<h1 class="hero-title">orig</h1>`;
  });
  afterEach(() => {
    for (const s of editorScripts()) s.remove();
    delete (window as unknown as EditorGlobal).__WTT_EDITOR__;
    for (const o of observers) o.disconnect();
    observers.length = 0;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("preview_file_loads_editor_only_from_own_verified_script_src", () => {
    expect(window.location.origin).toBe("https://shop.example"); // ページと配信元の origin が違う構成
    // 控えた URL(自分の読み込み元)のディレクトリから読む。ページの origin(shop.example)ではない
    const own = captureOwnScript(docWith(scriptWithSrc("https://static.test/s/preview/abc123abc123.js")));
    expect(own?.href).toBe("https://static.test/s/preview/abc123abc123.js");
    const [s, ...rest] = startWith(own, `#__ab_preview=exp_hero:vB,~edit.${N}`);
    expect(rest).toEqual([]);
    expect(s?.src).toBe("https://static.test/s/editor/test.js"); // vitest.config.ts の define(__WTT_EDITOR_HASH__ = "test")
    expect(s?.nonce).toBe("n0nce");
    expect(consoleError.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringContaining("https://static.test/s/editor/test.js")]);
    expect(document.querySelector(".hero-title")?.textContent).toBe("B!"); // プレビューの適用はそのまま
    s!.remove();

    // currentScript がページの要素の名前で上書きされた(<img name="currentScript">)= HTMLScriptElement でない
    const img = document.createElement("img");
    img.setAttribute("name", "currentScript");
    img.setAttribute("src", "https://static.test/s/preview/abc123abc123.js");
    expect(captureOwnScript(docWith(img))).toBeNull();
    // 下書きの bootstrap に埋め込まれた経路: currentScript は設置タグ(/s/<siteId>.js)
    expect(captureOwnScript(docWith(scriptWithSrc("https://static.test/s/site_x.js")))).toBeNull();
    // addInitScript で注入した経路: currentScript が無い / src の無い inline
    expect(captureOwnScript(docWith(null))).toBeNull();
    expect(captureOwnScript(docWith(document.createElement("script")))).toBeNull();
    // 形の違う path(ディレクトリの下・ハッシュの長さ違い)も控えない
    expect(captureOwnScript(docWith(scriptWithSrc("https://static.test/x/s/preview/abc123abc123.js")))).toBeNull();
    expect(captureOwnScript(docWith(scriptWithSrc("https://static.test/s/preview/abc123.js")))).toBeNull();
    // 控えた URL が無ければ ~edit. があっても読まない
    expect(startWith(null, `#__ab_preview=~edit.${N}`)).toEqual([]);
    // ~edit. が無ければ読まない(エージェントのプレビューは今と同じ本数)
    expect(startWith(own, "#__ab_preview=exp_hero:vB")).toEqual([]);
    expect(startWith(own, "#__ab_preview=~edit.short")).toEqual([]);
    // `=` を欠くフラグメント(#__ab_preview~edit.<n>)は入口の形ではないので読まない
    expect(startWith(own, `#__ab_preview~edit.${N}`)).toEqual([]);
  });

  it("読めたらエディタの boot に合言葉・文書・nonce の取り方を渡す。boot の例外でページを壊さない", () => {
    const own = new URL("https://static.test/s/preview/abc123abc123.js");
    const T = "tttttttttttttttttttttt";
    const [s] = startWith(own, `#__ab_preview=~edit.${N}.${T}`);
    const boot = vi.fn();
    (window as unknown as EditorGlobal).__WTT_EDITOR__ = { boot };
    s!.dispatchEvent(new Event("load"));
    expect(boot).toHaveBeenCalledTimes(1);
    const arg = boot.mock.calls[0]![0] as { nonce: string; reload?: string; doc: Document; getNonce: () => string | null };
    expect(arg.nonce).toBe(N);
    expect(arg.reload).toBe(T);
    expect(arg.doc).toBe(document);
    expect(arg.getNonce()).toBe("n0nce");
    s!.remove();

    // <t> が無ければ reload を渡さない。boot が投げても外に出さない・読み口が無くても投げない
    const [s2] = startWith(own, `#__ab_preview=~edit.${N}`);
    let seen: unknown;
    (window as unknown as EditorGlobal).__WTT_EDITOR__ = {
      boot: (o) => {
        seen = o;
        throw new Error("boom");
      },
    };
    expect(() => s2!.dispatchEvent(new Event("load"))).not.toThrow();
    expect(seen).toMatchObject({ nonce: N });
    expect(seen).not.toHaveProperty("reload");
    s2!.remove();
    const [s3] = startWith(own, `#__ab_preview=~edit.${N}`);
    delete (window as unknown as EditorGlobal).__WTT_EDITOR__;
    expect(() => s3!.dispatchEvent(new Event("load"))).not.toThrow();
  });

  // 自分の path の形(OWN_PATH_RE)と読むエディタの path("/s/editor/" + hash + ".js")は文字列で書いているので、
  // deployer が置く path(staticPaths)と build のハッシュに結ぶ(どちらかを変えたら、ここで分かる)
  it("自分の path と読むエディタの path は、staticPaths と build のハッシュと同じ", () => {
    const ownSrc = "https://x" + staticPaths.preview(PREVIEW_HASH);
    const own = captureOwnScript(docWith(scriptWithSrc(ownSrc)));
    expect(own?.pathname).toBe(staticPaths.preview(PREVIEW_HASH));
    // vitest.config.ts の define では __WTT_EDITOR_HASH__ = "test"。読む URL の path は staticPaths.editor と同じ形
    const [s] = startWith(own, `#__ab_preview=~edit.${N}`);
    expect(new URL(s!.src).pathname).toBe(staticPaths.editor("test"));
    expect(new URL(s!.src).origin).toBe("https://x");
    s!.remove();
    // build したプレビューの別ファイルは、build のエディタのハッシュの path を読む
    expect(PREVIEW_SOURCE).toContain(JSON.stringify(staticPaths.editor(EDITOR_HASH)));
  });
});
