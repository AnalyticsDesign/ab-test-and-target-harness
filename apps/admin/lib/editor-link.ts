/**
 * ビジュアルエディタ段 1(要素を選ぶ)の管理画面の側: ページの窓の開き方と、窓・port のつなぎ方(ビジュアルエディタの spec 4.1〜4.3・4.6・5.2)。
 * React に依らない(単体テストで直接動かすため)。画面の部品は components/editor/PickButton.tsx。
 *
 * つなぎ方(管理画面の側):
 * 1. `w = window.open(<pageUrl>#__ab_preview=~edit.<n>, "wtt-editor-<experimentId>-<tabId>")`
 * 2. window に届く `hello` は、`event.source === w`・`event.origin === ページの origin`・合言葉が合うときだけ受け、
 *    `hello-ack` をページの origin に向けて返す(`"*"` で送らない)
 * 3. `ready` は同じ確かめに加えて、siteId が同じ・modes に "pick" がある・`event.ports[0]` があるときだけ、その端を使って `init` を送る。
 *    合わない `ready` の端は閉じて捨てる
 * 4. 以後の手紙(`picked`・`ping`・`closing`)は採用した port でだけ受ける。window に届いたそれ以外の手紙は使わない
 *
 * 受け取った値は欄に入れるだけで、保存はしない(保存は人が押す)。control への要求は 0
 */
import { isEditorOriginPairAllowed } from "@wtt/core";
import { setGuard } from "./feedback-store";
import type { DomainRow, Site, Variant } from "./types";

/** ready を待つ時間。過ぎたら timeout(15 秒の案内) */
export const READY_WAIT_MS = 15_000;
/** 管理画面の窓の見張り(`w.closed`)の間隔 */
export const WATCH_MS = 1_000;
/** port を「通じる」とみなす、最後の ping(または正しい ready)からの時間。ページは 5 秒ごとに ping を送る */
export const ALIVE_MS = 12_000;
/** closing(unload)の後、同じ合言葉の hello を待つ時間 */
export const REHELLO_WAIT_MS = 15_000;
/**
 * 生存の期限切れ(quiet)で押し直したとき、同じ port に init を送ってから返事(ping・picked)を待つ時間。
 * 来なければ port を手放して unanswered にする(自動では開き直さない。次に押したとき、押した操作の中で開き直す)
 */
export const PROBE_WAIT_MS = 3_000;
/** セレクタの長さの上限(control の ChangeSchema と同じ) */
const SELECTOR_MAX = 500;

/**
 * quiet: port があり窓が開いたまま、生存の確認が 12 秒を過ぎた(裏に回った窓は時計が間引かれ、ping が遅れる)。切れたとは言わない。
 * checking: quiet(か期限切れ)で押し直し、同じ port の返事を 3 秒待っている。
 * unanswered: その 3 秒に返事が無く、port を手放した。次に押すと新しい合言葉で開き直す。
 * reloading: closing(unload)の後、同じ合言葉の hello・ready を待っている。
 * disconnected: port が無く、読み直しの待ち(hello・ready)が過ぎた
 */
export type EditorState =
  | "waiting"
  | "connected"
  | "quiet"
  | "checking"
  | "unanswered"
  | "reloading"
  | "timeout"
  | "closed"
  | "unsupported"
  | "wrong_site"
  | "disconnected";
export type EditorTargetReason = "not_site_domain" | "same_host" | "insecure" | "bad_url";
export type PickedValue = { forChange: string; selector: string; count: number };

/** 捨てた手紙は console.debug だけ(画面に出さない。spec 5.2) */
const drop = (why: string): void => console.debug("[wtt-editor] dropped message:", why);

/** 16 バイトの乱数の base64url(22 字)。合言葉と、タブ・対象カードの印に使う */
export function randomToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let tabId: string | null = null;
/** 管理画面のタブごとの乱数(画面の読み込みごとに作る)。窓の名前に入れ、押し直しで同じ窓を使い直すのを同じタブの中に限る */
export function editorTabId(): string {
  tabId ??= randomToken();
  return tabId;
}

