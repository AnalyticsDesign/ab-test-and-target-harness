import { Window as HappyWindow } from "happy-dom";
import { MessageChannel as NodeMessageChannel, type MessagePort as NodeMessagePort } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { editorTrustOf } from "../../core/src/editor-trust";
import { connect } from "../src/editor/channel";
import { parseAdminMessage, type InitMessage } from "../src/editor/messages";
import { parseEditorRequest, parsePreviewHash } from "../src/preview";
import { editValueOf } from "../src/editor/entry";

/**
 * ビジュアルエディタのつなぎ方(spec 4.3・4.8・5.2)。
 * happy-dom 20.12.0 は postMessage の transfer も MessagePort も持たないので、偽の opener が受けた手紙と transfer の並びを見る。
 * 端は Node の MessageChannel を makeChannel で差し込む(偽の opener は端を受け渡さないので、port2 をそのまま管理画面の側の端として使う)。
 * 実ブラウザでの端の受け渡しと寿命は E2E で見る
 */
const N = "AAAAAAAAAAAAAAAAAAAAAA";
const M = "BBBBBBBBBBBBBBBBBBBBBB";
const SITE = "site_1";
const ADMIN = "https://admin.example";
const ENV = { wtt: "editor", v: 1 } as const;

type Posted = { msg: Record<string, unknown>; target: string; transfer: unknown[] };
type FakeOpener = { posted: Posted[]; postMessage(msg: unknown, target: string, transfer?: unknown[]): void };

const fakeOpener = (): FakeOpener => {
  const posted: Posted[] = [];
  return { posted, postMessage: (msg, target, transfer = []) => void posted.push({ msg: msg as Record<string, unknown>, target, transfer }) };
};

/** 端の後始末(開いたままの Node の端は worker を止めない) */
const channels: NodeMessageChannel[] = [];
const extraPorts: NodeMessagePort[] = [];
const makeChannel = (): MessageChannel => {
  const c = new NodeMessageChannel();
  channels.push(c);
  return c as unknown as MessageChannel;
};

/** connect に渡す最小の窓(ページの origin を自由に変えるため。message の受け口だけ本物の EventTarget) */
const fakeWin = (href: string, opener: FakeOpener | null): Window & EventTarget => {
  const t = new EventTarget() as unknown as Record<string, unknown>;
  t.location = new URL(href);
  t.opener = opener;
  return t as unknown as Window & EventTarget;
};

const realTick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** 条件が真になるまで待つ(本物の setTimeout で回す。vi.waitFor は偽の時計を進めてしまうので使わない) */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await realTick(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const ack = (win: EventTarget, init: { source: unknown; origin: string; data?: unknown }): void => {
  const data = init.data === undefined ? { ...ENV, type: "hello-ack", nonce: N } : init.data;
  win.dispatchEvent(new MessageEvent("message", { data, origin: init.origin, source: init.source as MessageEventSource }));
};
const readyOf = (o: FakeOpener): Posted | undefined => o.posted.find((p) => p.msg.type === "ready");

/** 管理画面の側の端(ready に付いてきた端)。受けた手紙を集める */
function adminEnd(o: FakeOpener): { port: NodeMessagePort; got: Array<Record<string, unknown>> } {
  const r = readyOf(o);
  const port = r!.transfer[0] as NodeMessagePort;
  const got: Array<Record<string, unknown>> = [];
  port.on("message", (d: Record<string, unknown>) => void got.push(d));
  return { port, got };
}

type Started = { opener: FakeOpener; win: Window & EventTarget; inits: InitMessage[]; initOrigins: string[]; onClosed: ReturnType<typeof vi.fn>; ch: ReturnType<typeof connect> };
async function start(opts: { href?: string; trust?: string | null; admin?: string; nonce?: string; opener?: FakeOpener | null; doc?: Document } = {}): Promise<Started> {
  const admin = opts.admin || ADMIN;
  const trust = opts.trust === undefined ? await editorTrustOf(SITE, admin) : opts.trust;
  const opener = opts.opener === undefined ? fakeOpener() : opts.opener;
  const win = fakeWin(opts.href || "https://site.test/pricing?utm=x#__ab_preview=~edit." + N, opener);
  const inits: InitMessage[] = [];
  const initOrigins: string[] = [];
  const onClosed = vi.fn();
  // entry.ts と同じく、自分のサイトの init だけを受けたと返す(受けた init にだけ、ページはすぐ ping を返す)
  const onInit = (m: InitMessage, origin: string): boolean => {
    inits.push(m);
    initOrigins.push(origin);
    return m.siteId === SITE;
  };
  const ch = connect({ win, doc: opts.doc || document, nonce: opts.nonce || N, trust, siteId: SITE, modes: ["pick"], makeChannel }, { onInit, onClosed });
  return { opener: opener || fakeOpener(), win, inits, initOrigins, onClosed, ch };
}

/** visibilityState を自由に変えられる最小の document(visibilitychange の受け口だけ本物の EventTarget) */
type FakeDoc = Document & EventTarget & { visibilityState: DocumentVisibilityState };
const fakeDoc = (): FakeDoc => {
  const d = new EventTarget() as unknown as Record<string, unknown>;
  d.visibilityState = "hidden";
  return d as unknown as FakeDoc;
};

/** 正しい hello-ack で ready まで進める */
async function handshake(s: Started, admin = ADMIN): Promise<{ port: NodeMessagePort; got: Array<Record<string, unknown>> }> {
  ack(s.win, { source: s.opener, origin: admin });
  await until(() => !!readyOf(s.opener), "ready");
  return adminEnd(s.opener);
}

/**
 * 「ready が出ない」を確かめる前の待ち。確かめ(SHA-256)は非同期なので、同じ時点で始めた正しいつなぎ方が ready を出し、
 * さらに少し待つまで待つ(確かめの途中に見ると、出ないことを証明しない)
 */
async function settle(): Promise<void> {
  const control = await start();
  ack(control.win, { source: control.opener, origin: ADMIN });
  await until(() => !!readyOf(control.opener), "control ready");
  await realTick(20);
}

const init = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ ...ENV, type: "init", nonce: N, siteId: SITE, mode: "pick", runCode: false, ...extra });

