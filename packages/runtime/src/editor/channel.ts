// ビジュアルエディタ: 管理画面とのつなぎ方(ビジュアルエディタの spec 4.3・4.8・5.2)
// 0. 自分の確かめ(editorTrust・crypto.subtle・https・opener)が済まなければ hello も送らない
// 1. hello を opener へ targetOrigin "*" で送る(中身は封筒と合言葉だけ)
// 2. opener からの hello-ack の origin で editorTrust を計算し、配信ファイルの値と一致したときだけ、
//    この文書が作った MessageChannel の端を ready に付けてその origin へ送る。一致しなければ以後この窓とはつながらない
// 3. 以後の手紙は自分の端(port1)だけで受け送る。window に届いた手紙は捨てる
// core の index は zod を引き込むので、zod の無いファイルから直接読む(embed.mjs が bundle の zod を落とす)
import { editorTrustOf, isEditorOriginPairAllowed } from "../../../core/src/editor-trust";
import { ENVELOPE, parseAdminMessage, type EditorMode, type InitMessage, type PageToAdmin } from "./messages";

export type ChannelEnv = {
  win: Window;
  doc: Document;
  /** フラグメントの `~edit.<n>` の `<n>`(合言葉) */
  nonce: string;
  /** 配信ファイルに焼いた editorTrust。無ければつながらない */
  trust: string | null;
  siteId: string;
  modes: ["pick"];
  makeChannel?: () => MessageChannel;
};
/**
 * onInit の adminOrigin: 確かめが済んだ hello-ack の origin(ready を送った先。帯の「送り先」に出す)。
 * 戻り値: その init を受けた(帯を送れるようにした)か。受けた init にだけ、すぐ ping を 1 通返す
 */
export type ChannelHandlers = { onInit(m: InitMessage, adminOrigin: string): boolean; onClosed(): void };
export type Channel = { send(m: PageToAdmin): void; close(reason: "user" | "unload"): void };

/** 生存の確かめ(ping)の間隔。pong が 2 回続けて来なければ閉じたとみなす */
const PING_MS = 5000;
const MAX_MISSED = 2;
const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

/** 捨てた手紙は console.debug だけ(画面にもページにも出さない) */
const drop = (why: string): void => console.debug("[wtt-editor] dropped message:", why);

