// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaticDeliveryPanel } from "@/components/static/StaticDeliveryPanel";
import { REFRESH_TIMEOUT } from "@/lib/busy-notice";
import type { StaticHealthView } from "@/lib/types";

// 配信ファイルの画面: 「管理画面とつなぐための値」の行は、最新の要求の結果だけで決まる(遅れて届いた古い応答は使わない)

const api = vi.fn();
vi.mock("@/lib/client", () => ({ api: (...a: unknown[]) => api(...a) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), prefetch: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/w/me/static-delivery",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/ConfirmProvider", () => ({ useConfirm: () => vi.fn().mockResolvedValue(true) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const realImmediate = setImmediate;
const settle = async () => {
  await act(async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => realImmediate(r));
  });
};

const trust = { match: 5, stale: 0, missing: 0, pending: 0, removing: 0, computedAt: "2026-11-26T01:00:00.000Z" };
const base = {
  pendingSites: [],
  removingSites: [],
  lastError: null,
  failures: 0,
  lastDeployedAt: null,
  mismatchSites: [],
  unknownSites: [],
  undeliveredSites: [],
  publishedSites: 5,
  unpublishedWithFiles: 0,
  removingInD1: 0,
  needsAttention: false,
  editorTrust: trust,
  editorTrustUnavailable: null,
  forcePending: false,
};
const initial = base as StaticHealthView;

type Deferred = { resolve: (v: unknown) => void; reject: (e: unknown) => void };
let pending: Deferred[] = [];
let root: Root;
let host: HTMLDivElement;

const trustText = () => [...host.querySelectorAll("tr")].find((r) => r.textContent?.startsWith("管理画面とつなぐための値"))?.textContent ?? "";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  pending = [];
  api.mockReset();
  api.mockImplementation((method: string, path: string) => {
    if (method === "POST") return Promise.resolve({ requested: 1, removed: 0, skippedRemoving: 0, failed: [], next: null });
    if (path === "/static/status") return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    return Promise.reject(new Error("unexpected " + path));
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

/** 作り直しを押す → 取り直し A(保留)→ 10 秒後の取り直し B(保留)。pending[0] = A、pending[1] = B */
async function startTwoFetches() {
  await act(async () => root.render(<StaticDeliveryPanel initial={initial} />));
  const btn = [...host.querySelectorAll("button")].find((b) => b.textContent === "公開中の全サイトの配信ファイルを作り直す")!;
  await act(async () => btn.click());
  await settle();
  expect(pending).toHaveLength(1);
  await act(async () => {
    vi.advanceTimersByTime(10_000);
  });
  await settle();
  expect(pending).toHaveLength(2);
}

describe("StaticDeliveryPanel の管理画面とつなぐための値", () => {
  it("最初は渡された件数を出す", async () => {
    await act(async () => root.render(<StaticDeliveryPanel initial={initial} />));
    expect(trustText()).toContain("一致 5・古い値 0・値が無い 0・未配信 0");
  });

  it("A を始める → B を始める → B が失敗 → A が成功: 確かめられませんのまま", async () => {
    await startTwoFetches();
    await act(async () => pending[1]!.reject(new Error("503")));
    await settle();
    expect(trustText()).toContain("確かめられません");
    await act(async () => pending[0]!.resolve({ ...base, editorTrust: { ...trust, match: 9 } }));
    await settle();
    expect(trustText()).toContain("確かめられません");
    expect(trustText()).not.toContain("一致 9");
  });

  it("B が成功 → 古い A の失敗が後から届く: 新しい成功の表示のまま", async () => {
    await startTwoFetches();
    await act(async () => pending[1]!.resolve({ ...base, editorTrust: { ...trust, match: 7 } }));
    await settle();
    expect(trustText()).toContain("一致 7");
    await act(async () => pending[0]!.reject(new Error("503")));
    await settle();
    expect(trustText()).toContain("一致 7");
    expect(trustText()).not.toContain("確かめられません");
  });

  it("最新の取り直しで欄が欠けた応答なら、前の件数を残さない", async () => {
    await startTwoFetches();
    await act(async () => pending[1]!.resolve({ ...base, editorTrust: undefined, editorTrustUnavailable: undefined }));
    await settle();
    expect(trustText()).toContain("確かめられません");
    expect(trustText()).not.toContain("一致 5");
  });

  // 作り直しの直後の取り直し A が 10 秒の上限を過ぎ(再読み込みの案内)、10 秒後の取り直し B が成功したら、案内も消す
  const staleShown = () => host.textContent?.includes(REFRESH_TIMEOUT) ?? false;
  /** 覆いの最短の表示(300 ms)を過ぎさせる(上限切れの後の処理が、その後に結果を返す) */
  const passBusyMin = async () => {
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    await settle();
  };

  it("A が上限を過ぎて再読み込みの案内 → B が成功: 案内を消す", async () => {
    await startTwoFetches();
    await passBusyMin();
    expect(staleShown()).toBe(true);
    await act(async () => pending[1]!.resolve({ ...base, editorTrust: { ...trust, match: 7 } }));
    await settle();
    expect(trustText()).toContain("一致 7");
    expect(staleShown()).toBe(false);
    // 古い A の結果が後から届いても、案内も件数も戻らない
    await act(async () => pending[0]!.reject(new Error("aborted")));
    await settle();
    expect(staleShown()).toBe(false);
    expect(trustText()).toContain("一致 7");
  });

  it("B の成功が A の上限切れの知らせより先に届いても、案内を出さない", async () => {
    await act(async () => root.render(<StaticDeliveryPanel initial={initial} />));
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent === "公開中の全サイトの配信ファイルを作り直す")!;
    await act(async () => btn.click());
    await settle();
    expect(pending).toHaveLength(1);
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      // 10 秒後の取り直し B は時計の中で始まる。上限切れの後の処理(案内を出す)より先に B を成功させる
      expect(pending).toHaveLength(2);
      pending[1]!.resolve({ ...base, editorTrust: { ...trust, match: 8 } });
    });
    await settle();
    await passBusyMin();
    expect(trustText()).toContain("一致 8");
    expect(staleShown()).toBe(false);
  });

  it("B も失敗したら、案内は残る", async () => {
    await startTwoFetches();
    await passBusyMin();
    await act(async () => pending[1]!.reject(new Error("503")));
    await settle();
    expect(staleShown()).toBe(true);
  });
});