/** 窓を開く URL。元のアンカー(`#` の後ろ)は外す(クエリは保つ) */
export function buildEditorUrl(pageUrl: string, nonce: string): { url: string; hadFragment: boolean } {
  const u = new URL(pageUrl);
  const hadFragment = u.hash !== "";
  u.hash = `#__ab_preview=~edit.${nonce}`;
  return { url: u.href, hadFragment };
}

/** 比べるための hostname(末尾の `.` を落とす。core の isEditorOriginPairAllowed と同じ扱い) */
const hostKey = (u: URL): string => u.hostname.replace(/\.+$/, "");

/** タグを置くドメインの行が指す origin。ホスト名の行は `https://<value>`、origin の形の行(開発用)はそのまま。読めなければ null */
function rowOrigin(row: DomainRow): string | null {
  try {
    return new URL(row.value.includes("://") ? row.value : `https://${row.value}`).origin;
  } catch {
    return null;
  }
}

/**
 * 窓を開いてよい URL か。adminOrigin = 管理画面の今の origin(`location.origin`)。
 * 読めない・http(s) でない → bad_url、管理画面と同じ hostname(ポート違いを含む)→ same_host、
 * https でない(両方が localhost / 127.0.0.1 のときの http を除く)→ insecure、サイトのタグを置くドメインに無い → not_site_domain
 */
export function checkEditorTarget(pageUrl: string, site: Pick<Site, "domains">, adminOrigin: string): { ok: true } | { ok: false; reason: EditorTargetReason } {
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    return { ok: false, reason: "bad_url" };
  }
  if (page.protocol !== "https:" && page.protocol !== "http:") return { ok: false, reason: "bad_url" };
  if (!isEditorOriginPairAllowed(page.origin, adminOrigin)) {
    let admin: URL | null = null;
    try {
      admin = new URL(adminOrigin);
    } catch {
      admin = null;
    }
    return { ok: false, reason: admin && hostKey(admin) === hostKey(page) ? "same_host" : "insecure" };
  }
  if (!site.domains.some((row) => rowOrigin(row) === page.origin)) return { ok: false, reason: "not_site_domain" };
  return { ok: true };
}

/** そのカードが今「要素を選ぶ」の値を受けられるか(パターンと変更がまだあり、パターンがオリジナルでなく、変更が CSS でない) */
export function canReceivePick(variants: Variant[], target: { variantId: string; changeId: string }): boolean {
  const v = variants.find((x) => x.id === target.variantId);
  if (!v || v.original) return false;
  const c = v.changes.find((x) => x.id === target.changeId);
  return !!c && c.type !== "CSS";
}

/**
 * 受け取ったセレクタを、対象のカード(パターンの ID・変更の ID)だけに入れた新しい並び。
 * 対象のパターン・変更が無い・パターンがオリジナル・変更が CSS(セレクタを持たない)なら、同じ参照をそのまま返す(何も変えない)。
 * 位置(配列の添字)では探さない(削除・並べ替えの後に別のカードへ入れないため)
 */
export function applyPicked(variants: Variant[], target: { variantId: string; changeId: string }, selector: string): Variant[] {
  if (!canReceivePick(variants, target)) return variants;
  const v = variants.find((x) => x.id === target.variantId)!;
  const c = v.changes.find((x) => x.id === target.changeId)!;
  if (c.selector === selector) return variants;
  return variants.map((x) => (x !== v ? x : { ...x, changes: x.changes.map((y) => (y !== c ? y : { ...y, selector })) }));
}

// ---- ページからの手紙(管理画面の側の読み方。知っている欄だけを見る) ----

type Raw = Record<string, unknown>;
const isObj = (d: unknown): d is Raw => !!d && typeof d === "object";
const isStr = (v: unknown): v is string => typeof v === "string";
/** 封筒(wtt・v)と合言葉が合うか */
const envelopeOk = (d: Raw, nonce: string): boolean => d.wtt === "editor" && d.v === 1 && d.nonce === nonce;
/** url を URL として読んだ origin が、開いたページの origin と完全に同じか */
const sameOrigin = (url: unknown, origin: string): boolean => {
  if (!isStr(url)) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
};

