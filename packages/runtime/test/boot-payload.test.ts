import { describe, it, expect } from "vitest";
import type { CompiledConfig, CompiledConfigV2, RuntimeSettings } from "@wtt/core";
import { bakeBootstrap, parseCompiledConfig, parseSiteSettings, withoutLegacyNames } from "@wtt/core";
import { createRuntime, parseBootPayload, type RuntimeDeps } from "../src/runtime";
import { isConversionPayloads, isExposurePayloads } from "../src/analytics";
import { baseConfig, baseSettings } from "./fixtures";

// 実 shape(@wtt/core)から組み立てる。ここが core の schema とズレたら検知できるようにする(review finding)
const validConfig: CompiledConfig = {
  schemaVersion: 3,
  version: 3,
  siteId: "site_b",
  siteSalt: "salt_test",
  needsProfile: false,
  patterns: {},
  prehide: {},
  exposureSelectors: {},
  goals: [],
  experiments: [],
};

const validSettings: RuntimeSettings = {
  mode: "A",
  idSource: "ab",
  visitorCookieName: "_ab_vid",
  uuidCookieEnabled: false,
  uuidCookieName: "_ab_uuid",
  previousCookieNames: [],
  decisionTimeoutMs: 1000,
  consentMode: "implicit",
};

describe("parseBootPayload (plan 3 task 2 — final implementation, no zod)", () => {
  it("accepts a well-formed { config, settings } payload", () => {
    const result = parseBootPayload({ config: validConfig, settings: validSettings });
    expect(result).toEqual({ config: validConfig, settings: validSettings });
  });

  it("boot_payload_rejects_malformed_cookie_domains", () => {
    // B139 §4.1: edgeHosts・cookieDomains は文字列の配列、previousCookieDomains は { domain, until } の配列。違えば起動しない(fail-closed)
    const bad: Array<Record<string, unknown>> = [
      { edgeHosts: "www.example.com" },
      { edgeHosts: [1] },
      { cookieDomains: {} },
      { cookieDomains: [null] },
      { previousCookieDomains: "example.com" },
      { previousCookieDomains: ["example.com"] },
      { previousCookieDomains: [{ domain: "example.com" }] },
      { previousCookieDomains: [{ domain: 1, until: 1 }] },
      { previousCookieDomains: [{ domain: "example.com", until: "1" }] },
      { previousCookieDomains: [null] },
    ];
    for (const extra of bad) expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, ...extra } }), JSON.stringify(extra)).toBeNull();
  });

  it("boot_payload_accepts_missing_sharing_fields", () => {
    // 3 項目が無い配信ファイル(焼き直し前)は、そのまま起動する(読む所は空の配列として扱う)
    expect(parseBootPayload({ config: validConfig, settings: validSettings })).toEqual({ config: validConfig, settings: validSettings });
    const withFields = { ...validSettings, edgeHosts: ["www.example.com"], cookieDomains: ["example.com"], previousCookieDomains: [{ domain: "old.test", until: 1 }] };
    expect(parseBootPayload({ config: validConfig, settings: withFields })).toEqual({ config: validConfig, settings: withFields });
  });

  it("apiBase は任意の文字列。無ければ省き、文字列でなければ boot 全体を拒否する(決定 52 (7))", () => {
    expect(parseBootPayload({ config: validConfig, settings: validSettings, apiBase: "https://edge.example" })).toEqual({ config: validConfig, settings: validSettings, apiBase: "https://edge.example" });
    expect(parseBootPayload({ config: validConfig, settings: validSettings })).toEqual({ config: validConfig, settings: validSettings });
    expect(parseBootPayload({ config: validConfig, settings: validSettings, apiBase: 1 })).toBeNull();
  });

  it("runtime_ignores_unknown_boot_fields", async () => {
    // ビジュアルエディタの editorTrust は runtime が読まない欄。焼いた配信ファイルでも今までどおり通常起動する
    const editorTrust = "0123456789abcdef0123456789abcdef";
    expect(parseBootPayload({ config: validConfig, settings: validSettings, editorTrust })).toEqual({ config: validConfig, settings: validSettings });
    document.body.innerHTML = `<h1 class="hero-title">orig</h1>`;
    window.location.hash = "";
    const deps: RuntimeDeps = {
      win: window as RuntimeDeps["win"],
      doc: document,
      fetchFn: (() => Promise.resolve(new Response(null, { status: 204 }))) as unknown as typeof fetch,
      scriptSrc: "https://edge.test/s/site_unit.js",
      nonce: null,
    };
    const api = createRuntime(deps, { config: baseConfig, settings: baseSettings, editorTrust });
    await new Promise((r) => setTimeout(r, 0)); // 識別子の用意(非同期)を待つ
    expect(api.getPreviewReport()).toBeNull(); // 通常モード(NOOP でも preview でもない)
    expect(Object.keys(api.getAssignments())).toEqual(["exp_hero"]); // 割当てまで進む = 通常起動
  });

  it("rejects non-object / null payloads", () => {
    expect(parseBootPayload(null)).toBeNull();
    expect(parseBootPayload(undefined)).toBeNull();
    expect(parseBootPayload("nope")).toBeNull();
    expect(parseBootPayload(42)).toBeNull();
    expect(parseBootPayload([])).toBeNull(); // 配列は typeof "object" だが config/settings が欠落し reject される
  });

  it("rejects unknown schemaVersion (spec §6.4: 未知 schemaVersion は何も適用しない)", () => {
    // B69: 版 2 は deployer・control が版 3 に変換してから焼くので、runtime が受けるのは版 3 だけ
    expect(parseBootPayload({ config: { ...validConfig, schemaVersion: 2 }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, schemaVersion: 4 }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, schemaVersion: undefined }, settings: validSettings })).toBeNull();
  });

  it("rejects malformed config field types", () => {
    expect(parseBootPayload({ config: { ...validConfig, experiments: "not-an-array" }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, siteId: 123 }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, version: "3" }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, siteSalt: 123 }, settings: validSettings })).toBeNull();
  });

  it("rejects malformed prehide / exposureSelectors / patterns (r1 CL-High-1: for-of / Object.values 前提のコレクション形)", () => {
    expect(parseBootPayload({ config: { ...validConfig, prehide: [] }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, prehide: "x" }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, exposureSelectors: [] }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, exposureSelectors: "x" }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, patterns: [] }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, patterns: "x" }, settings: validSettings })).toBeNull();
  });

  it("rejects non-array goals", () => {
    expect(parseBootPayload({ config: { ...validConfig, goals: "not-an-array" }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, goals: {} }, settings: validSettings })).toBeNull();
  });

  it("rejects malformed settings field types", () => {
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, visitorCookieName: 1 } })).toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, visitorCookieName: undefined } })).toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, uuidCookieName: 1 } })).toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, uuidCookieEnabled: "false" } })).toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, idSource: 1 } })).toBeNull();
  });

  it("rejects a malformed previousCookieNames (must be an array of strings)", () => {
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, previousCookieNames: "not-an-array" } })).toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, previousCookieNames: [1, 2] } })).toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, previousCookieNames: ["ok", 1] } })).toBeNull();
  });

  it("rejects a non-finite / non-number decisionTimeoutMs", () => {
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, decisionTimeoutMs: "1000" } })).toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, decisionTimeoutMs: Infinity } })).toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, decisionTimeoutMs: NaN } })).toBeNull();
  });

  it("rejects a consentMode outside implicit | required", () => {
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, consentMode: "optional" } })).toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, consentMode: undefined } })).toBeNull();
  });

  it("rejects a mode outside A | B", () => {
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, mode: "C" } })).toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, mode: undefined } })).toBeNull();
  });

  it("accepts analytics settings and exposurePayloads, rejects malformed shapes (spec §10.9: 欠落は既定へ、型不正は拒否)", () => {
    const analytics = {
      extraKey: "wtt_x",
      exposure: { event: "wtt_exposure", keys: { experimentId: "a", experimentName: "b", variantId: "c", variantName: "d" } },
      conversion: { event: "wtt_conversion", keys: { goalId: "e", goalName: "f" } },
    };
    const payloads = { exp: { vA: { experimentId: "exp", experimentName: "E", variantId: "vA", variantName: "A", extra: {} } } };
    expect(parseBootPayload({ config: { ...validConfig, exposurePayloads: payloads }, settings: { ...validSettings, analytics } })).not.toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: validSettings })).not.toBeNull(); // 両方欠落 = 旧 record
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, analytics: "x" } })).toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, analytics: { extraKey: 1 } } })).toBeNull();
    // 決定 62: dataLayerName は欠落なら既定(決定 62 より前の bootstrap)、型不正は拒否
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, analytics: { ...analytics, dataLayerName: "myDL" } } })).not.toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, analytics: { ...analytics, dataLayerName: 1 } } })).toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, analytics: { ...analytics, exposure: { event: "x" } } } })).toBeNull(); // keys 欠落
    expect(parseBootPayload({ config: validConfig, settings: { ...validSettings, analytics: { ...analytics, conversion: { event: "x", keys: { goalId: "g" } } } } })).toBeNull(); // goalName 欠落
    expect(parseBootPayload({ config: { ...validConfig, exposurePayloads: [] }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, exposurePayloads: "x" }, settings: validSettings })).toBeNull();
    // 内側の階層も見る(§10.9「型不正は拒否」。CX-Medium-3 / CL-Medium-1)
    const p = payloads.exp.vA;
    expect(parseBootPayload({ config: { ...validConfig, exposurePayloads: { exp: [] } }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, exposurePayloads: { exp: { vA: null } } }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, exposurePayloads: { exp: { vA: {} } } }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, exposurePayloads: { exp: { vA: { ...p, experimentName: 1 } } } }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, exposurePayloads: { exp: { vA: { ...p, extra: null } } } }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, exposurePayloads: { exp: { vA: { ...p, extra: [] } } } }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, exposurePayloads: { exp: { vA: { ...p, extra: { k: 1 } } } } }, settings: validSettings })).toBeNull();
  });
  it("rejects_malformed_conversion_payloads", () => {
    const ok = { g: { goalId: "g", goalName: "G" } };
    expect(parseBootPayload({ config: { ...validConfig, conversionPayloads: ok }, settings: validSettings })).not.toBeNull();
    expect(parseBootPayload({ config: validConfig, settings: validSettings })).not.toBeNull(); // 欠落は目標 ID に落ちる
    expect(parseBootPayload({ config: { ...validConfig, conversionPayloads: [] }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, conversionPayloads: "x" }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, conversionPayloads: { g: "G" } }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, conversionPayloads: { g: { goalId: "g" } } }, settings: validSettings })).toBeNull();
    expect(parseBootPayload({ config: { ...validConfig, conversionPayloads: { g: { goalId: "g", goalName: 1 } } }, settings: validSettings })).toBeNull();
  });

  it("baked_legacy_payloads_pass_runtime_checks", () => {
    // 名前入り・conversionPayloads 無しの古い config(版 2)を core が変換した出力を、runtime の起動前検査が通す
    // (core が埋める payload の形と runtime の検査がずれたら、全サイトの計測が止まる)
    const exp = baseConfig.experiments[0]!;
    const legacy: CompiledConfigV2 = {
      ...baseConfig,
      schemaVersion: 2,
      goals: [{ id: "g_cta", name: "CTA click", type: "CUSTOM", config: {} }],
      experiments: [{ ...exp, name: "Hero", urlMatch: exp.urlMatch.include[0]!.page, variants: exp.variants.map((v) => ({ ...v, name: v.id })) }],
    };
    expect(legacy.conversionPayloads).toBeUndefined();
    const out = withoutLegacyNames(legacy);
    expect(isExposurePayloads(out.exposurePayloads)).toBe(true);
    expect(isConversionPayloads(out.conversionPayloads)).toBe(true);
    // 版 3 に読み替えて bake した後(JSON 化した後)でも同じ。名前のキーは残らない
    const upgraded = parseCompiledConfig(legacy);
    expect(upgraded?.schemaVersion).toBe(3);
    const site = parseSiteSettings({ settingsVersion: 1, siteId: "site_unit", hosts: ["a.example"], allowedOrigins: ["https://a.example"] })!;
    const baked = bakeBootstrap(upgraded!, site, "/*RUNTIME*/");
    const m = /self\.__WTT_BOOT__=(.*);\n/.exec(baked);
    expect(m, "bootstrap に boot JSON がある").not.toBeNull();
    const boot = JSON.parse(m![1]!) as { config: { exposurePayloads: unknown; conversionPayloads: unknown } };
    expect(isExposurePayloads(boot.config.exposurePayloads)).toBe(true);
    expect(isConversionPayloads(boot.config.conversionPayloads)).toBe(true);
    expect(parseBootPayload(boot)).not.toBeNull();
  });
});