let debug: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  debug = vi.spyOn(console, "debug").mockImplementation(() => {});
});
afterEach(() => {
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  channels.length = 0;
  for (const p of extraPorts) p.close();
  extraPorts.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("parseAdminMessage", () => {
  it("封筒(wtt・v)・知らない type・形の合わない init は null", () => {
    expect(parseAdminMessage({ ...ENV, type: "hello-ack", nonce: N })).toEqual({ ...ENV, type: "hello-ack", nonce: N });
    expect(parseAdminMessage({ ...ENV, type: "pong", nonce: N })).toEqual({ ...ENV, type: "pong", nonce: N });
    expect(parseAdminMessage(init({ forChange: "chg_1", extra: "x" }))).toEqual(init({ forChange: "chg_1" })); // 知らない欄は落とす
    for (const bad of [
      null,
      "x",
      { ...ENV, wtt: "picker", type: "pong", nonce: N },
      { ...ENV, v: 2, type: "pong", nonce: N },
      { ...ENV, type: "show", nonce: N },
      { ...ENV, type: "pong" },
      init({ siteId: 1 }),
      init({ mode: "edit" }),
      init({ runCode: true }),
      init({ forChange: "" }),
      init({ forChange: 5 }),
    ]) {
      expect(parseAdminMessage(bad)).toBeNull();
    }
  });
});

describe("つなぎ方(window の hello / hello-ack / ready)", () => {
  it("editor_message_uses_explicit_target_origin", async () => {
    const s = await start();
    // hello だけが "*"。中身は封筒と合言葉だけ(ページのデータ・URL を含めない)
    expect(s.opener.posted).toEqual([{ msg: { ...ENV, type: "hello", nonce: N }, target: "*", transfer: [] }]);
    const end = await handshake(s);
    expect(s.opener.posted).toHaveLength(2);
    const ready = s.opener.posted[1]!;
    expect(ready.target).toBe(ADMIN); // 確かめた origin
    expect(ready.msg).toEqual({ ...ENV, type: "ready", nonce: N, doc: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), url: "https://site.test/pricing", siteId: SITE, proto: 1, modes: ["pick"] });
    // 端はページが作った MessageChannel の port2 を 1 つだけ付ける
    expect(ready.transfer).toEqual([channels[0]!.port2]);
    // 以後の手紙は port だけ(window の postMessage は増えない)
    s.ch.send({ ...ENV, type: "picked", nonce: N, url: "https://site.test/pricing", selector: "#buy", count: 1, mode: "one", forChange: "chg_1" });
    await until(() => end.got.length === 1, "picked on port");
    expect(end.got[0]).toMatchObject({ type: "picked", selector: "#buy", forChange: "chg_1" });
    end.port.postMessage(init({ forChange: "chg_1" }));
    await until(() => s.inits.length === 1, "init on port");
    expect(s.inits[0]).toEqual(init({ forChange: "chg_1" }));
    expect(s.opener.posted).toHaveLength(2);
    // doc は文書の読み込みごとの乱数
    const other = await start();
    await handshake(other);
    expect(readyOf(other.opener)!.msg.doc).not.toBe(ready.msg.doc);
  });

  it("editor_rejects_opener_not_matching_editor_trust", async () => {
    const s = await start(); // 配信ファイルの editorTrust は ADMIN の値
    ack(s.win, { source: s.opener, origin: "https://evil.example" });
    await settle();
    expect(readyOf(s.opener)).toBeUndefined();
    // 一致しなかった後は、この接続では何も受けない(正しい origin の hello-ack でも)
    ack(s.win, { source: s.opener, origin: ADMIN });
    await settle();
    expect(readyOf(s.opener)).toBeUndefined();
    expect(channels).toHaveLength(2); // 作ったのは settle の 2 回の分だけ(拒んだ接続は端を作らない)
  });

  it("editor_refuses_without_editor_trust", async () => {
    // editorTrust が無い
    expect((await start({ trust: null })).opener.posted).toEqual([]);
    // 開いた窓(opener)が無い: 投げずに何もしない
    expect(() => connect({ win: fakeWin("https://site.test/", null), doc: document, nonce: N, trust: "0".repeat(32), siteId: SITE, modes: ["pick"], makeChannel }, { onInit: () => true, onClosed() {} })).not.toThrow();
    // ページが https でない(localhost / 127.0.0.1 を除く)
    expect((await start({ href: "http://site.test/pricing" })).opener.posted).toEqual([]);
    expect((await start({ href: "http://localhost:3000/pricing" })).opener.posted).toHaveLength(1); // 比べる物: localhost の http は送る
    // crypto.subtle が無い(https でないページの代わり)
    const trust = await editorTrustOf(SITE, ADMIN);
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    expect((await start({ trust })).opener.posted).toEqual([]);
    vi.unstubAllGlobals();
    // 比べる物: 同じ設定で editorTrust と crypto.subtle があれば hello を送る
    expect((await start({ trust })).opener.posted).toEqual([{ msg: { ...ENV, type: "hello", nonce: N }, target: "*", transfer: [] }]);
  });

  it("editor_refuses_same_origin_or_plain_http_admin", async () => {
    // editorTrust はその origin の値と一致する(値の食い違いではなく、origin の組の確かめで断ることを見る)
    const refused: Array<[string, string]> = [
      ["https://site.test/pricing", "https://site.test:8443"], // 同じ hostname(ポート違い)
      ["https://site.test/pricing", "https://site.test"], // 同じ origin
      ["https://site.test/pricing", "http://admin.example"], // 管理画面が https でない
      ["https://site.test/pricing", "http://localhost:8787"], // 片方だけ localhost
      ["http://localhost:3000/pricing", "http://localhost:8787"], // ローカルでも同じ hostname
    ];
    const started: Started[] = [];
    for (const [href, admin] of refused) {
      const s = await start({ href, admin });
      expect(s.opener.posted).toHaveLength(1); // hello は出ている(断るのは hello-ack の確かめ)
      ack(s.win, { source: s.opener, origin: admin });
      started.push(s);
    }
    await settle();
    for (const s of started) expect(readyOf(s.opener)).toBeUndefined();
    // 比べる物: 両方がローカルで hostname が違えば http でもつなぐ
    const local = await start({ href: "http://localhost:3000/pricing", admin: "http://127.0.0.1:8787" });
    await handshake(local, "http://127.0.0.1:8787");
    expect(readyOf(local.opener)!.target).toBe("http://127.0.0.1:8787");
  });

  it("editor_message_rejected_on_origin_window_or_nonce_mismatch(つなぎ方)", async () => {
    const s = await start();
    // origin も editorTrust も正しいが、窓・合言葉・版・type・封筒が合わない hello-ack は捨てる(接続は待ったまま)
    ack(s.win, { source: {}, origin: ADMIN });
    ack(s.win, { source: null, origin: ADMIN });
    ack(s.win, { source: s.opener, origin: ADMIN, data: { ...ENV, type: "hello-ack", nonce: M } });
    ack(s.win, { source: s.opener, origin: ADMIN, data: { ...ENV, v: 2, type: "hello-ack", nonce: N } });
    ack(s.win, { source: s.opener, origin: ADMIN, data: { ...ENV, type: "hello-ackx", nonce: N } });
    ack(s.win, { source: s.opener, origin: ADMIN, data: { wtt: "picker", v: 1, type: "hello-ack", nonce: N } });
    // 確かめの前に届いた init も捨てる
    ack(s.win, { source: s.opener, origin: ADMIN, data: init() });
    await settle();
    expect(readyOf(s.opener)).toBeUndefined();
    expect(s.inits).toEqual([]);
    // 正しい hello-ack なら、それまでの物に関わらずつながる
    await handshake(s);
    expect(s.opener.posted.filter((p) => p.msg.type === "ready")).toHaveLength(1);
    // 確かめの後に window に届いた hello-ack・init は捨てる(ready は 1 回だけ)
    ack(s.win, { source: s.opener, origin: ADMIN });
    ack(s.win, { source: s.opener, origin: ADMIN, data: init({ forChange: "from_window" }) });
    await settle();
    expect(s.opener.posted.filter((p) => p.msg.type === "ready")).toHaveLength(1);
    expect(s.inits).toEqual([]);
  });

  it("移行の前から開いている文書は、新しい管理画面の origin とはつながらず、古い origin とはつながる", async () => {
    const OLD = "https://old-admin.example";
    const NEW = "https://new-admin.example";
    const baked = await editorTrustOf(SITE, OLD); // 移行の前に焼いた配信ファイルのまま
    const a = await start({ trust: baked });
    ack(a.win, { source: a.opener, origin: NEW });
    await settle();
    expect(readyOf(a.opener)).toBeUndefined();
    const b = await start({ trust: baked });
    const end = await handshake(b, OLD);
    expect(readyOf(b.opener)!.target).toBe(OLD);
    // init には、確かめた hello-ack の origin を添えて渡す(帯の「送り先」に出す値)
    end.port.postMessage(init());
    await until(() => b.inits.length === 1, "init on port");
    expect(b.initOrigins).toEqual([OLD]);
  });

  it("確かめの途中で閉じたら ready を送らない", async () => {
    const s = await start();
    ack(s.win, { source: s.opener, origin: ADMIN });
    s.ch.close("user");
    await settle();
    expect(readyOf(s.opener)).toBeUndefined();
  });
});

describe("port の手紙", () => {
  it("editor_message_rejected_on_origin_window_or_nonce_mismatch(port)", async () => {
    const s = await start();
    const end = await handshake(s);
    for (const bad of [
      { ...init(), wtt: "picker" },
      { ...init(), v: 2 },
      init({ nonce: M }),
      { ...ENV, type: "show", nonce: N },
      { ...ENV, type: "hello-ack", nonce: N }, // hello-ack は window だけ
      init({ siteId: undefined }),
      init({ mode: "edit" }),
      init({ runCode: true }),
      init({ forChange: 5 }),
      "init",
    ]) {
      end.port.postMessage(bad);
    }
    end.port.postMessage(init({ forChange: "sentinel" }));
    await until(() => s.inits.length > 0, "sentinel init");
    await realTick(10);
    expect(s.inits).toEqual([init({ forChange: "sentinel" })]);
    // 捨てた手紙は console.debug にだけ残す
    expect(debug.mock.calls.filter((c: unknown[]) => c[1] === "bad message on port" || String(c[1]).startsWith("unexpected"))).toHaveLength(10);
  });

  it("editor_draft_never_reaches_unverified_document", async () => {
    // 段 1 の形: ready の後に同じ窓で文書が作り直された(新しい文書の connect)。管理画面が古い端へ送った init は新しい文書に届かない
    const opener = fakeOpener();
    const oldDoc = await start({ opener });
    const oldEnd = await handshake(oldDoc);
    const newDoc = await start({ opener, nonce: M });
    expect(opener.posted.filter((p) => p.msg.type === "hello")).toHaveLength(2);
    oldEnd.port.postMessage(init({ forChange: "draft" }));
    oldEnd.port.postMessage({ ...init({ forChange: "draft" }), nonce: M });
    // window に届いた init も新しい文書は受けない(確かめの前)
    ack(newDoc.win, { source: opener, origin: ADMIN, data: { ...init({ forChange: "draft" }), nonce: M } });
    await until(() => oldDoc.inits.length === 1, "init on the old document's port");
    await realTick(10);
    expect(newDoc.inits).toEqual([]);
    // 新しい文書は自分の確かめの後に自分の端を作る(古い端は使わない)
    ack(newDoc.win, { source: opener, origin: ADMIN, data: { ...ENV, type: "hello-ack", nonce: M } });
    await until(() => opener.posted.filter((p) => p.msg.type === "ready").length === 2, "new ready");
    const newReady = opener.posted.filter((p) => p.msg.type === "ready")[1]!;
    expect(newReady.transfer).toHaveLength(1);
    expect(newReady.transfer[0]).not.toBe(oldEnd.port);
  });

  it("pong が 2 回続けて来なければ onClosed(来ていれば続く)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    // pong を返す側: 30 秒たっても閉じない
    const alive = await start();
    const aliveEnd = await handshake(alive);
    aliveEnd.port.on("message", (d: Record<string, unknown>) => void (d.type === "ping" && aliveEnd.port.postMessage({ ...ENV, type: "pong", nonce: N })));
    for (let i = 1; i <= 6; i++) {
      vi.advanceTimersByTime(5000);
      await until(() => aliveEnd.got.filter((d) => d.type === "ping").length === i, `ping ${i}`);
      await realTick(10); // pong が届くまで
    }
    expect(alive.onClosed).not.toHaveBeenCalled();
    expect(aliveEnd.got.filter((d) => d.type === "ping")[0]).toEqual({ ...ENV, type: "ping", nonce: N });

    // pong を返さない側
    const s = await start();
    const end = await handshake(s);
    vi.advanceTimersByTime(5000);
    await until(() => end.got.length === 1, "ping 1");
    expect(s.onClosed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5000);
    await until(() => end.got.length === 2, "ping 2");
    expect(s.onClosed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5000);
    expect(s.onClosed).toHaveBeenCalledTimes(1);
    // 閉じた後は ping を送らず、port の手紙も受けない
    vi.advanceTimersByTime(20000);
    end.port.postMessage(init());
    await realTick(20);
    expect(end.got).toHaveLength(2);
    expect(s.inits).toEqual([]);
    expect(s.onClosed).toHaveBeenCalledTimes(1);
  });

  // open() の中(端を作る・ready を送る)で投げても、open のまま残さない(未処理の拒否にもしない)
  it("ready の postMessage が投げたら端を閉じて畳む: 以後 port に何も送らず、ping も始めない", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const opener = fakeOpener();
    let attempted = false;
    const record = opener.postMessage;
    opener.postMessage = (msg, target, transfer) => {
      if ((msg as { type?: string }).type === "ready") {
        attempted = true;
        throw new Error("DataCloneError");
      }
      record(msg, target, transfer);
    };
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const s = await start({ opener });
      ack(s.win, { source: opener, origin: ADMIN });
      await until(() => attempted, "ready attempt");
      await realTick(20);
      const c = channels[channels.length - 1]!;
      const got: unknown[] = [];
      c.port2.on("message", (d) => void got.push(d));
      s.ch.send({ ...ENV, type: "ping", nonce: N });
      s.ch.close("user");
      vi.advanceTimersByTime(20_000);
      await realTick(20);
      expect(got).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      // 起動直後の「つながっていません」のまま(切れたとは言わない)
      expect(s.onClosed).not.toHaveBeenCalled();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("端を作るところで投げても、未処理の拒否にせず畳む(ready を送らない)", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const opener = fakeOpener();
      const trust = await editorTrustOf(SITE, ADMIN);
      const win = fakeWin("https://site.test/pricing#__ab_preview=~edit." + N, opener);
      let made = false;
      const onClosed = vi.fn();
      connect(
        {
          win,
          doc: document,
          nonce: N,
          trust,
          siteId: SITE,
          modes: ["pick"],
          makeChannel: () => {
            made = true;
            throw new Error("no MessageChannel");
          },
        },
        { onInit: () => true, onClosed },
      );
      ack(win, { source: opener, origin: ADMIN });
      await until(() => made, "makeChannel");
      await realTick(20);
      expect(readyOf(opener)).toBeUndefined();
      expect(onClosed).not.toHaveBeenCalled();
      expect(unhandled).not.toHaveBeenCalled();
      expect(debug.mock.calls.some((c: unknown[]) => String(c[1]).includes("ready failed"))).toBe(true);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("表に戻ったとき(visibilitychange で visible・window の focus)、つながっていればすぐ ping を送る。pong の数え方は変えない", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const doc = fakeDoc();
    const s = await start({ doc });
    // つながる前(hello-ack の待ち)は送らない
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    const end = await handshake(s);
    await realTick(20);
    expect(end.got).toEqual([]);
    // 裏に回ったときは送らない
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    await realTick(20);
    expect(end.got).toEqual([]);
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    await until(() => end.got.length === 1, "ping on visible");
    expect(end.got[0]).toEqual({ ...ENV, type: "ping", nonce: N });
    s.win.dispatchEvent(new Event("focus"));
    await until(() => end.got.length === 2, "ping on focus");
    expect(end.got[1]).toEqual({ ...ENV, type: "ping", nonce: N });
    // 表に戻ったときの ping は、pong の待ちの数に入れない(5 秒ごとの ping が 2 回続けて返らないときだけ閉じる)
    vi.advanceTimersByTime(5000);
    vi.advanceTimersByTime(5000);
    await realTick(20);
    expect(s.onClosed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5000);
    expect(s.onClosed).toHaveBeenCalledTimes(1);
    // 閉じた後は受け口を外す(表に戻っても送らない)
    const before = end.got.length;
    doc.dispatchEvent(new Event("visibilitychange"));
    s.win.dispatchEvent(new Event("focus"));
    await realTick(20);
    expect(end.got).toHaveLength(before);
  });

  // 管理画面は、生存の確認が 12 秒を過ぎた後の押し直しで同じ port に init を送り、3 秒だけ返事を待つ。裏のタブは時計が間引かれ、
  // 5 秒ごとの ping は間に合わない(手紙の受け口は間引かれない)ので、受けた init にはその場で ping を 1 通返す
  it("受けた init には、時計を待たずにすぐ ping を 1 通返す(裏のタブでも)。pong の数え方は変えない", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const doc = fakeDoc(); // hidden のまま
    const s = await start({ doc });
    const end = await handshake(s);
    end.port.postMessage(init({ forChange: "chg_1" }));
    await until(() => end.got.length === 1, "ping for init");
    await realTick(20);
    expect(end.got).toEqual([{ ...ENV, type: "ping", nonce: N }]);
    // 押し直すたびに 1 通(この ping は pong の待ちの数に入れない)
    end.port.postMessage(init({ forChange: "chg_2" }));
    end.port.postMessage(init({ forChange: "chg_3" }));
    await until(() => end.got.length === 3, "ping for each init");
    vi.advanceTimersByTime(5000);
    vi.advanceTimersByTime(5000);
    await realTick(20);
    expect(s.onClosed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5000);
    expect(s.onClosed).toHaveBeenCalledTimes(1);
  });

  it("捨てる init(封筒・合言葉・mode・形の違い、別のサイト)には ping を返さない", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const s = await start();
    const end = await handshake(s);
    for (const bad of [
      { ...init(), wtt: "picker" },
      { ...init(), v: 2 },
      init({ nonce: M }),
      init({ mode: "edit" }),
      init({ mode: "view" }),
      init({ runCode: true }),
      init({ siteId: undefined }),
      init({ forChange: 5 }),
      init({ siteId: "site_other" }), // 形は合うが別のサイト(onInit が断る)
    ]) {
      end.port.postMessage(bad);
    }
    // 比べる物: 最後の正しい init にだけ 1 通(port の手紙は送った順に届く)
    end.port.postMessage(init());
    await until(() => s.inits.length === 2, "other-site and valid init");
    await realTick(20);
    expect(end.got).toEqual([{ ...ENV, type: "ping", nonce: N }]);
  });

  it("window に届いた init(確かめの前・後)、閉じた後・切れた後の init には ping を返さない", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    // 確かめの前(hello-ack の待ち)に window に届いた init: ready も ping も出ない
    const before = await start();
    ack(before.win, { source: before.opener, origin: ADMIN, data: init() });
    await realTick(20);
    expect(readyOf(before.opener)).toBeUndefined();
    // 確かめの後に window に届いた init
    const s = await start();
    const end = await handshake(s);
    ack(s.win, { source: s.opener, origin: ADMIN, data: init() });
    await realTick(20);
    expect(end.got).toEqual([]);
    expect(s.inits).toEqual([]);
    // close の後: closing だけ
    s.ch.close("user");
    end.port.postMessage(init());
    await realTick(20);
    expect(end.got).toEqual([{ ...ENV, type: "closing", nonce: N, reason: "user" }]);
    // pong が途絶えて切れた後: 5 秒ごとの ping 2 通だけ
    const lost = await start();
    const lostEnd = await handshake(lost);
    for (let i = 0; i < 3; i++) vi.advanceTimersByTime(5000);
    expect(lost.onClosed).toHaveBeenCalledTimes(1);
    lostEnd.port.postMessage(init());
    await realTick(20);
    expect(lostEnd.got).toEqual([
      { ...ENV, type: "ping", nonce: N },
      { ...ENV, type: "ping", nonce: N },
    ]);
  });

  it("close の後は visibilitychange・focus の受け口を外す", async () => {
    const doc = fakeDoc();
    const s = await start({ doc });
    await handshake(s);
    const offDoc = vi.spyOn(doc, "removeEventListener");
    const offWin = vi.spyOn(s.win, "removeEventListener");
    s.ch.close("user");
    expect(offDoc.mock.calls.map((c) => c[0])).toContain("visibilitychange");
    expect(offWin.mock.calls.map((c) => c[0])).toContain("focus");
  });

  it("close は port で closing を送り、ping を止める(1 回だけ)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const s = await start();
    const end = await handshake(s);
    s.ch.close("unload");
    s.ch.close("user");
    await until(() => end.got.length === 1, "closing");
    expect(end.got[0]).toEqual({ ...ENV, type: "closing", nonce: N, reason: "unload" });
    vi.advanceTimersByTime(20000);
    s.ch.send({ ...ENV, type: "ping", nonce: N });
    await realTick(20);
    expect(end.got).toHaveLength(1);
    expect(s.onClosed).not.toHaveBeenCalled();
  });
});