export type PickerHandle = {
  /** つなぎを畳む(window の受け口・時計・port・離れる前の確かめを外す)。窓そのものは閉じない */
  close(): void;
  /**
   * 押し直し: 送り先の対象カードを変える。窓が開いていて採用した port があれば同じ port で init を送り直し、窓を前に出すよう頼む
   * (生存の確認が 12 秒を過ぎていれば、3 秒のうちに同じ port から正しい ping・picked が来なければ port を手放して unanswered にする。
   * 自動では開き直さない)。
   * port が無ければ新しい合言葉で同じ名前の窓を開き直す。
   * pageUrl を渡して開くページを変えたときは、いつも新しい合言葉で同じ名前の窓を開き直す。
   * 開き直しをポップアップで止められても・開き直しで別の窓が返っても、前に開いた窓が閉じるまで、その見張りと離れる前の確かめは続ける
   */
  retarget(forChange: string, pageUrl?: string): void;
};

/**
 * ページの窓を開いてつなぐ。開く前に checkEditorTarget を通すこと(サイトのドメインの確かめは呼び出し側。ここでは origin の組だけを守る)。
 * `onPicked` は採用した port で届いた、今の対象カード宛ての正しい picked だけで呼ぶ。
 * `onStalePick` は、同じ確かめ(封筒・合言葉・形・url の origin)を通った picked が前の対象の印で届いたときに、その印だけを渡す(値は渡さない)
 */
