import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { DEPLOY_HISTORY_DAYS, DEPLOY_HISTORY_LIMIT, editorTrustOf, parseCompiledConfig, SITE_REMOVED_SEQ, staticInputDigest, staticPaths, type CompiledConfig, type CompiledConfigV2 } from "@wtt/core";
import { COMPILED_V2 } from "../../../packages/core/test/fixtures/compiled-v2";
import type { DeployInput } from "../src/cf-api";
import { DeployQueueLogic, REBAKE_ALARM_MS, RETRY_DELAYS_MS, SAFETY_ALARM_MS, TRUST_HASH_BATCH, type QueueStorage, type RuntimeBundle } from "../src/queue";

/** DO の storage の代わり(KV の API と alarm だけ) */
class MemStorage implements QueueStorage {
  data = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(k: string) { return structuredClone(this.data.get(k)) as T | undefined; }
  async put<T>(k: string, v: T) { this.data.set(k, structuredClone(v)); }
  async delete(k: string) { return this.data.delete(k); }
  async getAlarm() { return this.alarm; }
  async setAlarm(at: number) { this.alarm = at; }
  async deleteAlarm() { this.alarm = null; }
}

const CONFIG: CompiledConfig = {
  schemaVersion: 3, version: 1, siteId: "site_a", siteSalt: "s", needsProfile: false,
  patterns: {}, prehide: {}, exposureSelectors: {}, goals: [], experiments: [], exposurePayloads: {},
};
const cfgOf = (siteId: string, version: number): CompiledConfig => ({ ...CONFIG, siteId, version });
const settingsOf = (siteId: string) => ({ settingsVersion: 1, siteId });
const req = (siteId: string, epoch: number, seq: number, version = seq) => ({
  protocol: 1 as const, siteId, generation: { epoch, seq }, config: cfgOf(siteId, version), settings: settingsOf(siteId), apiBase: "https://edge.example",
});
/** まとめた依頼(redeploySites)の通常の要素(protocol と force を持たない) */
const el = (siteId: string, epoch: number, seq: number, version = seq) => {
  const { protocol: _protocol, ...site } = req(siteId, epoch, seq, version);
  return site;
};
/** req(siteId, …, version) で送った入力の digest(7o K23) */
const dig = (siteId: string, version: number) => staticInputDigest({ config: cfgOf(siteId, version), settings: settingsOf(siteId), apiBase: "https://edge.example" });
const RT: RuntimeBundle = { source: "/*RT1*/", hash: "rt1", previewSource: "/*PV1*/", previewHash: "pv1", editorSource: "/*ED1*/", editorHash: "ed1" };
const RT2: RuntimeBundle = { source: "/*RT2*/", hash: "rt2", previewSource: "/*PV2*/", previewHash: "pv2", editorSource: "/*ED2*/", editorHash: "ed2" };

let storage: MemStorage;
let deploys: DeployInput[];
let failNext: number;
let now: number;
/** 偽の API の応答を止めておく(gate が解けるまで deploy が返らない)。deployStarted は API の呼び出しに入ったときに呼ぶ */
let gate: Promise<void> | null;
let deployStarted: (() => void) | null;
let errSpy: MockInstance<typeof console.error>;
/** editorTrust の計算(SHA-256)を呼んだ回数(siteId@adminOrigin)。trustFail が立っていれば失敗させる */
let trustCalls: string[];
let trustFail: boolean;
/** n 回目(1 始まり)の計算だけを失敗させる(0 = 使わない。trustCalls の通し番号で数える) */
let trustFailAt: number;
/**
 * 計算を止めておく(origin の計算だけ、release が呼ばれるまで返らない)。started は止めた計算に入ったときに解ける。
 * ロックの外で計算していることを確かめるため
 */
let trustGate: { origin: string; started: Promise<void>; release: () => void; onStart: () => void; wait: Promise<void> } | null;
function gateTrust(origin: string) {
  let onStart!: () => void;
  let release!: () => void;
  const started = new Promise<void>((r) => (onStart = r));
  const wait = new Promise<void>((r) => (release = r));
  trustGate = { origin, started, release, onStart, wait };
  return trustGate;
}
const countingTrust = async (siteId: string, adminOrigin: string) => {
  trustCalls.push(`${siteId}@${adminOrigin}`);
  if (trustFail || (trustFailAt > 0 && trustCalls.length === trustFailAt)) throw new Error("trust failed");
  const g = trustGate;
  if (g && g.origin === adminOrigin) {
    g.onStart();
    await g.wait;
  }
  return editorTrustOf(siteId, adminOrigin);
};
/** trustHashBatch = 1 回の instanceStatus({ adminOrigin }) で計算する SHA-256 の上限(省けば既定の TRUST_HASH_BATCH) */
function makeQueue(runtime = RT, rebakeBatch = 2, trustHashBatch?: number) {
  return new DeployQueueLogic({
    storage, runtime, rebakeBatch, now: () => now, editorTrustOf: countingTrust,
    ...(trustHashBatch !== undefined ? { trustHashBatch } : {}),
    deploy: async (input) => {
      deployStarted?.();
      if (gate) await gate;
      if (failNext > 0) { failNext--; throw new Error("HTTP 503"); }
      deploys.push(input);
      return { uploadedFiles: 0, buckets: 0, apiCalls: 2 };
    },
  });
}
/** 最後のデプロイの manifest から、Site のファイルの中身(焼いた bootstrap)を読む */
async function servedText(siteId: string): Promise<string | null> {
  const last = deploys.at(-1);
  const e = last?.manifest[staticPaths.site(siteId)];
  if (!e) return null;
  return Buffer.from(await last!.contentOf(e.hash), "base64").toString("utf8");
}

/** 更新前の DO の形にする: index・deployed・履歴の記録から digest を消す(7o K23 の古い記録) */
function stripDigests(): void {
  const strip = <T extends object>(v: T) => { const { digest: _d, ...rest } = v as T & { digest?: string }; return rest; };
  const index = storage.data.get("index") as Array<[string, object]>;
  storage.data.set("index", index.map(([id, e]) => [id, strip(e)]));
  const deployed = storage.data.get("deployed") as { key: string | null; sites: Array<[string, object]> } | undefined;
  if (deployed) storage.data.set("deployed", { ...deployed, sites: deployed.sites.map(([id, d]) => [id, strip(d)]) });
  for (const [k, v] of storage.data) {
    if (k.startsWith("history:")) { const h = v as { entries: object[]; truncated: boolean }; storage.data.set(k, { ...h, entries: h.entries.map(strip) }); }
  }
}

beforeEach(() => {
  storage = new MemStorage(); deploys = []; failNext = 0; now = 1_000_000; gate = null; deployStarted = null; trustCalls = []; trustFail = false; trustFailAt = 0; trustGate = null;
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {}); // 配置の失敗のログ(K15)をテストの出力に出さない
});
afterEach(() => vi.restoreAllMocks());