describe("entry.ts(帯とつなぎ方を結ぶ)", () => {
  type EntryPage = {
    win: Window & typeof globalThis;
    doc: Document;
    opener: FakeOpener;
    root: () => ShadowRoot;
    reload: ReturnType<typeof vi.fn>;
    close: () => Promise<void>;
  };
  const pages: EntryPage[] = [];

  /** 文書ごとに別の happy-dom の窓を作る(hashchange などの受け口がテストをまたいで残らないように) */
  async function openPage(opts: { siteId?: string; trust?: string | null; boot?: unknown } = {}): Promise<EntryPage> {
    const hw = new HappyWindow({ url: `https://site.test/pricing?utm=x#__ab_preview=~edit.${N}` });
    const win = hw as unknown as EntryPage["win"];
    const doc = hw.document as unknown as Document;
    doc.body.innerHTML = `<main><button id="buy">買う</button><p class="note">x</p></main>`;
    const opener = fakeOpener();
    Object.defineProperty(win, "opener", { value: opener, configurable: true });
    const trust = opts.trust === undefined ? await editorTrustOf(opts.siteId || SITE, ADMIN) : opts.trust;
    (win as unknown as Record<string, unknown>).__WTT_BOOT__ = opts.boot !== undefined ? opts.boot : { config: { siteId: opts.siteId || SITE }, settings: {}, apiBase: "https://api.test", editorTrust: trust };
    const reload = vi.fn();
    Object.defineProperty(win.location, "reload", { value: reload, configurable: true });
    const shadow = vi.spyOn(hw.Element.prototype, "attachShadow");
    await import("../src/editor/entry");
    const api = (self as unknown as { __WTT_EDITOR__: { boot(o: unknown): void } }).__WTT_EDITOR__;
    api.boot({ nonce: N, doc, getNonce: () => null });
    // happy-dom の窓どうしで Element の prototype を分け合うので、この boot で作った帯の Shadow だけを取って spy を外す
    const root = shadow.mock.results[shadow.mock.results.length - 1]!.value as ShadowRoot;
    shadow.mockRestore();
    const page: EntryPage = {
      win,
      doc,
      opener,
      root: () => root,
      reload,
      close: async () => {
        for (const p of opener.posted) for (const t of p.transfer) extraPorts.push(t as NodeMessagePort);
        await hw.happyDOM.close();
      },
    };
    pages.push(page);
    return page;
  }
  afterEach(async () => {
    for (const p of pages) await p.close();
    pages.length = 0;
  });

  const btn = (p: EntryPage, label: string): HTMLButtonElement | undefined => Array.from(p.root().querySelectorAll("button")).find((b) => b.textContent === label);
  /** 「管理画面とはつながっていません」が見えていて、送るボタンが隠れている */
  const disconnected = (p: EntryPage): boolean => !(p.root().querySelector(".conn") as HTMLElement).hidden && !!btn(p, "管理画面に送る")!.hidden;
  const trustedClick = (p: EntryPage, el: Element): void => {
    const e = new p.win.MouseEvent("click", { bubbles: true, cancelable: true, composed: true }) as unknown as Event;
    Object.defineProperty(e, "isTrusted", { value: true });
    el.dispatchEvent(e);
  };
  async function connected(p: EntryPage): Promise<{ port: NodeMessagePort; got: Array<Record<string, unknown>> }> {
    expect(p.opener.posted[0]).toEqual({ msg: { ...ENV, type: "hello", nonce: N }, target: "*", transfer: [] });
    p.win.dispatchEvent(new p.win.MessageEvent("message", { data: { ...ENV, type: "hello-ack", nonce: N }, origin: ADMIN, source: p.opener as never }) as unknown as Event);
    await until(() => !!readyOf(p.opener), "ready");
    return adminEnd(p.opener);
  }

  it("起動の直後は「つながっていません」の帯。正しい init で送れるようになり、picked に今の forChange を付ける", async () => {
    const p = await openPage();
    expect(p.doc.querySelector("wtt-editor")).not.toBeNull();
    expect(disconnected(p)).toBe(true);
    const end = await connected(p);
    expect(disconnected(p)).toBe(true); // ready だけではまだ(init を待つ)
    end.port.postMessage(init({ forChange: "chg_1" }));
    await until(() => !disconnected(p), "connected bar");
    // 送り先には、確かめた hello-ack の origin を出す
    const shown = (): string[] => Array.from(p.root().querySelectorAll("p")).filter((e) => !(e as HTMLElement).hidden).map((e) => e.textContent || "");
    expect(shown()).toContain("送り先: " + ADMIN);
    trustedClick(p, p.doc.getElementById("buy")!);
    btn(p, "管理画面に送る")!.click();
    await until(() => end.got.some((d) => d.type === "picked"), "picked");
    expect(end.got.find((d) => d.type === "picked")).toEqual({ ...ENV, type: "picked", nonce: N, url: "https://site.test/pricing", selector: "#buy", count: 1, mode: "one", forChange: "chg_1" });
    // 別のカードで押し直した: 同じ port で init が来て送り先が変わる(帯は作り直さない)
    end.port.postMessage(init({ forChange: "chg_2" }));
    await realTick(20);
    btn(p, "管理画面に送る")!.click();
    await until(() => end.got.filter((d) => d.type === "picked").length === 2, "second picked");
    expect(end.got.filter((d) => d.type === "picked")[1]).toMatchObject({ forChange: "chg_2" });
    expect(p.doc.querySelectorAll("wtt-editor")).toHaveLength(1);
  });

  it("pong が途絶えたら帯を「管理画面とのつながりが切れました」にし、送るボタンを隠す(起動直後の「つながっていません」と区別する)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const p = await openPage();
    const end = await connected(p);
    end.port.postMessage(init({ forChange: "chg_1" }));
    await until(() => !disconnected(p), "connected bar");
    const visible = (): string[] => Array.from(p.root().querySelectorAll("p")).filter((e) => !(e as HTMLElement).hidden).map((e) => e.textContent || "");
    for (let i = 0; i < 3; i++) vi.advanceTimersByTime(5000); // pong を返さない
    await until(() => visible().includes("管理画面とのつながりが切れました"), "lost bar");
    expect(visible()).not.toContain("管理画面とはつながっていません");
    expect(btn(p, "管理画面に送る")!.hidden).toBe(true);
    expect(visible().some((t) => t.startsWith("送り先"))).toBe(false);
    // 選ぶ・コピーは続けて使える
    expect(btn(p, "コピー")!.hidden).toBe(false);
  });

  it("init.siteId が違えば帯は「つながっていません」のまま", async () => {
    const p = await openPage();
    const end = await connected(p);
    end.port.postMessage(init({ siteId: "site_other", forChange: "chg_1" }));
    await realTick(20);
    expect(disconnected(p)).toBe(true);
    end.port.postMessage(init({ forChange: "chg_1" })); // 比べる物
    await until(() => !disconnected(p), "connected bar");
  });

  it("帯を送れるようにした init にだけ、すぐ ping を返す(別のサイト・window の init には返さない)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const p = await openPage();
    const end = await connected(p);
    p.win.dispatchEvent(new p.win.MessageEvent("message", { data: init({ forChange: "x" }), origin: ADMIN, source: p.opener as never }) as unknown as Event);
    end.port.postMessage(init({ siteId: "site_other", forChange: "chg_1" }));
    await realTick(20);
    expect(disconnected(p)).toBe(true);
    expect(end.got).toEqual([]);
    end.port.postMessage(init({ forChange: "chg_1" }));
    await until(() => end.got.length === 1, "ping for init");
    expect(disconnected(p)).toBe(false);
    expect(end.got).toEqual([{ ...ENV, type: "ping", nonce: N }]);
  });

  it("window に届いた init で帯は変わらない", async () => {
    const p = await openPage();
    const end = await connected(p);
    p.win.dispatchEvent(new p.win.MessageEvent("message", { data: init({ forChange: "x" }), origin: ADMIN, source: p.opener as never }) as unknown as Event);
    await realTick(20);
    expect(disconnected(p)).toBe(true);
    end.port.postMessage(init()); // 比べる物
    await until(() => !disconnected(p), "connected bar");
  });

  it("editorTrust が無い・形が違う・boot payload が壊れている文書は、コピーだけの帯で hello を送らない", async () => {
    for (const opts of [{ trust: null }, { trust: "NOT-HEX" }, { boot: null }, { boot: { config: {} } }]) {
      const p = await openPage(opts);
      expect(p.doc.querySelector("wtt-editor")).not.toBeNull();
      expect(disconnected(p)).toBe(true);
      expect(p.opener.posted).toEqual([]);
    }
  });

  it("「閉じる」は port で closing(user)を送り、ページを離れるときは closing(unload)", async () => {
    const p = await openPage();
    const end = await connected(p);
    end.port.postMessage(init());
    await until(() => !disconnected(p), "connected bar");
    btn(p, "閉じる")!.click();
    await until(() => end.got.some((d) => d.type === "closing"), "closing");
    expect(end.got.filter((d) => d.type === "closing")).toEqual([{ ...ENV, type: "closing", nonce: N, reason: "user" }]);
    expect(p.doc.querySelector("wtt-editor")).toBeNull();

    const q = await openPage();
    const qEnd = await connected(q);
    qEnd.port.postMessage(init());
    await until(() => !disconnected(q), "connected bar");
    q.win.dispatchEvent(new q.win.Event("pagehide") as unknown as Event);
    await until(() => qEnd.got.some((d) => d.type === "closing"), "closing on unload");
    expect(qEnd.got.filter((d) => d.type === "closing")).toEqual([{ ...ENV, type: "closing", nonce: N, reason: "unload" }]);
    // bfcache から戻っても、届かない「管理画面に送る」を出さない
    expect(disconnected(q)).toBe(true);
    expect(Array.from(q.root().querySelectorAll("p")).some((e) => !(e as HTMLElement).hidden && (e.textContent || "").startsWith("送り先"))).toBe(false);
  });

  it("帯を閉じた後も hashchange で ~edit. の値が変われば読み直す", async () => {
    const p = await openPage();
    btn(p, "閉じる")!.click();
    expect(p.doc.querySelector("wtt-editor")).toBeNull();
    const hashTo = (h: string): void => {
      p.win.location.hash = h;
      p.win.dispatchEvent(new p.win.HashChangeEvent("hashchange") as unknown as Event);
    };
    hashTo("#section"); // ~edit. の無いアンカー(ハッシュで画面を切り替えるページ)は読み直さない
    hashTo(`#__ab_preview=~edit.${N}`); // 同じ値
    hashTo(`#__ab_preview~edit.${M}`); // `=` を欠く形は入口ではない
    expect(p.reload).not.toHaveBeenCalled();
    hashTo(`#__ab_preview=~edit.${M}`); // 押し直し
    expect(p.reload).toHaveBeenCalled();
  });

  it("hashchange の ~edit. の読み方はプレビューの別ファイルと同じ", () => {
    for (const h of [
      `#__ab_preview=~edit.${N}`,
      `#__ab_preview=exp:B,~edit.${N}.${M}`,
      `#__ab_preview=~edit.${N}.short`,
      `#__ab_preview=~edit.short,~edit.${N}`,
      `#__ab_preview=~edit.${M},~edit.${N}`,
      `#__ab_preview~edit.${N}`,
      "#section",
      "",
    ]) {
      const p = parseEditorRequest(parsePreviewHash(h).requests);
      expect(editValueOf(h)).toBe(p ? p.nonce + (p.reload ? "." + p.reload : "") : null);
    }
  });
});