export function openPicker(opts: {
  pageUrl: string;
  experimentId: string;
  tabId: string;
  siteId: string;
  forChange: string;
  onPicked(p: PickedValue): void;
  onStalePick?(forChange: string): void;
  onState(s: EditorState): void;
}): PickerHandle {
  const { siteId } = opts;
  let pageUrl = opts.pageUrl;
  const name = `wtt-editor-${opts.experimentId}-${opts.tabId}`;
  const guardId = `editor-window:${name}`;
  const originOf = (u: string): string => {
    try {
      return new URL(u).origin;
    } catch {
      return "";
    }
  };
  let pageOrigin = originOf(pageUrl);
  let forChange = opts.forChange;
  /** 手紙を受ける窓(最後に開いた 1 つ) */
  let w: Window | null = null;
  /**
   * これまでに開いた窓のうち、まだ閉じていないものすべて(w を含む)。離れる前の確かめはこれが空になるまで残す
   * (開き直しで別の窓が返っても、古い窓は opener を持ったまま管理画面のタブを動かせるため。spec の脅威 10)
   */
  let opened: Window[] = [];
  let nonce = "";
  /** 採用した port と、その ready の doc */
  let port: MessagePort | null = null;
  let doc: string | null = null;
  /** この合言葉の hello に hello-ack を返した後か(ready はその後だけ受ける)。ready を採用したら戻す */
  let acked = false;
  /** closing("user") の後はこの合言葉で受けない(次の押し直しは新しい合言葉) */
  let retired = false;
  /** 最後の生存の確認(正しい ready・ping)の時刻 */
  let lastAlive = 0;
  let state: EditorState | null = null;
  let readyTimer: ReturnType<typeof setTimeout> | null = null;
  let rehelloTimer: ReturnType<typeof setTimeout> | null = null;
  /** 期限切れの後の押し直しで、同じ port の返事を待つ 3 秒の時計 */
  let probeTimer: ReturnType<typeof setTimeout> | null = null;
  let watchTimer: ReturnType<typeof setInterval> | null = null;
  /** 今の合言葉で正しい hello を受けたか(開き直しのたびに戻す)。受ける前に w.closed になったら、窓のつながりを切られた(COOP など)とみなす */
  let helloSeen = false;
  let listening = false;
  let disposed = false;

  const setState = (s: EditorState): void => {
    state = s;
    opts.onState(s);
  };
  const clearTimers = (): void => {
    if (readyTimer) clearTimeout(readyTimer);
    if (rehelloTimer) clearTimeout(rehelloTimer);
    if (probeTimer) clearTimeout(probeTimer);
    readyTimer = null;
    rehelloTimer = null;
    probeTimer = null;
  };
  const dropPort = (): void => {
    if (!port) return;
    port.onmessage = null;
    port.close();
    port = null;
  };
  /** 使わない手紙に付いてきた端は閉じて捨てる */
  const closePorts = (e: MessageEvent): void => {
    for (const p of e.ports ?? []) if (p !== port) p.close();
  };
  const env = () => ({ wtt: "editor" as const, v: 1 as const, nonce });
  const sendInit = (): void => {
    port?.postMessage({ ...env(), type: "init", mode: "pick", siteId, forChange, runCode: false });
  };
  /**
   * 採用した端で正しい ping・picked を受けた: 生存の確認を更新し、押し直しの返事待ちを止め、quiet・checking にしていたら connected に戻す
   * (端は確かめ済みなので、遅れて届いた手紙を受けても境目は弱くならない)
   */
  const revive = (): void => {
    lastAlive = Date.now();
    if (probeTimer) clearTimeout(probeTimer);
    probeTimer = null;
    if (state === "quiet" || state === "checking") setState("connected");
  };
  /** port を採用してつながっている状態(生存の確認の期限切れ・返事待ちを含む) */
  const linked = (): boolean => state === "connected" || state === "quiet" || state === "checking";
  /** 窓が開いていて、採用した port がある(生存の確認の期限は問わない。期限は押し直しで見る) */
  const adopted = (): boolean => !!w && !w.closed && !!port && linked();

  /** 開いた窓がすべて閉じた・つなぎを畳んだ: 見張りと離れる前の確かめを外す */
  const stopWatching = (): void => {
    if (watchTimer) clearInterval(watchTimer);
    watchTimer = null;
    opened = [];
    setGuard(guardId, null);
  };
  /** 閉じた窓を控えから外し、開いた窓が 1 つも残っていなければ見張りと確かめを外す */
  const pruneWindows = (): void => {
    opened = opened.filter((x) => !x.closed);
    if (opened.length === 0) stopWatching();
  };

  function onPort(p: MessagePort, e: MessageEvent): void {
    if (p !== port) return drop("stale port");
    const d = e.data;
    if (!isObj(d) || !envelopeOk(d, nonce)) return drop("bad envelope on port");
    switch (d.type) {
      case "ping":
        port.postMessage({ ...env(), type: "pong" });
        revive();
        return;
      case "picked": {
        // 採用した端があるときの状態は connected・生存の期限切れの quiet・返事待ちの checking だけ(どれも受ける)
        if (!linked()) return drop("picked while " + state);
        const { selector, count, mode, url } = d;
        if (!isStr(selector) || selector.length < 1 || selector.length > SELECTOR_MAX) return drop("bad selector");
        if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return drop("bad count");
        if (mode !== "one" && mode !== "many") return drop("bad mode");
        if (!sameOrigin(url, pageOrigin)) return drop("picked url from another origin");
        if (!isStr(d.forChange)) return drop("picked without forChange");
        if (d.forChange !== forChange) {
          // 前に押したカード宛て(押し直しの前にページが送った): 形の確かめが済んだものだけ、その印を画面に知らせる(値は入れない)
          drop("picked for another card");
          opts.onStalePick?.(d.forChange);
          return;
        }
        revive();
        opts.onPicked({ forChange, selector, count });
        return;
      }
      case "closing":
        if (d.reason === "user") {
          // 帯の「閉じる」: 選択待ちを消し、port を閉じる。窓は残りうるので、見張りと離れる前の確かめは窓が閉じるまで続ける
          clearTimers();
          dropPort();
          retired = true;
          acked = false;
          setState("closed");
          return;
        }
        if (d.reason === "unload" || d.reason === "reload") {
          // 読み直し(手でも別のページへの移動でも区別できない): 同じ合言葉の hello を 15 秒待つ。来れば 2 回目の ready としてつなぎ直す。
          // 待つ間(その後の ready の待ちも)は reloading にして「選んでください」を出さない
          dropPort();
          clearTimers();
          setState("reloading");
          rehelloTimer = setTimeout(() => {
            rehelloTimer = null;
            if (!port) setState("disconnected");
          }, REHELLO_WAIT_MS);
          return;
        }
        return drop("bad closing reason");
      default:
        return drop("unexpected " + String(d.type) + " on port");
    }
  }

  function onWindow(e: MessageEvent): void {
    const d = e.data;
    if (!isObj(d) || d.wtt !== "editor") return; // ほかの手紙(ページ以外の postMessage)は見ない
    const reject = (why: string): void => {
      closePorts(e);
      drop(why);
    };
    if (!w || e.source !== w) return reject("source is not the editor window");
    if (e.origin !== pageOrigin) return reject("origin is not the page origin");
    if (retired || !envelopeOk(d, nonce)) return reject("bad envelope or nonce");
    if (d.type === "hello") {
      w.postMessage({ ...env(), type: "hello-ack" }, pageOrigin);
      closePorts(e);
      acked = true;
      helloSeen = true;
      if (rehelloTimer) {
        // closing(unload)の後の hello: ready を待ち直す。来なければ切れたとみなす
        clearTimeout(rehelloTimer);
        rehelloTimer = null;
        readyTimer = setTimeout(() => {
          readyTimer = null;
          if (!port) setState("disconnected");
        }, READY_WAIT_MS);
      }
      return;
    }
    if (d.type !== "ready") return reject("window message " + String(d.type) + " is not used");
    const p = e.ports?.[0];
    if (!acked) return reject("ready before hello");
    if (!p) return reject("ready without a port");
    if (!isStr(d.doc) || !d.doc || d.doc === doc) return reject("duplicate ready");
    if (d.proto !== 1 || !Array.isArray(d.modes) || !isStr(d.siteId) || !sameOrigin(d.url, pageOrigin)) return reject("bad ready");
    if (d.siteId !== siteId) {
      // 窓の中の文書が替わった後なので、前に採用した端も使わない
      reject("ready for another site");
      clearTimers();
      dropPort();
      setState("wrong_site");
      return;
    }
    if (!d.modes.includes("pick")) {
      reject("pick mode not supported");
      clearTimers();
      dropPort();
      setState("unsupported");
      return;
    }
    // 採用: 古い端を閉じ(遅れて届いた手紙は onPort が捨てる)、新しい端でつなぎ直す
    for (const extra of e.ports.slice(1)) extra.close();
    dropPort();
    clearTimers();
    port = p;
    doc = d.doc;
    acked = false;
    lastAlive = Date.now(); // 正しい ready を最初の生存の確認とする(最初の ping の前も「通じる」)
    p.onmessage = (ev) => onPort(p, ev);
    p.start?.();
    sendInit();
    setState("connected");
  }

  /** 1 秒ごとの見張り: 今の窓が閉じたか・port が通じているか。開いた窓がすべて閉じたら離れる前の確かめを外す */
  function watch(): void {
    if (w && w.closed) {
      if (!helloSeen) {
        // hello の前に w.closed になった: 導入先の COOP・ブラウザの設定で窓のつながりを切られると、窓が開いたままでもこうなる
        // (本当に閉じた場合と区別できない)。closed にせず、開いてから 15 秒の時点で(過ぎていればすぐ)つながらないときの案内を出す。
        // そのページは opener を持たないので、管理画面のタブを動かせない。この窓の分の確かめは外してよい(ほかに開いた窓があれば残る)。
        // 15 秒の待ちが残っていれば、その時計が timeout を出す
        if (!readyTimer) setState("timeout");
      } else {
        clearTimers();
        dropPort();
        setState("closed");
      }
      w = null;
    } else if (port && state === "connected" && Date.now() - lastAlive > ALIVE_MS) {
      // closing が届かないまま ping が途絶えた。Chrome は裏に回って 5 分を過ぎたタブの時計を 1 分に 1 回まで間引くので、ページは生きていることが多い:
      // 切れたとは言わず quiet にする。確かめ済みの端は手放さない(同じ端で正しい ping・picked が届けば connected に戻して受ける)。
      // 押し直しは、同じ端に init を送り、3 秒のうちに返事が無ければ端を手放す(retarget。次に押すと新しい合言葉で開き直す)。
      // 窓は開いたままなので、離れる前の確かめは残す
      setState("quiet");
    }
    pruneWindows();
  }

  /** 新しい合言葉で(同じ名前の)窓を開く */
  function open(): void {
    clearTimers();
    dropPort();
    doc = null;
    acked = false;
    retired = false;
    // 守り: 同じ hostname・https でない組は開かない(呼び出し側の checkEditorTarget に加えて)
    if (!pageOrigin || !isEditorOriginPairAllowed(pageOrigin, location.origin)) {
      drop("origin pair not allowed");
      setState("closed");
      return;
    }
    nonce = randomToken();
    // 同期で開く(押した操作の中で呼ばないと、ポップアップを止められる)。opener を切らない(ページが hello を返す先)
    const next = window.open(buildEditorUrl(pageUrl, nonce).url, name);
    if (!next) {
      // ポップアップを止められた。前に開いた窓がまだあれば、その見張りと離れる前の確かめは窓が閉じるまで続ける
      if (w && w.closed) w = null;
      pruneWindows();
      setState("closed");
      return;
    }
    // 新しい合言葉の hello はまだ受けていない(同じ窓を使い直したときも、前の文書の hello を持ち越さない)
    helloSeen = false;
    w = next;
    if (!opened.includes(next)) opened.push(next);
    if (!listening) {
      window.addEventListener("message", onWindow);
      listening = true;
    }
    setGuard(guardId, { dirty: false, busy: false, prompt: "editorWindow" });
    watchTimer ??= setInterval(watch, WATCH_MS);
    readyTimer = setTimeout(() => {
      readyTimer = null;
      if (!port) setState("timeout");
    }, READY_WAIT_MS);
    setState("waiting");
  }

  open();

  return {
    close() {
      if (disposed) return;
      disposed = true;
      clearTimers();
      dropPort();
      stopWatching();
      if (listening) window.removeEventListener("message", onWindow);
      listening = false;
      w = null;
    },
    retarget(next, nextUrl) {
      if (disposed) return;
      forChange = next;
      if (nextUrl !== undefined && nextUrl !== pageUrl) {
        // 開くページが変わった: 前の窓(同じ名前)の見張りと確かめは open() の中で窓を開けたかに関わらず保つ
        pageUrl = nextUrl;
        pageOrigin = originOf(nextUrl);
        open();
        return;
      }
      if (adopted()) {
        // 同じ port に init を送り直す。ページは受けた init にすぐ ping を返す(裏のタブでも。時計と違い手紙の受け口は間引かれない)。
        // 窓を前に出すよう頼む(ブラウザによっては何も起きない。前に出たページは、表に戻ったことを受けてもすぐ ping を送る)
        sendInit();
        try {
          w?.focus();
        } catch {
          // 窓を前に出せなくても、init は届いている
        }
        // 生存の確認が 12 秒を過ぎていれば(quiet か、見張りの 1 秒の間の connected)、3 秒だけ同じ port の返事を待つ(checking)。
        // 来なければ port を手放して unanswered にする。ここで自動で開き直さない: 押した操作の外の window.open は止められうるうえ、
        // port が残ると次に押しても同じ 3 秒の待ちになり、いつまでも開き直せない。port が無ければ、次の押し直しは押した操作の中で開き直す。
        // 窓は開いたままなので、離れる前の確かめは窓が閉じるまで残る。続けて押しても時計は 1 つ
        if (Date.now() - lastAlive > ALIVE_MS) {
          if (state !== "checking") setState("checking");
          probeTimer ??= setTimeout(() => {
            probeTimer = null;
            dropPort();
            setState("unanswered");
          }, PROBE_WAIT_MS);
        }
        return;
      }
      // ready を待っている間(15 秒以内・読み直しの後の待ち)は、届いた ready に今の対象で init を送る
      if (w && !w.closed && !port && !retired && (readyTimer || rehelloTimer)) return;
      open();
    },
  };
}
