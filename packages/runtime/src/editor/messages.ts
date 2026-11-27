// ビジュアルエディタの手紙(版 1。ビジュアルエディタの spec 4.3)。段 1 の分だけを持つ。
// 封筒は `{ wtt: "editor", v: 1, … }`。知らない v・type・mode の手紙は読まずに捨てる(parseAdminMessage が null を返す)

type Envelope = { wtt: "editor"; v: 1; nonce: string };
export type EditorMode = "pick" | "edit" | "view";

// ページ → 管理画面(hello だけ targetOrigin "*"。ready は確かめた管理画面の origin。ほかは port)
export type HelloMessage = Envelope & { type: "hello" };
export type ReadyMessage = Envelope & { type: "ready"; doc: string; url: string; siteId: string; proto: 1; modes: EditorMode[] };
export type PickedMessage = Envelope & { type: "picked"; url: string; selector: string; count: number; mode: "one" | "many"; forChange?: string };
export type PingMessage = Envelope & { type: "ping" };
export type ClosingMessage = Envelope & { type: "closing"; reason: "user" | "unload" | "reload" };
export type PageToAdmin = HelloMessage | ReadyMessage | PickedMessage | PingMessage | ClosingMessage;

// 管理画面 → ページ(hello-ack は window、init・pong は port)
export type HelloAckMessage = Envelope & { type: "hello-ack" };
/** 段 1 の init は `mode: "pick"` だけ(runCode は常に false。experimentId・variants・show は送られない) */
export type InitMessage = Envelope & { type: "init"; siteId: string; mode: "pick"; forChange?: string; runCode: false };
export type PongMessage = Envelope & { type: "pong" };
export type AdminToPage = HelloAckMessage | InitMessage | PongMessage;

export const ENVELOPE = { wtt: "editor", v: 1 } as const;

const isStr = (v: unknown): v is string => typeof v === "string";

/**
 * 管理画面からの手紙を読む。封筒(`wtt === "editor"`・`v === 1`)・合言葉の文字列・知っている type・本文の形が
 * 合わなければ null。返すのは知っている欄だけを写した新しい物(余計な欄・prototype を持ち込まない)
 */
export function parseAdminMessage(data: unknown): AdminToPage | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.wtt !== "editor" || d.v !== 1 || !isStr(d.nonce)) return null;
  const base = { wtt: "editor", v: 1, nonce: d.nonce } as const;
  switch (d.type) {
    case "hello-ack":
    case "pong":
      return { ...base, type: d.type };
    case "init": {
      // 段 1 が知っているモードは pick だけ。pick ではコードを動かさない(runCode: false 以外は捨てる)
      if (!isStr(d.siteId) || d.mode !== "pick" || d.runCode !== false) return null;
      if (d.forChange !== undefined && !(isStr(d.forChange) && d.forChange)) return null;
      const m: InitMessage = { ...base, type: "init", siteId: d.siteId, mode: "pick", runCode: false };
      if (d.forChange !== undefined) m.forChange = d.forChange;
      return m;
    }
  }
  return null;
}