describe("DeployQueueLogic", () => {
  it("1 Site の依頼を焼いてデプロイし、deployed を返す。manifest にはプレビューのファイルも入る", async () => {
    const q = makeQueue();
    const r = await q.redeploySite(req("site_a", 10, 1));
    const d = await dig("site_a", 1);
    expect(r).toEqual({ state: "deployed", accepted: { epoch: 10, seq: 1 }, deployed: { epoch: 10, seq: 1 }, deployedAt: new Date(now).toISOString(), acceptedDigest: d, deployedDigest: d });
    expect(Object.keys(deploys[0]!.manifest).sort()).toEqual([staticPaths.preview("pv1"), staticPaths.editor("ed1"), staticPaths.site("site_a")].sort());
    const text = (await servedText("site_a"))!;
    expect(text.startsWith("/* AB Test and Target Harness bootstrap (site site_a, config v1, runtime rt1) */")).toBe(true);
    expect(text).toContain('"apiBase":"https://edge.example"');
    expect(text.endsWith("/*RT1*/")).toBe(true);
  });

  it("static_requests_out_of_order_keep_newest", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 2, 2)); // 新しい方が先に届く
    const late = await q.redeploySite(req("site_a", 10, 1, 1)); // 古い依頼が遅れて届く
    const d2 = await dig("site_a", 2); // 残った(新しいほうの)入力の digest。捨てた古い依頼の digest ではない(triage S2-F2)
    expect(late).toEqual({ state: "deployed", accepted: { epoch: 10, seq: 2 }, deployed: { epoch: 10, seq: 2 }, deployedAt: new Date(now).toISOString(), acceptedDigest: d2, deployedDigest: d2 }); // 新しい中身が配られている
    expect(await q.siteStatus("site_a")).toMatchObject({ acceptedDigest: d2, deployedDigest: d2 });
    expect(await servedText("site_a")).toContain("config v2");
    expect(deploys).toHaveLength(1); // 古い依頼ではデプロイしない(中身が変わらない)
  });

  it("中身が同じなら API を呼ばずに世代だけ進める", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 1, 1));
    const r = await q.redeploySite(req("site_a", 10, 2, 1)); // 同じ config(設定の保存で bootstrap に焼く値が変わらなかった等)
    const d = await dig("site_a", 1);
    expect(r).toEqual({ state: "deployed", accepted: { epoch: 10, seq: 2 }, deployed: { epoch: 10, seq: 2 }, deployedAt: new Date(now).toISOString(), acceptedDigest: d, deployedDigest: d });
    expect(deploys).toHaveLength(1);
  });

  it("並行した依頼は直列に流れ、最後のデプロイに両方の Site が入る", async () => {
    const q = makeQueue();
    const [a, b] = await Promise.all([q.redeploySite(req("site_a", 10, 1)), q.redeploySite(req("site_b", 20, 1))]);
    expect(a.state).toBe("deployed");
    expect(b.state).toBe("deployed");
    expect(Object.keys(deploys.at(-1)!.manifest)).toEqual(expect.arrayContaining([staticPaths.site("site_a"), staticPaths.site("site_b")]));
  });

  it("deploy_failure_schedules_retry_and_retry_succeeds", async () => {
    const q = makeQueue();
    failNext = 1;
    const r = await q.redeploySite(req("site_a", 10, 1));
    expect(r.state).toBe("pending");
    expect(r.deployed).toBeNull();
    expect(r.error).toContain("503");
    expect(storage.alarm).toBe(now + RETRY_DELAYS_MS[0]!);
    expect(r.accepted).toEqual({ epoch: 10, seq: 1 }); // 受け付けは済んでいる(alarm で再試行する)
    const d = await dig("site_a", 1);
    expect(await q.siteStatus("site_a")).toEqual({ accepted: { epoch: 10, seq: 1 }, deployed: null, deployedAt: null, history: [], historyFrom: null, pending: true, lastError: expect.stringContaining("503"), acceptedDigest: d }); // 配っていないので deployedDigest は無い
    now += RETRY_DELAYS_MS[0]!;
    await q.tick(); // alarm
    // deployedAt は依頼の時刻ではなく、デプロイが成功した時刻
    const at = new Date(now).toISOString();
    expect(await q.siteStatus("site_a")).toEqual({ accepted: { epoch: 10, seq: 1 }, deployed: { epoch: 10, seq: 1 }, deployedAt: at, history: [{ generation: { epoch: 10, seq: 1 }, deployedAt: at, digest: d }], historyFrom: null, pending: false, lastError: null, acceptedDigest: d, deployedDigest: d }); // 切り詰めていないので null
    expect(storage.alarm).toBeNull(); // 片づいたら alarm を消す
  });

  it("static_status_deployed_at_follows_deployed_generation", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 1, 1));
    const t1 = new Date(now).toISOString();
    expect((await q.siteStatus("site_a")).deployedAt).toBe(t1);

    now += 60_000;
    await q.redeploySite(req("site_b", 20, 1)); // 他の Site のためのデプロイ。site_a の世代は同じなので時刻は動かない
    expect((await q.siteStatus("site_a")).deployedAt).toBe(t1);
    expect((await q.siteStatus("site_b")).deployedAt).toBe(new Date(now).toISOString());

    now += 60_000;
    failNext = 1;
    await q.redeploySite(req("site_a", 10, 2, 2)); // デプロイの失敗では、配られている世代も時刻も前のまま
    expect(await q.siteStatus("site_a")).toMatchObject({ deployed: { epoch: 10, seq: 1 }, deployedAt: t1, pending: true });

    now += 60_000;
    await q.tick(); // 再試行で成功 → 新しい世代の時刻で上書き
    expect(await q.siteStatus("site_a")).toMatchObject({ deployed: { epoch: 10, seq: 2 }, deployedAt: new Date(now).toISOString(), pending: false });
    // 履歴には配った 2 つの世代が新しい順に残る(他の Site のためのデプロイでは足さない)
    expect((await q.siteStatus("site_a")).history).toEqual([
      { generation: { epoch: 10, seq: 2 }, deployedAt: new Date(now).toISOString(), digest: await dig("site_a", 2) },
      { generation: { epoch: 10, seq: 1 }, deployedAt: t1, digest: await dig("site_a", 1) },
    ]);
    expect((await q.siteStatus("site_c")).deployedAt).toBeNull(); // 知らない Site
    expect((await q.siteStatus("site_c")).history).toEqual([]);
  });

  it("失敗が続くと再試行の間隔を延ばし、最後は 1 時間ごと", async () => {
    const q = makeQueue();
    failNext = 10;
    await q.redeploySite(req("site_a", 10, 1));
    for (const d of RETRY_DELAYS_MS.slice(1)) { await q.tick(); expect(storage.alarm).toBe(now + d); }
    await q.tick();
    expect(storage.alarm).toBe(now + RETRY_DELAYS_MS.at(-1)!);
  });

  it("removed_site_tombstone_blocks_older_but_not_recreated_site", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 3));
    expect(await q.removeSite({ protocol: 1, siteId: "site_a", generation: { epoch: 10, seq: SITE_REMOVED_SEQ } })).toEqual({ state: "deployed", accepted: { epoch: 10, seq: SITE_REMOVED_SEQ }, deployed: { epoch: 10, seq: SITE_REMOVED_SEQ }, deployedAt: new Date(now).toISOString() });
    expect(await servedText("site_a")).toBeNull(); // ファイルが消えた
    // 同じ墓標をもう一度送っても accepted はその墓標のまま(冪等。ワークスペースの削除のやり直しで使う)
    expect(await q.removeSite({ protocol: 1, siteId: "site_a", generation: { epoch: 10, seq: SITE_REMOVED_SEQ } })).toMatchObject({ accepted: { epoch: 10, seq: SITE_REMOVED_SEQ } });
    await q.redeploySite(req("site_a", 10, 4)); // 削除の前に出た依頼が遅れて届いても復活しない
    expect(await servedText("site_a")).toBeNull();
    const re = await q.redeploySite(req("site_a", 11, 1)); // 同じ ID で作り直した Site(created_at が大きい)
    expect(re.state).toBe("deployed");
    expect(await servedText("site_a")).toContain("config v1");
  });

  it("壊れた依頼(形・config・settings・Site ID の食い違い)は rejected で、何も変えない", async () => {
    const q = makeQueue();
    expect((await q.redeploySite({ protocol: 1 })).state).toBe("rejected");
    expect((await q.redeploySite({ ...req("site_a", 10, 1), config: { nope: 1 } })).state).toBe("rejected");
    expect((await q.redeploySite({ ...req("site_a", 10, 1), settings: { settingsVersion: 1, siteId: "site_x" } })).state).toBe("rejected");
    expect((await q.redeploySite({ ...req("site_a", 10, 1), config: cfgOf("site_x", 1) })).state).toBe("rejected");
    expect(deploys).toHaveLength(0);
    expect((await q.siteStatus("site_a")).accepted).toBeNull();
  });

  it("runtime_change_rebakes_all_sites", async () => {
    const q1 = makeQueue(RT, 2);
    for (const s of ["site_a", "site_b", "site_c"]) await q1.redeploySite(req(s, 10, 1));
    const atBefore = (await q1.siteStatus("site_a")).deployedAt;
    now += 60_000;
    const q2 = makeQueue(RT2, 2); // 新しい runtime を同梱したデプロイ専用の Worker(DO の作り直し)
    const before = deploys.length;
    await q2.tick(); // 1 回目: 2 件焼き直し、残りがあるので続きの alarm だけ置く(デプロイしない)
    expect(deploys.length).toBe(before);
    expect(storage.alarm).toBe(now + 1_000);
    await q2.tick(); // 2 回目: 残り 1 件を焼き直してデプロイ
    expect(deploys.length).toBe(before + 1);
    for (const s of ["site_a", "site_b", "site_c"]) expect((await servedText(s))!.endsWith("/*RT2*/")).toBe(true);
    expect((await q2.siteStatus("site_a")).deployedAt).toBe(atBefore); // 焼き直しは世代が同じ(届く定義は変わらない)なので時刻を動かさない
  });

  it("rebake_strips_legacy_names", async () => {
    // 名前付き・conversionPayloads 無しの古い config(版 2)を、古い runtime の hash で保存する(B77、K6)
    const legacy: CompiledConfigV2 = {
      ...CONFIG,
      schemaVersion: 2,
      goals: [{ id: "g_buy", name: "購入完了", type: "CUSTOM", config: {} }],
      experiments: [{
        id: "exp1", name: "社内のヒーロー検証", trafficPercentage: 100, persistAssignment: true, urlMatch: { op: "contains", value: "/lp/" },
        variants: [{ id: "a", name: "A案", weight: 50, changes: [] }, { id: "b", name: "B案", weight: 50, changes: [] }],
      }],
    };
    await makeQueue(RT).redeploySite({ ...req("site_a", 10, 1), config: legacy });
    now += 60_000;
    await makeQueue(RT2, 10).tick(); // runtime の hash が変わったので焼き直す
    const text = (await servedText("site_a"))!;
    expect(text.endsWith("/*RT2*/")).toBe(true);
    expect(text).not.toContain('"name":');
    const boot = JSON.parse(text.slice(text.indexOf("self.__WTT_BOOT__=") + "self.__WTT_BOOT__=".length, text.lastIndexOf(";\n")));
    expect(boot.config.conversionPayloads.g_buy).toEqual({ goalId: "g_buy", goalName: "購入完了" }); // 名前だった値は payload にだけ残る
    expect(boot.config.exposurePayloads.exp1.b).toMatchObject({ experimentName: "社内のヒーロー検証", variantName: "B案" });
  });

  /** 焼いた bootstrap の boot JSON */
  const bootOf = (text: string) => JSON.parse(text.slice(text.indexOf("self.__WTT_BOOT__=") + "self.__WTT_BOOT__=".length, text.lastIndexOf(";\n"))) as { config: CompiledConfig };
  /** 版 2 の fixture を site_a・版 1 にした入力(配信条件にクエリの条件を持つ e_query が版 3 では外れる) */
  const v2Input = () => ({ ...req("site_a", 10, 1), config: { ...COMPILED_V2, siteId: "site_a", version: 1 } });

  it("previous_schema_version_config_is_served: 版 2 の入力も焼き、焼いた bootstrap の設定は版 3(B69 spec §5)", async () => {
    const r = await makeQueue(RT).redeploySite(v2Input());
    expect(r).not.toMatchObject({ state: "rejected" });
    const boot = bootOf((await servedText("site_a"))!);
    expect(boot.config.schemaVersion).toBe(3);
    expect(boot.config.experiments.map((e) => e.id)).toEqual(["e_path_re", "e_host_re", "e_plain"]); // ページの条件を持つ e_query だけが外れる
    expect(boot.config.experiments[0]!.urlMatch).toEqual({ include: [{ page: COMPILED_V2.experiments[0]!.urlMatch }] });
    expect(boot.config.prehide.e_query).toBeUndefined();
    expect(boot.config.needsProfile).toBe(false); // e_query が唯一の persistAssignment
  });

  it("rebake_on_runtime_hash_change_upgrades_v2: 保存した入力が版 2 のサイトを runtime の hash の違いで焼き直すと、ページの条件を持つエクスペリエンスが外れる", async () => {
    await makeQueue(RT).redeploySite(v2Input());
    now += 60_000;
    await makeQueue(RT2, 10).tick(); // runtime の hash が変わったので焼き直す(保存した入力 = 版 2 のまま)
    const text = (await servedText("site_a"))!;
    expect(text.endsWith("/*RT2*/")).toBe(true);
    const boot = bootOf(text);
    expect(boot.config.schemaVersion).toBe(3);
    expect(boot.config.experiments.map((e) => e.id)).not.toContain("e_query");
    expect(boot.config.experiments.map((e) => e.id)).toEqual(["e_path_re", "e_host_re", "e_plain"]);
  });

  it("previews_keep_current_and_previous", async () => {
    await makeQueue(RT).redeploySite(req("site_a", 10, 1));
    await makeQueue(RT2, 10).tick();
    const RT3: RuntimeBundle = { source: "/*RT3*/", hash: "rt3", previewSource: "/*PV3*/", previewHash: "pv3", editorSource: "/*ED3*/", editorHash: "ed3" };
    await makeQueue(RT3, 10).tick();
    const paths = Object.keys(deploys.at(-1)!.manifest);
    expect(paths).toContain(staticPaths.preview("pv3"));
    expect(paths).toContain(staticPaths.preview("pv2"));
    expect(paths).not.toContain(staticPaths.preview("pv1"));
    // エディタのファイルもプレビューと同じ組で新しい 2 組を残す
    expect(paths).toContain(staticPaths.editor("ed3"));
    expect(paths).toContain(staticPaths.editor("ed2"));
    expect(paths).not.toContain(staticPaths.editor("ed1"));
    const last = deploys.at(-1)!;
    expect(Buffer.from(await last.contentOf(last.manifest[staticPaths.editor("ed3")]!.hash), "base64").toString("utf8")).toBe("/*ED3*/");
  });

  it("依頼の時に runtime の変化に気づいたら、焼き直しの alarm を 1 秒後に置く", async () => {
    await makeQueue(RT).redeploySite(req("site_a", 10, 1));
    await makeQueue(RT).redeploySite(req("site_b", 20, 1));
    await makeQueue(RT2, 10).redeploySite(req("site_a", 10, 2));
    expect((await servedText("site_a"))!.endsWith("/*RT2*/")).toBe(true); // 依頼の Site は新しい runtime で焼く
    expect(storage.alarm).toBe(now + 1_000); // site_b は alarm で焼き直す
  });

  it("使われなくなったファイルの中身は storage から消える", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 1, 1));
    await q.redeploySite(req("site_a", 10, 2, 2));
    const fileKeys = [...storage.data.keys()].filter((k) => k.startsWith("file:"));
    expect(fileKeys).toHaveLength(3); // site_a の今のファイル + プレビュー + エディタ
  });

  it("config の版 1 は焼かない(版 1 の読み取りは backlog B52 で削除。edge と同じく未知の版)", async () => {
    const v1 = { ...req("site_a", 10, 1).config, schemaVersion: 1 };
    expect(parseCompiledConfig(v1)).toBeNull();
    const q = makeQueue();
    const r = await q.redeploySite({ ...req("site_a", 10, 1), config: v1 });
    expect(r).toMatchObject({ state: "rejected", error: "invalid_payload" }); // 何も配らない
  });

  it("static_status_history_keeps_overtaken_generations_out", async () => {
    // seq 1 は受け付けたがデプロイに失敗し、再試行の前に seq 2 が届く(seq 1 は一度も配られていない)
    const q = makeQueue();
    failNext = 1;
    await q.redeploySite(req("site_a", 10, 1, 1));
    now += 1_000;
    await q.redeploySite(req("site_a", 10, 2, 2));
    expect((await q.siteStatus("site_a")).history).toEqual([{ generation: { epoch: 10, seq: 2 }, deployedAt: new Date(now).toISOString(), digest: await dig("site_a", 2) }]);
    expect((await q.siteStatus("site_a")).historyFrom).toBeNull(); // 切り詰めていないので、履歴に無い seq 1 は「一度も配られていない」と言える
    // 比べる: seq 1 が配られてから seq 2 が配られた Site は、両方が履歴に残る(最新の世代と時刻だけでは区別できない)
    const t1 = new Date(now).toISOString();
    await q.redeploySite(req("site_b", 20, 1, 1));
    now += 1_000;
    await q.redeploySite(req("site_b", 20, 2, 2));
    expect((await q.siteStatus("site_b")).history).toEqual([
      { generation: { epoch: 20, seq: 2 }, deployedAt: new Date(now).toISOString(), digest: await dig("site_b", 2) },
      { generation: { epoch: 20, seq: 1 }, deployedAt: t1, digest: await dig("site_b", 1) },
    ]);
  });

  it("履歴は Site ごとに新しい順で DEPLOY_HISTORY_LIMIT(100)件まで。historyFrom は残った最も古い記録の時刻", async () => {
    expect(DEPLOY_HISTORY_LIMIT).toBe(100);
    const q = makeQueue();
    for (let seq = 1; seq <= DEPLOY_HISTORY_LIMIT + 2; seq++) {
      now += 1_000;
      await q.redeploySite(req("site_a", 10, seq, seq));
    }
    const st = await q.siteStatus("site_a");
    const h = st.history;
    expect(h).toHaveLength(DEPLOY_HISTORY_LIMIT);
    expect(h[0]!.generation.seq).toBe(DEPLOY_HISTORY_LIMIT + 2);
    expect(h.at(-1)!.generation.seq).toBe(3); // 古い 2 件(seq 1・2)は捨てた
    expect(st.historyFrom).toBe(h.at(-1)!.deployedAt); // seq 1・2 の時刻より後。それより前の世代は「配られなかった」と言えない
  });

  it("履歴は DEPLOY_HISTORY_DAYS(7 日)より古い記録を捨てる", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 1, 1));
    now += DEPLOY_HISTORY_DAYS * 86_400_000 + 1;
    await q.redeploySite(req("site_a", 10, 2, 2));
    const st = await q.siteStatus("site_a");
    expect(st.history).toEqual([{ generation: { epoch: 10, seq: 2 }, deployedAt: new Date(now).toISOString(), digest: await dig("site_a", 2) }]); // 7 日より古い seq 1 は捨てた
    expect(st.historyFrom).toBe(new Date(now).toISOString());
  });

  it("site_ids_like_object_keys_are_isolated", async () => {
    // Site ID の規則は __proto__ なども許す。Site ごとの記録が辞書の継承したプロパティと取り違えない
    const q = makeQueue();
    const ids = ["__proto__", "constructor", "toString"];
    for (const [i, id] of ids.entries()) expect((await q.redeploySite(req(id, 10 + i, 1))).state).toBe("deployed");
    for (const [i, id] of ids.entries()) expect((await q.siteStatus(id)).deployed).toEqual({ epoch: 10 + i, seq: 1 });
    expect(Object.keys(deploys.at(-1)!.manifest)).toEqual(expect.arrayContaining(ids.map((id) => staticPaths.site(id))));
    expect((await q.siteStatus("site_unknown")).accepted).toBeNull(); // 知らない ID
  });

  it("force は前回と同じ manifest でも API を呼ぶ(配信専用の Worker の実物が記録とずれたときの作り直し)", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 1, 1));
    await q.redeploySite({ ...req("site_a", 10, 2, 1), force: true }); // 同じ config
    expect(deploys).toHaveLength(2);
  });

  it("失敗したデプロイの後は、中身が前回成功した manifest に戻る依頼でも API を呼ぶ(PUT がサーバー側で適用済みかもしれない)", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 1, 1)); // A が成功
    failNext = 1;
    await q.redeploySite(req("site_a", 10, 2, 2)); // B が失敗(実物は B かもしれない)
    expect(deploys).toHaveLength(1);
    const r = await q.redeploySite(req("site_a", 10, 3, 1)); // 中身は A に戻る
    expect(deploys).toHaveLength(2); // 「前回と同じ manifest」として API を省かない
    expect(await servedText("site_a")).toContain("config v1");
    expect(r.state).toBe("deployed");
  });

  it("force のデプロイが失敗した後の再試行は、同じ manifest でも API を呼ぶ", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 1, 1));
    failNext = 1;
    const r = await q.redeploySite({ ...req("site_a", 10, 2, 1), force: true }); // 同じ config で force、失敗
    expect(r.state).toBe("pending");
    expect(deploys).toHaveLength(1);
    now += RETRY_DELAYS_MS[0]!;
    await q.tick(); // alarm の再試行(force ではない)
    expect(deploys).toHaveLength(2);
    expect((await q.siteStatus("site_a")).deployed).toEqual({ epoch: 10, seq: 2 });
  });

  it("トークンが無い設定(deploy が not_configured で失敗する)では pending と理由を返す", async () => {
    const q = new DeployQueueLogic({
      storage, runtime: RT, rebakeBatch: 2, now: () => now,
      deploy: async () => { throw new Error("not_configured: CF_ACCOUNT_ID / CF_DEPLOY_TOKEN"); },
    });
    const r = await q.redeploySite(req("site_a", 10, 1));
    expect(r.state).toBe("pending");
    expect(r.error).toContain("not_configured");
    expect((await q.siteStatus("site_a")).lastError).toContain("not_configured");
  });

  // ---- 7o: instanceStatus・redeploySites・入力の digest・forceNext・ログ ----

  it("deployer_instance_status_reports_removed_and_pending", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 1));
    const tA = new Date(now).toISOString();
    now += 1_000;
    // 墓標の受け付け(配るファイルが無いので manifest は変わらず、API を呼ばない)
    await q.removeSite({ protocol: 1, siteId: "site_b", generation: { epoch: 20, seq: SITE_REMOVED_SEQ } });
    now += 1_000;
    failNext = 1;
    await q.redeploySite(req("site_c", 30, 1));
    const da = await dig("site_a", 1);
    expect(await q.instanceStatus()).toEqual({
      sites: [
        { siteId: "site_a", accepted: { epoch: 10, seq: 1 }, deployed: { epoch: 10, seq: 1 }, removed: false, acceptedDigest: da, deployedDigest: da },
        { siteId: "site_b", accepted: { epoch: 20, seq: SITE_REMOVED_SEQ }, deployed: { epoch: 20, seq: SITE_REMOVED_SEQ }, removed: true },
        { siteId: "site_c", accepted: { epoch: 30, seq: 1 }, deployed: null, removed: false, acceptedDigest: await dig("site_c", 1) },
      ],
      failures: 1,
      lastError: "HTTP 503",
      lastDeployedAt: tA, // 墓標の flush は API を呼ばなかったので動かない
      forcePending: false,
    });
    now += RETRY_DELAYS_MS[0]!;
    await q.tick(); // 再試行で成功
    const tC = new Date(now).toISOString();
    expect(await q.instanceStatus()).toMatchObject({ failures: 0, lastError: null, lastDeployedAt: tC });
    now += 60_000;
    const before = deploys.length;
    await q.tick(); // 中身が同じで API を呼ばない flush
    expect(deploys).toHaveLength(before);
    expect((await q.instanceStatus()).lastDeployedAt).toBe(tC);
  });

  it("配置の失敗のあいだに受け付けた墓標は removed で、deployed は accepted より古いまま(triage S2-F5)", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 1));
    failNext = 1;
    await q.removeSite({ protocol: 1, siteId: "site_a", generation: { epoch: 10, seq: SITE_REMOVED_SEQ } });
    const st = await q.instanceStatus();
    expect(st.sites).toHaveLength(1);
    expect(st.sites[0]).toMatchObject({ siteId: "site_a", removed: true, accepted: { epoch: 10, seq: SITE_REMOVED_SEQ }, deployed: { epoch: 10, seq: 1 } });
    expect(st.lastError).toBe("HTTP 503");
    expect(st.failures).toBe(1);
  });

  it("deployer_batch_accepts_without_waiting_and_flushes_once", async () => {
    const q = makeQueue();
    const first = ["site_1", "site_2", "site_3", "site_4", "site_5"];
    const second = ["site_6", "site_7", "site_8"];
    const a = await q.redeploySites({ protocol: 1, sites: first.map((id) => el(id, 10, 1)), flush: "later" });
    expect(a).toEqual({ state: "accepted", sites: first.map((siteId) => ({ siteId, accepted: { epoch: 10, seq: 1 } })) });
    expect(storage.alarm).toBe(now + SAFETY_ALARM_MS);
    const b = await q.redeploySites({ protocol: 1, sites: second.map((id) => el(id, 10, 1)), flush: "soon" });
    expect(b).toEqual({ state: "accepted", sites: second.map((siteId) => ({ siteId, accepted: { epoch: 10, seq: 1 } })) });
    expect(deploys).toHaveLength(0); // 配置は待たない
    expect(storage.alarm).toBe(now + REBAKE_ALARM_MS);
    await q.tick();
    expect(deploys).toHaveLength(1); // 8 サイトを 1 回の配置で
    expect(Object.keys(deploys[0]!.manifest).sort()).toEqual([...first, ...second].map((id) => staticPaths.site(id)).concat(staticPaths.preview("pv1"), staticPaths.editor("ed1")).sort());
    expect(storage.alarm).toBeNull();
  });

  it("6 件のまとめた依頼は rejected で何も変えない。Site ID の食い違う件だけ invalid_payload で、他の件は受け付ける", async () => {
    const q = makeQueue();
    const six = ["s1", "s2", "s3", "s4", "s5", "s6"].map((id) => el(id, 10, 1));
    expect(await q.redeploySites({ protocol: 1, sites: six, flush: "soon" })).toEqual({ state: "rejected", sites: [], error: "invalid_request" });
    expect(storage.data.has("index")).toBe(false);
    expect(storage.alarm).toBeNull();

    await q.redeploySite(req("site_b", 20, 1));
    const r = await q.redeploySites({
      protocol: 1,
      sites: [el("site_a", 10, 1), { ...el("site_b", 20, 2), config: cfgOf("site_x", 2) }, { ...el("site_c", 30, 1), config: cfgOf("site_y", 1) }],
      flush: "soon",
    });
    expect(r).toEqual({
      state: "accepted",
      sites: [
        { siteId: "site_a", accepted: { epoch: 10, seq: 1 } },
        { siteId: "site_b", accepted: { epoch: 20, seq: 1 }, error: "invalid_payload" }, // 今の index の世代
        { siteId: "site_c", accepted: null, error: "invalid_payload" }, // index に無い
      ],
    });
    expect(errSpy).toHaveBeenCalledWith("static batch site rejected", "site_b");
    expect(errSpy).toHaveBeenCalledWith("static batch site rejected", "site_c");
  });

  it("まとめた依頼の削除の要素は焼かずに受け付け、同期の配置をしない", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 1));
    await q.redeploySite(req("site_b", 20, 1));
    const before = deploys.length;
    const tomb = { epoch: 10, seq: SITE_REMOVED_SEQ };
    const r = await q.redeploySites({ protocol: 1, sites: [{ siteId: "site_a", generation: tomb, remove: true }, el("site_c", 30, 1)], flush: "soon" });
    expect(r).toEqual({ state: "accepted", sites: [{ siteId: "site_a", accepted: tomb }, { siteId: "site_c", accepted: { epoch: 30, seq: 1 } }] });
    expect(deploys).toHaveLength(before); // removeSite のような同期の配置は走らない
    await q.tick();
    expect(deploys).toHaveLength(before + 1);
    const paths = Object.keys(deploys.at(-1)!.manifest);
    expect(paths).not.toContain(staticPaths.site("site_a"));
    expect(paths).toEqual(expect.arrayContaining([staticPaths.site("site_b"), staticPaths.site("site_c")]));
    expect((await q.instanceStatus()).sites.find((s) => s.siteId === "site_a")).toMatchObject({ removed: true, accepted: tomb, deployed: tomb });
  });

  it("force の redeploySites の後の tick は同じ manifest でも API を呼び、成功で forceNext が消える。間の force なしの flush では消えない", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 1, 1));
    await q.redeploySite(req("site_b", 20, 1, 1));
    expect(deploys).toHaveLength(2);
    await q.redeploySites({ protocol: 1, sites: [el("site_a", 10, 2, 1)], force: true, flush: "soon" }); // 同じ中身
    expect(deploys).toHaveLength(2);
    await q.tick();
    expect(deploys).toHaveLength(3); // force の配置
    await q.tick();
    expect(deploys).toHaveLength(3); // forceNext は消えた
    expect(storage.alarm).toBeNull();

    await q.redeploySites({ protocol: 1, sites: [el("site_a", 10, 3, 1)], force: true, flush: "soon" });
    await q.redeploySite(req("site_b", 20, 2, 1)); // 別のサイトの force なしの依頼。manifest が変わらないので API を呼ばない
    expect(deploys).toHaveLength(3);
    expect(storage.alarm).not.toBeNull(); // forceNext が立っているので片づいていない(isClean が false)
    await q.tick();
    expect(deploys).toHaveLength(4); // forceNext は残っていた
  });

  it("force_request_received_during_flush_is_preserved", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 1, 1));
    await q.redeploySites({ protocol: 1, sites: [el("site_a", 10, 2, 1)], force: true, flush: "soon" });
    let release!: () => void;
    gate = new Promise<void>((r) => { release = r; });
    const started = new Promise<void>((r) => { deployStarted = r; });
    const ticking = q.tick(); // force の flush が API を待つ
    await started;
    deployStarted = null;
    const r = await q.redeploySites({ protocol: 1, sites: [el("site_a", 10, 3, 1)], force: true, flush: "soon" }); // snapshot の後に届いた force
    expect(r.state).toBe("accepted");
    gate = null;
    release();
    await ticking;
    expect(deploys).toHaveLength(2);
    expect((storage.data.get("meta") as { forceNext?: boolean }).forceNext).toBe(true); // 先の flush の成功では消さない
    expect(storage.alarm).not.toBeNull();
    await q.tick();
    expect(deploys).toHaveLength(3); // もう一度 force で API を呼ぶ
    await q.tick();
    expect(deploys).toHaveLength(3);
  });

  it("古い世代・同じ世代のまとめた依頼は捨て、acceptedDigest は前の入力のまま(K23)", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 2, 2));
    const old = await q.redeploySites({ protocol: 1, sites: [el("site_a", 10, 1, 1)], flush: "soon" });
    expect(old).toEqual({ state: "accepted", sites: [{ siteId: "site_a", accepted: { epoch: 10, seq: 2 } }] });
    const same = await q.redeploySites({ protocol: 1, sites: [el("site_a", 10, 2, 3)], flush: "soon" }); // 同じ世代・別の入力
    expect(same).toEqual({ state: "accepted", sites: [{ siteId: "site_a", accepted: { epoch: 10, seq: 2 } }] });
    expect(storage.alarm).toBeNull(); // 1 件も受け付けていないので alarm を置かない
    expect((await q.siteStatus("site_a")).acceptedDigest).toBe(await dig("site_a", 2));
  });

  it("古い形の storage(digest の無い index・deployed・履歴)は保存済みの入力から digest を補う(K23)", async () => {
    const q0 = makeQueue();
    await q0.redeploySite(req("site_a", 10, 1, 1));
    await q0.redeploySite(req("site_b", 20, 1, 1));
    failNext = 1;
    await q0.redeploySite(req("site_b", 20, 2, 2)); // site_b は配った世代が index の世代より古い
    stripDigests(); // 更新前の DO の形
    const q = makeQueue();
    const da = await dig("site_a", 1);
    const db2 = await dig("site_b", 2);
    const sa = await q.siteStatus("site_a");
    expect(sa).toMatchObject({ acceptedDigest: da, deployedDigest: da });
    expect(sa.history[0]).not.toHaveProperty("digest"); // 古い履歴の項目は digest の無いまま返る(K24)
    const sb = await q.siteStatus("site_b");
    expect(sb.acceptedDigest).toBe(db2);
    expect(sb).not.toHaveProperty("deployedDigest"); // 配った世代の digest は分からない
    const st = await q.instanceStatus();
    expect(st.sites).toEqual([
      { siteId: "site_a", accepted: { epoch: 10, seq: 1 }, deployed: { epoch: 10, seq: 1 }, removed: false, acceptedDigest: da, deployedDigest: da },
      { siteId: "site_b", accepted: { epoch: 20, seq: 2 }, deployed: { epoch: 20, seq: 1 }, removed: false, acceptedDigest: db2 },
    ]);
    // 補った digest は index に書き戻してあるので、次の読み取りは site:<id> を読まない
    const getSpy = vi.spyOn(storage, "get");
    await q.siteStatus("site_a");
    await q.instanceStatus();
    expect(getSpy.mock.calls.map(([k]) => k).filter((k) => k.startsWith("site:"))).toEqual([]);
    getSpy.mockRestore();
    // 同じ世代・別の入力の依頼は捨てられ、acceptedDigest は補った(前の入力の)値のまま
    const r = await q.redeploySite(req("site_a", 10, 1, 5));
    expect(r.acceptedDigest).toBe(da);
  });

  it("更新前に受け付けて配置待ちだった世代を更新後に配ると、履歴の項目に補った digest が入る(K24)", async () => {
    const q0 = makeQueue();
    failNext = 1;
    await q0.redeploySite(req("site_a", 10, 1, 1));
    stripDigests();
    const q = makeQueue();
    now += RETRY_DELAYS_MS[0]!;
    await q.tick();
    const d = await dig("site_a", 1);
    const st = await q.siteStatus("site_a");
    expect(st.history).toEqual([{ generation: { epoch: 10, seq: 1 }, deployedAt: new Date(now).toISOString(), digest: d }]);
    expect(st).toMatchObject({ acceptedDigest: d, deployedDigest: d });
  });

  it("保存済みの入力が読めない古い index の項目には digest を付けない", async () => {
    const q0 = makeQueue();
    await q0.redeploySite(req("site_a", 10, 1, 1));
    stripDigests();
    storage.data.set("site:site_a", { input: { config: { nope: 1 }, settings: settingsOf("site_a"), apiBase: null } });
    const q = makeQueue();
    const st = await q.instanceStatus();
    expect(st.sites[0]).toEqual({ siteId: "site_a", accepted: { epoch: 10, seq: 1 }, deployed: { epoch: 10, seq: 1 }, removed: false });
    expect(await q.siteStatus("site_a")).not.toHaveProperty("acceptedDigest");
  });

  it("配置の失敗と焼き直しの失敗をログに出す。config・settings・トークンは出さない(K15)", async () => {
    const token = "tok-SECRET-value";
    const failing = new DeployQueueLogic({
      storage, runtime: RT, rebakeBatch: 2, now: () => now,
      // 本番の deploy はトークンを閉じ込めて API を呼ぶ。失敗の文はトークンを含まない(CfApiError)
      deploy: async () => { void token; throw new Error("HTTP 503"); },
    });
    await failing.redeploySite(req("site_a", 10, 1));
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith("static deploy failed", { failures: 1, error: "HTTP 503" });
    now += RETRY_DELAYS_MS[0]!;
    await makeQueue().tick(); // 再試行で成功
    storage.data.set("site:site_a", { input: { config: { nope: 1 }, settings: settingsOf("site_a"), apiBase: "https://edge.example" } });
    await makeQueue(RT2, 10).tick(); // 新しい runtime で焼き直せない
    expect(errSpy).toHaveBeenCalledWith("static rebake failed", "site_a");
    const logged = JSON.stringify(errSpy.mock.calls);
    for (const secret of [token, "siteSalt", "settingsVersion", "edge.example", "nope"]) expect(logged).not.toContain(secret);
  });

  // ---- ビジュアルエディタ(段 1): エディタのファイルの配信・editorTrust の焼き込みと件数・強制の配置の待ち ----

  /** manifest の全項目に実体がある(`/s/editor/undefined.js` のような欠けた項目が無い) */
  async function expectServable(input: DeployInput): Promise<void> {
    for (const [path, e] of Object.entries(input.manifest)) {
      expect(path).not.toContain("undefined");
      expect(typeof (await input.contentOf(e.hash))).toBe("string");
    }
  }
  const textOf = async (input: DeployInput, path: string) => Buffer.from(await input.contentOf(input.manifest[path]!.hash), "base64").toString("utf8");
  /** 更新の前の DO の形: previews の項目からエディタの欄を消し、エディタのファイルも消す */
  function stripEditorFromPreviews(): void {
    const previews = storage.data.get("previews") as Array<Record<string, unknown>>;
    const editorFiles = previews.map((p) => p.editorFile).filter((h): h is string => typeof h === "string");
    storage.data.set("previews", previews.map(({ editorHash: _h, editorFile: _f, editorSize: _s, ...rest }) => rest));
    for (const h of editorFiles) storage.data.delete(`file:${h}`);
    const meta = storage.data.get("meta") as { files: string[] };
    storage.data.set("meta", { ...meta, files: meta.files.filter((h) => !editorFiles.includes(h)) });
  }

  it("legacy_previews_without_editor_upgrade: 旧形式の previews から新しい版の tick → 初めの配置 → 次の版の入れ替わりまで、manifest の全項目に実体がある", async () => {
    const RT0: RuntimeBundle = { source: "/*RT0*/", hash: "rt0", previewSource: "/*PV0*/", previewHash: "pv0", editorSource: "/*ED0*/", editorHash: "ed0" };
    await makeQueue(RT0).redeploySite(req("site_a", 10, 1));
    stripEditorFromPreviews(); // エディタを持たない旧い deployer が配った状態
    // 新しい版(RT)の tick: 焼き直し → 初めの配置
    await makeQueue(RT, 10).tick();
    const first = deploys.at(-1)!;
    await expectServable(first);
    expect(Object.keys(first.manifest).sort()).toEqual([staticPaths.site("site_a"), staticPaths.preview("pv1"), staticPaths.editor("ed1"), staticPaths.preview("pv0")].sort());
    expect(await textOf(first, staticPaths.preview("pv0"))).toBe("/*PV0*/"); // 残すべき旧プレビューが取れる
    expect(await textOf(first, staticPaths.editor("ed1"))).toBe("/*ED1*/");
    // 次の版(RT2): pv0 が外れ、新しい 2 組(pv2+ed2・pv1+ed1)が残る
    await makeQueue(RT2, 10).tick();
    const second = deploys.at(-1)!;
    await expectServable(second);
    expect(Object.keys(second.manifest).sort()).toEqual(
      [staticPaths.site("site_a"), staticPaths.preview("pv2"), staticPaths.editor("ed2"), staticPaths.preview("pv1"), staticPaths.editor("ed1")].sort(),
    );
    expect(await makeQueue(RT2).siteStatus("site_a")).toMatchObject({ pending: false, lastError: null });
    expect(storage.alarm).toBeNull(); // 片づいている(配置は成功)
  });

  it("legacy_previews_same_preview_hash: プレビューの版が同じ旧形式の項目は、エディタの欄を足した項目に置き換わる", async () => {
    await makeQueue(RT).redeploySite(req("site_a", 10, 1));
    stripEditorFromPreviews();
    await makeQueue(RT).redeploySite(req("site_a", 10, 2, 2));
    const last = deploys.at(-1)!;
    await expectServable(last);
    expect(Object.keys(last.manifest).sort()).toEqual([staticPaths.site("site_a"), staticPaths.preview("pv1"), staticPaths.editor("ed1")].sort());
    expect(storage.data.get("previews")).toHaveLength(1);
  });

  const ORIGIN_A = "https://admin-a.example";
  const ORIGIN_B = "https://admin-b.example";
  /** editorTrust 付きの依頼(origin の値で焼く) */
  const reqT = async (siteId: string, epoch: number, seq: number, origin = ORIGIN_A, version = seq) => ({ ...req(siteId, epoch, seq, version), editorTrust: await editorTrustOf(siteId, origin) });
  const elT = async (siteId: string, epoch: number, seq: number, origin = ORIGIN_A, version = seq) => ({ ...el(siteId, epoch, seq, version), editorTrust: await editorTrustOf(siteId, origin) });
  /** 件数だけ(computedAt を除く) */
  const countsOf = async (q: DeployQueueLogic, adminOrigin: string) => {
    const t = (await q.instanceStatus({ adminOrigin })).editorTrust;
    if (!t || t.state !== "ok") return t;
    const { computedAt: _c, ...rest } = t;
    return rest;
  };
  const TABLE_KEY = "editorTrustTable";

  it("editor_trust_baked_only_when_requested: 依頼の editorTrust を焼き、digest にも入れる。欄の無い依頼では焼かない", async () => {
    const q = makeQueue();
    const withTrust = await reqT("site_a", 10, 1);
    const r = await q.redeploySite(withTrust);
    expect(r.state).toBe("deployed");
    expect(await servedText("site_a")).toContain(`"editorTrust":"${withTrust.editorTrust}"`);
    const d = await staticInputDigest({ config: withTrust.config, settings: withTrust.settings, apiBase: withTrust.apiBase, editorTrust: withTrust.editorTrust });
    expect(r.acceptedDigest).toBe(d);
    expect(d).not.toBe(await dig("site_a", 1));
    await q.redeploySite(req("site_b", 20, 1));
    expect(await servedText("site_b")).not.toContain("editorTrust");
    expect((await q.siteStatus("site_b")).acceptedDigest).toBe(await dig("site_b", 1));
    // まとめた依頼でも焼く
    const c = await elT("site_c", 30, 1);
    await q.redeploySites({ protocol: 1, sites: [c], flush: "soon" });
    await q.tick();
    expect(await servedText("site_c")).toContain(`"editorTrust":"${c.editorTrust}"`);
  });

  it("rebake_from_stored_input_without_editor_trust_stays_refusing: 欄の無い保存済みの入力から焼き直したファイルに editorTrust が無い", async () => {
    await makeQueue(RT).redeploySite(req("site_a", 10, 1));
    const b = await reqT("site_b", 20, 1);
    await makeQueue(RT).redeploySite(b);
    now += 60_000;
    await makeQueue(RT2, 10).tick(); // runtime の更新で焼き直す
    const a = (await servedText("site_a"))!;
    expect(a.endsWith("/*RT2*/")).toBe(true);
    expect(a).not.toContain("editorTrust");
    const bText = (await servedText("site_b"))!;
    expect(bText.endsWith("/*RT2*/")).toBe(true);
    expect(bText).toContain(`"editorTrust":"${b.editorTrust}"`); // 欄のある保存済みの入力は同じ値で焼き直す
  });

  it("32 字の 16 進でない editorTrust の依頼は invalid_request(何も変えない)", async () => {
    const q = makeQueue();
    for (const bad of ["abc", "g".repeat(32), "A".repeat(32), "a".repeat(33), ""]) {
      expect(await q.redeploySite({ ...req("site_a", 10, 1), editorTrust: bad })).toMatchObject({ state: "rejected", error: "invalid_request" });
      expect(await q.redeploySites({ protocol: 1, sites: [{ ...el("site_a", 10, 1), editorTrust: bad }], flush: "soon" })).toEqual({ state: "rejected", sites: [], error: "invalid_request" });
    }
    expect(storage.data.has("index")).toBe(false);
  });

  it("instanceStatus({ adminOrigin }) は削除でない各サイトを 1 つの区分にだけ入れ、削除の途中は removing に別に数える", async () => {
    const q = makeQueue();
    await q.redeploySite(await reqT("s_match", 10, 1)); // 配った値 = 期待 → match
    await q.redeploySite(await reqT("s_pend1", 11, 1, ORIGIN_B)); // 配った値が古く、後で受け付けた値が期待 → pending
    await q.redeploySite(req("s_miss2", 12, 1)); // 配った値が無い(欄の無い依頼) → missing
    await q.redeploySite(await reqT("s_stale", 13, 1, ORIGIN_B)); // 配った値も受け付けた値も期待と違う → stale
    await q.redeploySite(await reqT("s_removing", 14, 1)); // 墓標を受け付けたが未配信 → removing
    await q.redeploySite(await reqT("s_removed", 15, 1)); // 削除を配り終えた → どこにも数えない
    await q.removeSite({ protocol: 1, siteId: "s_removed", generation: { epoch: 15, seq: SITE_REMOVED_SEQ } });
    // 受け付けるだけで配らない(flush: later・tick しない)
    await q.redeploySites({
      protocol: 1,
      sites: [
        await elT("s_pend1", 11, 2), // 配った世代が受け付けた世代より古い
        await elT("s_pend2", 16, 1), // 一度も配っていない、受け付けた値が期待 → pending
        await elT("s_miss1", 17, 1, ORIGIN_B), // 一度も配っておらず、受け付けた値が期待と違う → missing
        { siteId: "s_removing", generation: { epoch: 14, seq: SITE_REMOVED_SEQ }, remove: true as const },
      ],
      flush: "later",
    });
    const st = await q.instanceStatus({ adminOrigin: ORIGIN_A });
    expect(st.editorTrust).toEqual({ state: "ok", adminOrigin: ORIGIN_A, match: 1, pending: 2, missing: 2, stale: 1, removing: 1, computedAt: new Date(now).toISOString() });
    const t = st.editorTrust as { match: number; pending: number; missing: number; stale: number };
    expect(t.match + t.pending + t.missing + t.stale).toBe(st.sites.filter((s) => !s.removed).length);
    // 引数なしの呼び方では欄が無い(状態のほかの欄は同じ)
    const plain = await q.instanceStatus();
    expect(plain).not.toHaveProperty("editorTrust");
    expect(plain.sites).toEqual(st.sites);
  });

  it("editor_trust_rebaked_for_all_sites_after_admin_url_change: adminOrigin を変えると配り終えたサイトが stale、作り直しを受け付けると pending、配り終えると match", async () => {
    const q = makeQueue();
    await q.redeploySite(await reqT("site_a", 10, 1));
    await q.redeploySite(await reqT("site_b", 20, 1));
    expect(await countsOf(q, ORIGIN_A)).toEqual({ state: "ok", adminOrigin: ORIGIN_A, match: 2, pending: 0, missing: 0, stale: 0, removing: 0 });
    expect(await countsOf(q, ORIGIN_B)).toEqual({ state: "ok", adminOrigin: ORIGIN_B, match: 0, pending: 0, missing: 0, stale: 2, removing: 0 });
    await q.redeploySites({ protocol: 1, sites: [await elT("site_a", 10, 2, ORIGIN_B), await elT("site_b", 20, 2, ORIGIN_B)], force: true, flush: "soon" });
    expect(await countsOf(q, ORIGIN_B)).toMatchObject({ match: 0, pending: 2, missing: 0, stale: 0 });
    await q.tick();
    expect(await countsOf(q, ORIGIN_B)).toMatchObject({ match: 2, pending: 0, missing: 0, stale: 0 });
    expect(await countsOf(q, ORIGIN_A)).toMatchObject({ match: 0, stale: 2 });
  });

  it("期待の値の表: 表にあるサイトは SHA-256 を呼ばず、増えた分だけ呼び、削除したサイトを表から消し、adminOrigin を変えると作り直す", async () => {
    const q = makeQueue();
    for (const [s, e] of [["site_a", 10], ["site_b", 20], ["site_c", 30]] as const) await q.redeploySite(await reqT(s, e, 1));
    trustCalls = [];
    await q.instanceStatus({ adminOrigin: ORIGIN_A });
    expect(trustCalls.sort()).toEqual(["site_a", "site_b", "site_c"].map((s) => `${s}@${ORIGIN_A}`));
    // (1) 表にあるサイトだけなら、何度呼んでも、中身の変わらない flush・tick の後も、DO の作り直しの後も呼ばない
    trustCalls = [];
    await q.instanceStatus({ adminOrigin: ORIGIN_A });
    await Promise.all([1, 2, 3].map(() => q.instanceStatus({ adminOrigin: ORIGIN_A })));
    await q.tick();
    await q.redeploySite(await reqT("site_a", 10, 2, ORIGIN_A, 1)); // 中身が同じ(API を呼ばない flush)
    await q.instanceStatus({ adminOrigin: ORIGIN_A });
    await makeQueue().instanceStatus({ adminOrigin: ORIGIN_A }); // DO の作り直し(同じ storage)
    expect(trustCalls).toEqual([]);
    // (2) 新しいサイトの分だけ呼ぶ
    await q.redeploySite(await reqT("site_d", 40, 1));
    await q.instanceStatus({ adminOrigin: ORIGIN_A });
    expect(trustCalls).toEqual([`site_d@${ORIGIN_A}`]);
    // (3) 削除したサイトの項目が表から消える
    await q.removeSite({ protocol: 1, siteId: "site_b", generation: { epoch: 20, seq: SITE_REMOVED_SEQ } });
    trustCalls = [];
    expect(await countsOf(q, ORIGIN_A)).toMatchObject({ match: 3, removing: 0 });
    expect(trustCalls).toEqual([]);
    const table = storage.data.get(TABLE_KEY) as { adminOrigin: string; sites: Array<[string, string]> };
    expect(table.adminOrigin).toBe(ORIGIN_A);
    expect(table.sites.map(([id]) => id).sort()).toEqual(["site_a", "site_c", "site_d"]);
    expect(Object.fromEntries(table.sites)).toEqual({
      site_a: await editorTrustOf("site_a", ORIGIN_A), site_c: await editorTrustOf("site_c", ORIGIN_A), site_d: await editorTrustOf("site_d", ORIGIN_A),
    });
    // (4) adminOrigin を変えると表を作り直す(削除でない全件の分だけ呼ぶ)
    await q.instanceStatus({ adminOrigin: ORIGIN_B });
    expect(trustCalls.sort()).toEqual(["site_a", "site_c", "site_d"].map((s) => `${s}@${ORIGIN_B}`));
    expect((storage.data.get(TABLE_KEY) as { adminOrigin: string }).adminOrigin).toBe(ORIGIN_B);
  });

  it("期待の値の表が storage から消えても、新しい DeployQueueLogic が計算し直して同じ区分の結果になる", async () => {
    const q = makeQueue();
    await q.redeploySite(await reqT("site_a", 10, 1));
    await q.redeploySite(await reqT("site_b", 20, 1, ORIGIN_B));
    await q.redeploySite(req("site_c", 30, 1));
    const before = await countsOf(q, ORIGIN_A);
    expect(before).toMatchObject({ match: 1, stale: 1, missing: 1 });
    storage.data.delete(TABLE_KEY); // 表だけが消えた(index・配った記録は残る)
    trustCalls = [];
    expect(await countsOf(makeQueue(), ORIGIN_A)).toEqual(before);
    expect(trustCalls.sort()).toEqual(["site_a", "site_b", "site_c"].map((s) => `${s}@${ORIGIN_A}`));
    // storage がまるごと空の DO で同じ依頼を流し直しても、同じ区分になる
    storage = new MemStorage();
    const fresh = makeQueue();
    await fresh.redeploySite(await reqT("site_a", 10, 1));
    await fresh.redeploySite(await reqT("site_b", 20, 1, ORIGIN_B));
    await fresh.redeploySite(req("site_c", 30, 1));
    expect(await countsOf(fresh, ORIGIN_A)).toEqual(before);
  });

  it("中身の変わらない instanceStatus({ adminOrigin }) は storage に put しない", async () => {
    const q = makeQueue();
    await q.redeploySite(await reqT("site_a", 10, 1));
    const putSpy = vi.spyOn(storage, "put");
    await q.instanceStatus({ adminOrigin: ORIGIN_A }); // 表を作る(1 回 put)
    expect(putSpy.mock.calls.map(([k]) => k)).toEqual([TABLE_KEY]);
    putSpy.mockClear();
    await q.instanceStatus({ adminOrigin: ORIGIN_A });
    await q.instanceStatus({ adminOrigin: ORIGIN_A });
    expect(putSpy).not.toHaveBeenCalled();
    putSpy.mockRestore();
  });

  it("表がそろったふだんの instanceStatus({ adminOrigin }) は storage を index・deployed・meta・表の 1 回ずつだけ読む", async () => {
    const q = makeQueue();
    await q.redeploySite(await reqT("site_a", 10, 1));
    await q.redeploySite(await reqT("site_b", 20, 1));
    await q.instanceStatus({ adminOrigin: ORIGIN_A }); // 表を作る
    const getSpy = vi.spyOn(storage, "get");
    expect(await countsOf(q, ORIGIN_A)).toMatchObject({ state: "ok", match: 2 });
    expect(getSpy.mock.calls.map(([k]) => k).sort()).toEqual(["deployed", "index", "meta", TABLE_KEY].sort());
    getSpy.mockRestore();
  });

  it("同じ origin で配った世代だけが進んだ直後の呼び出しは、新しい状態の区分を返す(覚えた区分を返さない)", async () => {
    const q = makeQueue();
    await q.redeploySite(await reqT("site_a", 10, 1, ORIGIN_B));
    await q.redeploySites({ protocol: 1, sites: [await elT("site_a", 10, 2)], flush: "later" });
    expect(await countsOf(q, ORIGIN_A)).toMatchObject({ match: 0, pending: 1 });
    trustCalls = [];
    await q.tick(); // 配信だけが進む
    expect(await countsOf(q, ORIGIN_A)).toMatchObject({ match: 1, pending: 0 });
    expect(trustCalls).toEqual([]); // 期待の値は表から(SHA-256 は呼ばない)
  });

  it("集計が失敗したら editorTrust は { state: failed } で、状態のほかの欄は返す(例外にしない)", async () => {
    const q = makeQueue();
    await q.redeploySite(await reqT("site_a", 10, 1));
    trustFail = true;
    const st = await q.instanceStatus({ adminOrigin: ORIGIN_A });
    expect(st.editorTrust).toEqual({ state: "failed" });
    const { editorTrust: _t, ...rest } = st;
    expect(rest).toEqual(await q.instanceStatus());
    expect(errSpy).toHaveBeenCalledWith("static editor trust count failed", "trust failed");
    expect(storage.data.has(TABLE_KEY)).toBe(false); // 計算できた値が無ければ表を書かない(計算できた分は残す: 下の「途中で止められても」)
    trustFail = false;
    expect(await countsOf(q, ORIGIN_A)).toMatchObject({ state: "ok", match: 1 }); // 次の呼び出しで直る
  });

  it("forcePending: 全件一致で強制の作り直しを受け付けた後、別のサイトの flush で世代が進んでも、強制の配置が済むまで true", async () => {
    const q = makeQueue();
    await q.redeploySite(req("site_a", 10, 1, 1));
    await q.redeploySite(req("site_b", 20, 1, 1));
    expect((await q.instanceStatus()).forcePending).toBe(false);
    await q.redeploySites({ protocol: 1, sites: [el("site_a", 10, 2, 1)], force: true, flush: "soon" }); // 同じ中身
    await q.redeploySite(req("site_b", 20, 2, 1)); // 別のサイトの同期の flush(manifest が同じで API を呼ばない)
    const st = await q.instanceStatus();
    expect(st.sites.every((s) => s.deployed !== null && s.deployed.epoch === s.accepted.epoch && s.deployed.seq === s.accepted.seq)).toBe(true); // 配信待ちのサイトは無い
    expect(st.forcePending).toBe(true);
    expect((await q.instanceStatus({ adminOrigin: ORIGIN_A })).forcePending).toBe(true); // adminOrigin の有無に関わらず返す
    expect(deploys).toHaveLength(2);
    await q.tick(); // 強制の配置
    expect(deploys).toHaveLength(3);
    expect((await q.instanceStatus()).forcePending).toBe(false);
  });

  // 期待の値の表を 1 回で作り切れない規模(1 回に計算する SHA-256 に上限がある)
  describe("期待の値の表を分けて作る", () => {
    /** n 個のサイトを受け付ける(配らない。site_1 … の順) */
    async function acceptSites(q: DeployQueueLogic, n: number, origin = ORIGIN_A): Promise<string[]> {
      const ids = Array.from({ length: n }, (_, i) => `site_${String(i + 1).padStart(4, "0")}`);
      for (let i = 0; i < ids.length; i += 5) {
        const sites = await Promise.all(ids.slice(i, i + 5).map((id, j) => elT(id, 10 + i + j, 1, origin)));
        await q.redeploySites({ protocol: 1, sites, flush: "later" });
      }
      return ids;
    }
    const tableOf = () => storage.data.get(TABLE_KEY) as { adminOrigin: string; sites: Array<[string, string]> } | undefined;
    const tableIds = () => (tableOf()?.sites ?? []).map(([id]) => id).sort();

    it("上限を超える件数: 1 回目は failed で表が途中まで保存され、続きの呼び出しで進み、そろった回で件数が正しい", async () => {
      const q = makeQueue(RT, 2, 2);
      const ids = await acceptSites(q, 5);
      trustCalls = [];
      // 1 回目: 2 件だけ計算して保存し、集計は failed(ほかの欄は返す)
      const first = await q.instanceStatus({ adminOrigin: ORIGIN_A });
      expect(first.editorTrust).toEqual({ state: "failed" });
      const { editorTrust: _t, ...rest } = first;
      expect(rest).toEqual(await q.instanceStatus());
      expect(trustCalls).toHaveLength(2);
      expect(tableOf()?.adminOrigin).toBe(ORIGIN_A);
      expect(tableIds()).toEqual(ids.slice(0, 2));
      // 表を作っている途中は失敗ではないので、失敗のログを出さない
      expect(errSpy).not.toHaveBeenCalledWith("static editor trust count failed", expect.anything());
      // 2 回目: 続きの 2 件
      expect((await q.instanceStatus({ adminOrigin: ORIGIN_A })).editorTrust).toEqual({ state: "failed" });
      expect(trustCalls).toHaveLength(4);
      expect(tableIds()).toEqual(ids.slice(0, 4));
      // 3 回目: 残りの 1 件を計算して、同じ回でそろった件数を返す
      expect(await countsOf(q, ORIGIN_A)).toEqual({ state: "ok", adminOrigin: ORIGIN_A, match: 0, pending: 5, missing: 0, stale: 0, removing: 0 });
      expect(trustCalls).toHaveLength(5);
      expect(new Set(trustCalls).size).toBe(5); // 同じサイトを計算し直さない
      expect(Object.fromEntries(tableOf()!.sites)).toEqual(Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await editorTrustOf(id, ORIGIN_A)] as const))));
      // そろった後は計算も put も無い
      const putSpy = vi.spyOn(storage, "put");
      trustCalls = [];
      expect(await countsOf(q, ORIGIN_A)).toMatchObject({ state: "ok", pending: 5 });
      expect(trustCalls).toEqual([]);
      expect(putSpy).not.toHaveBeenCalled();
    });

    it("既定の上限(TRUST_HASH_BATCH)を超えると 1 回目は failed、次の回でそろう", async () => {
      const q = makeQueue();
      await acceptSites(q, TRUST_HASH_BATCH + 1);
      trustCalls = [];
      expect((await q.instanceStatus({ adminOrigin: ORIGIN_A })).editorTrust).toEqual({ state: "failed" });
      expect(trustCalls).toHaveLength(TRUST_HASH_BATCH);
      expect(await countsOf(q, ORIGIN_A)).toMatchObject({ state: "ok", pending: TRUST_HASH_BATCH + 1 });
      expect(trustCalls).toHaveLength(TRUST_HASH_BATCH + 1);
    });

    it("途中で止められても保存済みの分は失われない(計算の失敗・DO の作り直し)", async () => {
      const q = makeQueue(RT, 2, 2);
      const ids = await acceptSites(q, 5);
      trustCalls = [];
      await q.instanceStatus({ adminOrigin: ORIGIN_A }); // 2 件を保存
      expect(tableIds()).toEqual(ids.slice(0, 2));
      // 2 回目の呼び出しの 2 件目の計算が失敗: 集計は failed、1 件目の計算と前の 2 件は残る
      trustFailAt = 4;
      expect((await q.instanceStatus({ adminOrigin: ORIGIN_A })).editorTrust).toEqual({ state: "failed" });
      expect(errSpy).toHaveBeenCalledWith("static editor trust count failed", "trust failed");
      expect(tableIds()).toEqual(ids.slice(0, 3));
      trustFailAt = 0;
      // DO の作り直し(同じ storage)でも、保存済みの分は計算し直さない
      trustCalls = [];
      expect(await countsOf(makeQueue(RT, 2, 2), ORIGIN_A)).toMatchObject({ state: "ok", pending: 5 });
      expect(trustCalls.sort()).toEqual(ids.slice(3).map((id) => `${id}@${ORIGIN_A}`));
    });

    it("途中で adminOrigin を変えたら、表を最初から作り直す(前の origin の値を混ぜない)", async () => {
      const q = makeQueue(RT, 2, 2);
      const ids = await acceptSites(q, 5);
      await q.instanceStatus({ adminOrigin: ORIGIN_A }); // A の 2 件
      trustCalls = [];
      expect((await q.instanceStatus({ adminOrigin: ORIGIN_B })).editorTrust).toEqual({ state: "failed" });
      expect(trustCalls).toEqual(ids.slice(0, 2).map((id) => `${id}@${ORIGIN_B}`));
      expect(tableOf()?.adminOrigin).toBe(ORIGIN_B);
      expect(tableIds()).toEqual(ids.slice(0, 2));
      await q.instanceStatus({ adminOrigin: ORIGIN_B });
      expect(await countsOf(q, ORIGIN_B)).toMatchObject({ state: "ok", stale: 0, missing: 5 }); // 受け付けた値は A の値(期待 B と違う)
      expect(Object.fromEntries(tableOf()!.sites)).toEqual(Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await editorTrustOf(id, ORIGIN_B)] as const))));
      // A に戻すと、また最初から
      trustCalls = [];
      expect((await q.instanceStatus({ adminOrigin: ORIGIN_A })).editorTrust).toEqual({ state: "failed" });
      expect(trustCalls).toEqual(ids.slice(0, 2).map((id) => `${id}@${ORIGIN_A}`));
    });

    it("削除したサイトの掃除と途中の表が食い違わない(消えたサイトを表から外し、残りがそろえば ok)", async () => {
      const q = makeQueue(RT, 2, 2);
      const ids = await acceptSites(q, 5);
      await q.instanceStatus({ adminOrigin: ORIGIN_A }); // ids[0], ids[1]
      // 表にあるサイトと、まだ表に無いサイトを 1 つずつ削除する(墓標を配り終える)
      await q.removeSite({ protocol: 1, siteId: ids[0]!, generation: { epoch: 10, seq: SITE_REMOVED_SEQ } });
      await q.removeSite({ protocol: 1, siteId: ids[4]!, generation: { epoch: 14, seq: SITE_REMOVED_SEQ } });
      trustCalls = [];
      // 残りは ids[1](表にある)・ids[2]・ids[3](この回の 2 件)なので、この回でそろう
      expect(await countsOf(q, ORIGIN_A)).toMatchObject({ state: "ok", match: 3, pending: 0, missing: 0, stale: 0, removing: 0 });
      expect(trustCalls.sort()).toEqual([ids[2], ids[3]].map((id) => `${id}@${ORIGIN_A}`));
      expect(tableIds()).toEqual([ids[1], ids[2], ids[3]]);
    });

    it("SHA-256 はロックの外で計算する: 計算を止めている間も受け付け・tick・引数なしの状態が進む", async () => {
      const q = makeQueue(RT, 2, 10);
      const ids = await acceptSites(q, 2);
      const g = gateTrust(ORIGIN_A);
      const pendingStatus = q.instanceStatus({ adminOrigin: ORIGIN_A });
      await g.started;
      // 計算の途中に、新しいサイトの受け付け(同期の flush を含む)・tick・引数なしの状態が待たされずに終わる
      const timeout = <T>(p: Promise<T>) => Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 500))]);
      expect(await timeout(q.redeploySite(await reqT("site_new", 90, 1)))).toMatchObject({ state: "deployed" });
      expect(await timeout(q.tick())).toBeUndefined();
      expect(await timeout(q.instanceStatus())).not.toBe("timeout");
      // 計算の途中に削除したサイトは表に入れない
      expect(await timeout(q.removeSite({ protocol: 1, siteId: ids[1]!, generation: { epoch: 11, seq: SITE_REMOVED_SEQ } }))).toMatchObject({ state: "deployed" });
      g.release();
      // 返す欄は計算の後の状態(新しいサイトが表に無いので failed)
      const st = await pendingStatus;
      expect(st.editorTrust).toEqual({ state: "failed" });
      expect(st.sites.map((s) => s.siteId).sort()).toEqual([ids[0], ids[1], "site_new"].sort());
      expect(tableIds()).toEqual([ids[0]]);
      trustGate = null;
      expect(await countsOf(q, ORIGIN_A)).toMatchObject({ state: "ok", match: 2, pending: 0, removing: 0 }); // 受け付けの同期の flush で両方とも配った
      expect(tableIds()).toEqual([ids[0], "site_new"].sort());
    });

    it("計算の途中に別の origin の呼び出しが表を書いたら、その表に書き足さない", async () => {
      const q = makeQueue(RT, 2, 10);
      await acceptSites(q, 3);
      const g = gateTrust(ORIGIN_A);
      const pendingA = q.instanceStatus({ adminOrigin: ORIGIN_A });
      await g.started;
      expect(await countsOf(q, ORIGIN_B)).toMatchObject({ state: "ok", missing: 3 }); // B の表がそろう
      g.release();
      expect((await pendingA).editorTrust).toEqual({ state: "failed" });
      const t = tableOf()!;
      expect(t.adminOrigin).toBe(ORIGIN_B);
      expect(t.sites).toHaveLength(3);
      for (const [id, v] of t.sites) expect(v).toBe(await editorTrustOf(id, ORIGIN_B));
    });
  });
});
