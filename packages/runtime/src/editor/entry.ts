// ビジュアルエディタの別ファイル(/s/editor/<EDITOR_HASH>.js)。プレビューの別ファイルが `~edit.<n>` のときだけ読み、
// onload で `self.__WTT_EDITOR__.boot(...)` を呼ぶ(preview-entry.ts)。本番の訪問者の経路(設置タグ)には載らない
import { EDITOR_TRUST_RE } from "../../../core/src/editor-trust";
import { parseEditorRequest, parsePreviewHash } from "../preview";
import { mountBar } from "./bar";
import { connect, pageUrl, type Channel } from "./channel";
import { ENVELOPE } from "./messages";
import { createPicker } from "./picker";

/** プレビューの別ファイルから渡す値 */
export type EditorBootOptions = {
  /** フラグメントの `~edit.<n>` の `<n>`(合言葉。秘密ではなく、取り違えを防ぐ印) */
  nonce: string;
  /** `~edit.<n>.<t>` の `<t>`(当て直しの印)。段 1 では使わない */
  reload?: string;
  doc: Document;
  /** 注入する `<style>` / `<script>` に載せる CSP の nonce(注入のたびに解決する) */
  getNonce: () => string | null;
};

export type EditorApi = { boot(opts: EditorBootOptions): void };

/** フラグメントの `~edit.` の値(`<n>` と、あれば `.<t>`)。読み方はプレビューの別ファイルと同じ。無ければ null */
export function editValueOf(hash: string): string | null {
  const r = parseEditorRequest(parsePreviewHash(hash).requests);
  return r ? r.nonce + (r.reload ? "." + r.reload : "") : null;
}

/** boot payload(`__WTT_BOOT__`)の editorTrust と config.siteId。形が違えば null(つながらない) */
function readBoot(win: Window): { trust: string | null; siteId: string | null } {
  const b = (win as unknown as { __WTT_BOOT__?: unknown }).__WTT_BOOT__ as { editorTrust?: unknown; config?: { siteId?: unknown } } | null | undefined;
  const t = b && b.editorTrust;
  const s = b && b.config && b.config.siteId;
  return { trust: typeof t === "string" && EDITOR_TRUST_RE.test(t) ? t : null, siteId: typeof s === "string" && s ? s : null };
}

function boot(opts: EditorBootOptions): void {
  const { doc, nonce } = opts;
  const win = doc.defaultView;
  if (!win) return;
  const booted = opts.reload ? nonce + "." + opts.reload : nonce;
  // 管理画面の押し直しは、同じ名前の窓にフラグメントだけを変えて開く。帯を閉じた後も読み直せるよう、この受け口は外さない
  // (`~edit.` の無いアンカーへの移動は、ハッシュで画面を切り替えるページがあるので読み直さない)
  win.addEventListener("hashchange", () => {
    const v = editValueOf(win.location.hash);
    if (v !== null && v !== booted) win.location.reload();
  });

  const { trust, siteId } = readBoot(win);
  let channel: Channel | null = null;
  /** 今の送り先のカード(最後の init の forChange) */
  let forChange: string | undefined;
  const bar = mountBar(doc);
  // init の前の帯(コピーだけ)。正しい init で同じ帯を「送れる」にする
  const picker = createPicker(bar, doc, {
    connected: false,
    onSend: (p) => {
      if (!channel) return;
      const m = { ...ENVELOPE, type: "picked" as const, nonce, url: pageUrl(win.location), selector: p.selector, count: p.count, mode: p.mode };
      channel.send(forChange ? { ...m, forChange } : m);
    },
    onClose: () => channel && channel.close("user"),
  });
  channel = connect(
    { win, doc, nonce, trust: siteId ? trust : null, siteId: siteId || "", modes: ["pick"] },
    {
      // 受けた(帯を送れるようにした)ときだけ true(channel がすぐ ping を返す)
      onInit: (m, adminOrigin) => {
        if (m.siteId !== siteId) return false; // 別のサイトの設置タグ(管理画面も断るが、ページの側でも照らし合わせる)
        forChange = m.forChange;
        picker.setConnected(true, forChange, adminOrigin); // 送り先には確かめた hello-ack の origin を出す
        return true;
      },
      // pong が途絶えた: 起動直後の「つながっていません」と分けて「つながりが切れました」を出す
      onClosed: () => picker.setLost(),
    },
  );
  // ページを離れる: 端を閉じ、帯も「つながっていません」に戻す(bfcache から戻った文書が、届かない「送る」を出さないように)
  win.addEventListener("pagehide", () => {
    if (channel) channel.close("unload");
    picker.setConnected(false);
  });
}

(self as unknown as { __WTT_EDITOR__?: EditorApi }).__WTT_EDITOR__ = { boot };
