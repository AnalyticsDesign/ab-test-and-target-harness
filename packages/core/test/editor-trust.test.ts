import { describe, expect, it } from "vitest";
import { EDITOR_TRUST_RE, editorAdminOrigin, editorTrustOf, isEditorOriginPairAllowed } from "../src/index";

describe("editorTrustOf", () => {
  it("既知の値(SHA-256 の先頭 16 バイトの小文字 hex)", async () => {
    const v = await editorTrustOf("site_a", "https://admin.example");
    expect(v).toBe("1ad6181611d8dd51803b90989a3ac1f0");
    expect(v).toMatch(EDITOR_TRUST_RE);
  });
  it("siteId か adminOrigin が違えば違う値", async () => {
    const a = await editorTrustOf("site_a", "https://admin.example");
    expect(await editorTrustOf("site_b", "https://admin.example")).not.toBe(a);
    expect(await editorTrustOf("site_a", "https://admin2.example")).not.toBe(a);
  });
});

describe("EDITOR_TRUST_RE", () => {
  it("32 字の小文字 16 進だけ", () => {
    expect(EDITOR_TRUST_RE.test("0".repeat(32))).toBe(true);
    for (const bad of ["0".repeat(31), "0".repeat(33), "A".repeat(32), "g".repeat(32), ""]) expect(EDITOR_TRUST_RE.test(bad)).toBe(false);
  });
});

describe("editorAdminOrigin", () => {
  it("https の URL から origin を取る", () => {
    expect(editorAdminOrigin("https://admin.example/")).toBe("https://admin.example");
    expect(editorAdminOrigin("https://admin.example:443/x")).toBe("https://admin.example");
  });
  it("localhost の http は通す", () => {
    expect(editorAdminOrigin("http://localhost:3000")).toBe("http://localhost:3000");
    expect(editorAdminOrigin("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
  });
  it("https でない・読めない・未指定は null", () => {
    expect(editorAdminOrigin("http://admin.example")).toBeNull();
    expect(editorAdminOrigin("not a url")).toBeNull();
    expect(editorAdminOrigin(undefined)).toBeNull();
  });
});

describe("isEditorOriginPairAllowed", () => {
  it("異なる hostname の https 同士は可", () => {
    expect(isEditorOriginPairAllowed("https://shop.example", "https://admin.example")).toBe(true);
  });
  it("同じ hostname は(ポートが違っても)不可", () => {
    expect(isEditorOriginPairAllowed("https://shop.example:8443", "https://shop.example")).toBe(false);
    expect(isEditorOriginPairAllowed("http://localhost:8791", "http://localhost:3000")).toBe(false);
  });
  it("末尾の . の有無だけが違う hostname も同じとみなして不可(page.ts の host の照合と同じ扱い)", () => {
    expect(isEditorOriginPairAllowed("https://shop.example.", "https://shop.example:8443")).toBe(false);
    expect(isEditorOriginPairAllowed("https://shop.example", "https://SHOP.example.")).toBe(false);
    expect(isEditorOriginPairAllowed("https://shop.example..", "https://shop.example")).toBe(false);
    // 末尾の . を落とすのは比べるときだけ。違う hostname なら今までどおり可
    expect(isEditorOriginPairAllowed("https://shop.example.", "https://admin.example.")).toBe(true);
  });
  it("localhost. は localhost の http の例外に入らない(末尾の . を落とすのは同じ hostname の比べだけ)", () => {
    expect(isEditorOriginPairAllowed("http://localhost.:8791", "http://127.0.0.1:3000")).toBe(false);
  });
  it("両方が localhost / 127.0.0.1 なら http も可", () => {
    expect(isEditorOriginPairAllowed("http://127.0.0.1:8791", "http://localhost:3000")).toBe(true);
  });
  it("どちらかが https でなければ不可", () => {
    expect(isEditorOriginPairAllowed("http://shop.example", "https://admin.example")).toBe(false);
    expect(isEditorOriginPairAllowed("https://shop.example", "http://admin.example")).toBe(false);
    expect(isEditorOriginPairAllowed("http://localhost:8791", "https://admin.example")).toBe(false);
  });
  it("読めない origin は不可", () => {
    expect(isEditorOriginPairAllowed("nope", "https://admin.example")).toBe(false);
  });
});
