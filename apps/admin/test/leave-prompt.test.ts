import { beforeEach, describe, expect, it } from "vitest";
import { getSnapshot, leavePromptKind, resetFeedbackStoreForTest, setGuard } from "@/lib/feedback-store";

// 離れる前の確認の種類(B173 第 2 段 Task 3)。範囲の登録の組み合わせで、どの文言の確認を出すか(保存の途中 > キーを控えていない > 未保存)
beforeEach(() => {
  resetFeedbackStoreForTest();
});

const kind = () => leavePromptKind(getSnapshot());

describe("leavePromptKind", () => {
  it("saving wins over issuedKey, issuedKey wins over unsaved", () => {
    expect(kind()).toBeNull();
    setGuard("form", { dirty: true, busy: false });
    expect(kind()).toBe("unsaved");
    setGuard("key", { dirty: false, busy: false, prompt: "issuedKey" });
    expect(kind()).toBe("issuedKey");
    setGuard("save", { dirty: false, busy: true });
    expect(kind()).toBe("saving");
    // 同じ範囲の中でも、保存の途中が先
    setGuard("save", null);
    setGuard("key", { dirty: true, busy: true, prompt: "issuedKey" });
    expect(kind()).toBe("saving");
    setGuard("key", null);
    expect(kind()).toBe("unsaved");
    setGuard("form", null);
    expect(kind()).toBeNull();
  });

  // B68(K2 = Q294 案 A): アップロードの待ち行列が動いている間の確認。保存の途中より後、未保存より先
  it("saving wins over uploading, uploading wins over unsaved", () => {
    setGuard("form", { dirty: true, busy: false });
    setGuard("uploads", { dirty: false, busy: false, prompt: "uploading" });
    expect(kind()).toBe("uploading");
    setGuard("detail", { dirty: false, busy: true });
    expect(kind()).toBe("saving");
    setGuard("detail", null);
    setGuard("uploads", { dirty: false, busy: false });
    expect(kind()).toBe("unsaved");
  });

  it("a scope with only prompt issuedKey arms the guard", () => {
    setGuard("key", { dirty: false, busy: false, prompt: "issuedKey" });
    expect(getSnapshot()).toMatchObject({ dirty: false, busy: false, prompt: "issuedKey" });
    expect(kind()).toBe("issuedKey");
    // prompt を外して登録し直すと、守りも外れる
    setGuard("key", { dirty: false, busy: false });
    expect(getSnapshot().prompt).toBeNull();
    expect(kind()).toBeNull();
  });

  // ビジュアルエディタ(要素を選ぶ): ページの窓を開いている間の確認は、未保存が無いときだけ出す
  it("unsaved wins over editorWindow; editorWindow shows only without unsaved changes", () => {
    setGuard("experiment-editor", { dirty: true, busy: false });
    setGuard("editor-window", { dirty: false, busy: false, prompt: "editorWindow" });
    expect(kind()).toBe("unsaved");
    // 窓を閉じると未保存だけに戻る
    setGuard("editor-window", null);
    expect(kind()).toBe("unsaved");
    // 未保存が無ければ editorWindow の文言
    setGuard("editor-window", { dirty: false, busy: false, prompt: "editorWindow" });
    setGuard("experiment-editor", { dirty: false, busy: false });
    expect(kind()).toBe("editorWindow");
    setGuard("editor-window", null);
    expect(kind()).toBeNull();
  });

  it("issuedKey and uploading win over editorWindow regardless of registration order", () => {
    setGuard("editor-window", { dirty: false, busy: false, prompt: "editorWindow" });
    setGuard("uploads", { dirty: false, busy: false, prompt: "uploading" });
    expect(kind()).toBe("uploading");
    setGuard("uploads", null);
    setGuard("key", { dirty: false, busy: false, prompt: "issuedKey" });
    expect(kind()).toBe("issuedKey");
    setGuard("save", { dirty: false, busy: true });
    expect(kind()).toBe("saving");
  });
});
