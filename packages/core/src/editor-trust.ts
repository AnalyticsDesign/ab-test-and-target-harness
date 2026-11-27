/**
 * ビジュアルエディタの信頼の値(editorTrust)。サイトのページが「本物の管理画面」を見分けるための値。
 * zod-free(ブラウザのエディタの bundle が import するので、zod を引き込まない)。
 * 値 = SHA-256("wtt-editor-trust:v1\n" + siteId + "\n" + adminOrigin) の先頭 16 バイトの小文字 hex(32 字)
 */
export const EDITOR_TRUST_RE = /^[0-9a-f]{32}$/;

const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

/** origin の文字列を URL にする。読めなければ null */
function parseOrigin(origin: string): URL | null {
  try {
    return new URL(origin);
  } catch {
    return null;
  }
}

const isLocalHost = (u: URL): boolean => LOCAL_HOSTS.includes(u.hostname);
/** 同じ hostname かを比べるための形。URL は末尾の `.` を残すので落とす(page.ts の pageOf の host と同じ扱い)。比べるときだけに使い、origin そのものは変えない */
const hostKey = (u: URL): string => u.hostname.replace(/\.+$/, "");

/** 管理画面の URL から origin を取る。URL として読めない・https でない(localhost / 127.0.0.1 の http は可)なら null */
export function editorAdminOrigin(adminUrl: string | undefined): string | null {
  if (!adminUrl) return null;
  const u = parseOrigin(adminUrl);
  if (!u) return null;
  if (u.protocol === "https:" || (u.protocol === "http:" && isLocalHost(u))) return u.origin;
  return null;
}

/** editorTrust の値を作る(crypto.subtle は Workers とブラウザの両方にある) */
export async function editorTrustOf(siteId: string, adminOrigin: string): Promise<string> {
  const bytes = new TextEncoder().encode(`wtt-editor-trust:v1\n${siteId}\n${adminOrigin}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * ページと管理画面の origin の組を許すか。同じ hostname(ポートが違っても・末尾の `.` の有無だけが違っても)は不可。
 * どちらも https が基本。両方が localhost / 127.0.0.1 のときだけ http も可
 */
export function isEditorOriginPairAllowed(pageOrigin: string, adminOrigin: string): boolean {
  const page = parseOrigin(pageOrigin);
  const admin = parseOrigin(adminOrigin);
  if (!page || !admin) return false;
  if (hostKey(page) === hostKey(admin)) return false;
  const bothLocal = isLocalHost(page) && isLocalHost(admin);
  const schemeOk = (u: URL): boolean => u.protocol === "https:" || (bothLocal && u.protocol === "http:");
  return schemeOk(page) && schemeOk(admin);
}
