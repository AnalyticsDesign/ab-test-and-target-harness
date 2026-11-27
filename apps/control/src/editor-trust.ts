import { EDITOR_TRUST_RE, editorAdminOrigin, editorTrustOf, type StaticInstanceStatus } from "@wtt/core";
import type { Env } from "./env";

/**
 * ビジュアルエディタの信頼の値(editorTrust)を、サイトごとに配信ファイルへ焼くための control の側。
 * 値 = core の editorTrustOf(サイト ID, 管理画面の origin)。origin は AB_ADMIN_URL から取る(URL として読めない・https でない
 * (localhost / 127.0.0.1 の http は可)なら null で、焼かない)。依頼(個別・一括)・digest・公開の警告の大きさの計算が同じ値を使う
 */

/**
 * 値の計算の関数。試験で計算だけを失敗させるための差し替えの口(`vi.spyOn(editorTrustCompute, "fn")`)。
 * crypto.subtle.digest そのものを止めると、公開の本文のハッシュや配信の digest まで止まるため、ここだけを差し替える
 */
export const editorTrustCompute: { fn: (siteId: string, adminOrigin: string) => Promise<string> } = { fn: editorTrustOf };

/** AB_ADMIN_URL の解釈を覚える(同じ文字列なら解釈し直さない。1 回の要求の中で何サイト分を作っても origin は 1 つの安定した値) */
let memo: { url: string | undefined; origin: string | null } | null = null;

/** 管理画面の origin(AB_ADMIN_URL が使えなければ null) */
export function editorAdminOriginOf(env: Env): string | null {
  if (memo === null || memo.url !== env.AB_ADMIN_URL) memo = { url: env.AB_ADMIN_URL, origin: editorAdminOrigin(env.AB_ADMIN_URL) };
  return memo.origin;
}

/**
 * サイトの editorTrust と、無いときの理由。
 * - unset = 設定で値が無い(AB_ADMIN_URL が使えない)。焼かないのが正しい状態
 * - failed = 期待の値を計算できなかった(crypto.subtle.digest の失敗・形の違う値)。本当の値は分からない
 * ログにはサイトの値を出さない
 */
export type EditorTrustResult = { kind: "value"; value: string } | { kind: "unset" } | { kind: "failed" };
export async function editorTrustResultFor(env: Env, siteId: string): Promise<EditorTrustResult> {
  const origin = editorAdminOriginOf(env);
  if (origin === null) return { kind: "unset" };
  try {
    const v = await editorTrustCompute.fn(siteId, origin);
    if (EDITOR_TRUST_RE.test(v)) return { kind: "value", value: v };
    console.error("editor trust compute failed", siteId, "unexpected value shape");
    return { kind: "failed" };
  } catch (e) {
    console.error("editor trust compute failed", siteId, e instanceof Error ? e.message : String(e));
    return { kind: "failed" };
  }
}

/**
 * 送る道(公開・作り直し・公開の警告の大きさ)のサイトの editorTrust。設定で値が無い・計算が失敗したなら null(焼かない)。
 * 失敗は配信を止めない(公開・作り直しは値なしで進む)。比べる道は editorTrustResultFor で「計算できなかった」を分ける
 */
export async function editorTrustFor(env: Env, siteId: string): Promise<string | null> {
  const r = await editorTrustResultFor(env, siteId);
  return r.kind === "value" ? r.value : null;
}

/** 比べる道で期待の editorTrust を計算できなかった(その行は確かめられない。食い違いにも一致にもしない) */
export class EditorTrustUnknownError extends Error {
  constructor(siteId: string) {
    super(`editor trust unknown: ${siteId}`);
    this.name = "EditorTrustUnknownError";
  }
}

/** 依頼の入力に editorTrust を足す。null なら欄ごと省く(個別・一括の依頼の strict の形は null を受けない) */
export function withEditorTrust<T extends object>(input: T, editorTrust: string | null): T & { editorTrust?: string } {
  return editorTrust === null ? input : { ...input, editorTrust };
}

/** GET /static/status の editorTrust の件数(adminOrigin は出さない) */
export type EditorTrustCounts = { match: number; stale: number; missing: number; pending: number; removing: number; computedAt: string };
/** editorTrust が null の理由 */
export type EditorTrustUnavailable = "admin_url_unusable" | "deployer_old" | "failed";
export type EditorTrustView = { editorTrust: EditorTrustCounts | null; editorTrustUnavailable: EditorTrustUnavailable | null; forcePending: boolean };

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/**
 * deployer の instanceStatus の editorTrust を、公開の応答の形にする。adminOrigin = control が渡した値(渡していなければ null)。
 * - adminOrigin が null(AB_ADMIN_URL が使えない)→ admin_url_unusable(control は渡していない)
 * - 欄が無い → deployer_old(古い deployer)
 * - forcePending が boolean でない・state "failed"・返った adminOrigin が渡した値と違う・件数の形が違う → failed(件数を使わない。
 *   forcePending を読めないと、件数がそろっていても強制の配置の残りの有無が分からず、作り直しの完了を判定できない)
 * - deployer が表を作っている途中(1 回に計算する SHA-256 に上限がある)も state "failed" で届く
 * forcePending = 強制の配置(全サイトの作り直し)の待ちが残っている。欄の無い・boolean でない応答は false(そのときは editorTrust が null)
 */
export function editorTrustView(status: StaticInstanceStatus, adminOrigin: string | null): EditorTrustView {
  const forcePending = status.forcePending === true;
  const none = (reason: EditorTrustUnavailable): EditorTrustView => ({ editorTrust: null, editorTrustUnavailable: reason, forcePending });
  if (adminOrigin === null) return none("admin_url_unusable");
  const t = status.editorTrust;
  if (t === undefined) return none("deployer_old");
  if (typeof (status as { forcePending?: unknown }).forcePending !== "boolean") return none("failed");
  if (t.state !== "ok" || t.adminOrigin !== adminOrigin) return none("failed");
  const { match, stale, missing, pending, removing, computedAt } = t;
  if (![match, stale, missing, pending, removing].every(isCount) || typeof computedAt !== "string") return none("failed");
  // 欄を 1 つずつ写す(adminOrigin を応答に出さない)
  return { editorTrust: { match, stale, missing, pending, removing, computedAt }, editorTrustUnavailable: null, forcePending };
}