/** 16 バイトの乱数の base64url(22 字) */
function randomId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode.apply(null, Array.from(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 送る URL はクエリ・断片を落とした形(spec 4.3) */
export const pageUrl = (loc: Location): string => loc.origin + loc.pathname;

export function connect(env: ChannelEnv, handlers: ChannelHandlers): Channel {
  const { win, nonce, trust, siteId } = env;
  const loc = win.location;
  // opener は 0 の時点で控える(以後の event.source はこの窓とだけ比べる)
  const opener = win.opener as Window | null;
  // waiting: hello-ack を待つ / verifying: editorTrust を計算中 / open: port でつながった / done: 閉じた・断った
  let state: "waiting" | "verifying" | "open" | "done" = "done";
  let port: MessagePort | null = null;
  /** 確かめが済んで ready を送った先の origin */
  let peer = "";
  let timer: ReturnType<typeof setInterval> | 0 = 0;
  let missed = 0;

  const env1 = (): { wtt: "editor"; v: 1; nonce: string } => ({ ...ENVELOPE, nonce });
  const post = (m: PageToAdmin): void => {
    if (state === "open" && port) port.postMessage(m);
  };
  /**
   * 表に戻った(visibilitychange で visible・window の focus): すぐ ping を送る。裏のタブは時計が間引かれ、管理画面の生存の期限に届かないため。
   * missed は数えない(戻ったときは両方の手紙が出るので、数えると pong の遅れで閉じてしまう)
   */
  const wake = (): void => {
    if (env.doc.visibilityState === "visible") post({ ...env1(), type: "ping" });
  };
  /** つながりを畳む(window の受け口・表に戻ったときの受け口・ping・端をすべて外す) */
  const stop = (): void => {
    state = "done";
    win.removeEventListener("message", onWindow);
    win.removeEventListener("focus", wake);
    env.doc.removeEventListener("visibilitychange", wake);
    if (timer) clearInterval(timer);
    timer = 0;
    if (port) {
      port.onmessage = null;
      port.close();
      port = null;
    }
  };

  /** 2: window の手紙は opener からの hello-ack だけを見る(確かめが済むまで・済んだ後もほかは捨てる) */
  function onWindow(e: MessageEvent): void {
    const d = e.data as { wtt?: unknown } | null;
    const ours = !!d && typeof d === "object" && d.wtt === "editor";
    if (state !== "waiting") return void (ours && drop("window message while " + state));
    if (e.source !== opener) return void (ours && drop("source is not the opener"));
    const m = parseAdminMessage(d);
    if (!m || m.type !== "hello-ack" || m.nonce !== nonce) return void (ours && drop("not a hello-ack for this nonce"));
    const origin = e.origin;
    // ここから先は一致しなければ断る(この接続では以後何も受けない)
    if (!isEditorOriginPairAllowed(loc.origin, origin)) return void (drop("origin pair not allowed"), stop());
    state = "verifying";
    editorTrustOf(siteId, origin).then(
      (v) => (v === trust ? open(origin) : (drop("editorTrust mismatch"), stop())),
      () => (drop("editorTrust failed"), stop()),
    );
  }

  /** 3: 確かめた文書自身が端を作り、片方を ready に付けて確かめた origin へ送る */
  function open(origin: string): void {
    if (state !== "verifying" || !opener) return; // 確かめの途中で閉じた
    win.removeEventListener("message", onWindow);
    try {
      const ch = (env.makeChannel || (() => new MessageChannel()))();
      port = ch.port1;
      port.onmessage = onPort;
      peer = origin;
      state = "open";
      const ready: PageToAdmin = { ...env1(), type: "ready", doc: randomId(), url: pageUrl(loc), siteId, proto: 1, modes: env.modes as EditorMode[] };
      opener.postMessage(ready, origin, [ch.port2]);
    } catch {
      // 端を作れない・送れない(opener が閉じた直後など): open のまま残さず畳む。つながっていないので onClosed は呼ばない
      return void (drop("ready failed"), stop());
    }
    win.addEventListener("focus", wake);
    env.doc.addEventListener("visibilitychange", wake);
    timer = setInterval(() => {
      if (missed >= MAX_MISSED) {
        stop();
        handlers.onClosed();
        return;
      }
      missed++;
      post({ ...env1(), type: "ping" });
    }, PING_MS);
  }

  /**
   * port の手紙: 封筒・合言葉・本文の形が合う init と pong だけ。
   * 受けた init にはすぐ ping を返す: 管理画面は生存の確認が 12 秒を過ぎた後の押し直しで同じ port に init を送り、3 秒だけ返事を待つ。
   * 裏のタブは時計(5 秒ごとの ping)が間引かれて間に合わないが、手紙の受け口は間引かれない。missed は数えない(wake と同じ)
   */
  function onPort(e: MessageEvent): void {
    const m = parseAdminMessage(e.data);
    if (!m || m.nonce !== nonce) return drop("bad message on port");
    if (m.type === "pong") missed = 0;
    else if (m.type === "init") handlers.onInit(m, peer) && post({ ...env1(), type: "ping" });
    else drop("unexpected " + m.type + " on port");
  }

  // 0: 自分の確かめ
  const pageOk = loc.protocol === "https:" || (loc.protocol === "http:" && LOCAL_HOSTS.includes(loc.hostname));
  const subtle = typeof crypto !== "undefined" && !!crypto.subtle;
  if (trust && subtle && pageOk && opener) {
    state = "waiting";
    win.addEventListener("message", onWindow);
    // 1: hello(中身は封筒と合言葉だけ)
    opener.postMessage({ ...env1(), type: "hello" }, "*");
  }

  return {
    send: post,
    close(reason) {
      post({ ...env1(), type: "closing", reason });
      stop();
    },
  };
}
