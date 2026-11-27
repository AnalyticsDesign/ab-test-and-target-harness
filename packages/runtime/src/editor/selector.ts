// ビジュアルエディタ: クリックした要素から壊れにくい CSS セレクタを作り、当たる数を数える(DOM だけに依存する純関数)
// `:nth-child` 系・`+`・`~` は使わない(帯や他のツールが差し込む要素に数え方を左右されないように)。順番の指定は nth-of-type だけ

type Kind = "id" | "class" | "data";

const MAX_LEN = 500;
/** エディタ自身の置き場。この中は数えず、選ばない */
const HOST = "wtt-editor";

/** 状態を表す class の語 */
const STATE = /^(active|open|hover|focus|selected|current|show|visible|disabled|loading|aos-animate)$/;

/**
 * 壊れやすい名前か(フレームワークの連番・ハッシュ入り・状態・このツールの印)。
 * `withSc`: 同じ要素に styled-components の `sc-` の class があるか(あれば、並ぶ動的な class も外す)。
 * 流儀ごとの例は editor-selector.test.ts の表(外す / 残す)にある
 */
export function isUnstableToken(kind: Kind, value: string, withSc = false): boolean {
  if (!value || /^(wtt-|__ab)/.test(value)) return true; // このツールの印
  if (/^\d+$/.test(value) || /\d{4,}/.test(value)) return true; // 数字だけ・4 桁以上の数字の並び(連番・ID)
  if (/^_[rR]_[0-9A-Za-z]+_$/.test(value)) return true; // React useId の区切りが _ の形(_r_0_・_R_1_)
  if (kind === "data") return value.length > 40;
  if (kind === "id") {
    // :r1: / «r3» / ember123 / yui_3_… / __next 以外の __ 始まり / 英字始まりで -_ の後の数字で終わる 6 字以上(j_idt12・comp-12・menu-item-42・edit-submit--2)
    return (value.length >= 6 && /^[A-Za-z].*[-_][A-Za-z]*\d+$/.test(value)) || /[:«»]/.test(value) || /^ember\d+/.test(value) || /^(yui|ext|gwt)[-_]/.test(value) || (/^__/.test(value) && value !== "__next");
  }
  if (STATE.test(value) || /^(is|has)-/.test(value)) return true;
  // CSS-in-JS の印。`__` + 5 字は、数字か大文字を含むときだけ(spec の正規表現を BEM のために狭めた: card__title は安定)
  if (/^(css|sc|jsx|svelte|emotion)-/.test(value) || /__(?=[A-Za-z0-9]{0,4}[A-Z0-9])[A-Za-z0-9]{5}$/.test(value)) return true;
  // CSS Modules の <ファイル>_<名前>__<5 字のハッシュ>(Button_root__abcde)。ハッシュが小文字だけでも外す。BEM の block__elem は `__` の前に `_` が無いので残る
  if (/^[A-Za-z][\w-]*_[A-Za-z0-9-]+__[\w-]{5}$/.test(value)) return true;
  // styled-components の動的な class(sc-fVOeaW と並ぶ fVOeaW)。sc- がある要素の、英字だけ 5〜8 字の大小混じりの名前
  if (withSc && /^[A-Za-z]{5,8}$/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value)) return true;
  // 英数が混ざる 5〜8 字で母音が少ない並び(_3kN2x など)
  const core = value.replace(/^_/, "");
  if (/^[A-Za-z0-9]{5,8}$/.test(core) && /\d/.test(core) && /[A-Za-z]/.test(core)) {
    const vowels = (core.match(/[aeiou]/gi) || []).length;
    return vowels === 0 || (vowels <= 1 && /[A-Z]/.test(core));
  }
  return false;
}

/** CSS.escape(無い環境では最小限の代わり) */
function esc(s: string): string {
  const c = (globalThis as { CSS?: { escape?: (v: string) => string } }).CSS;
  if (c && c.escape) return c.escape(s);
  return s.replace(/[^\w-]/g, (ch) => "\\" + ch).replace(/^(-?)(\d)/, "$1\\3$2 ");
}

/** 当たる要素(文書の順)。書き方の誤りは null。エディタの置き場の中は入れない(数える・枠を描く・1 件か確かめるのは、すべてこの 1 回の検索の結果を使う) */
export function matchesOf(selector: string, doc: Document): Element[] | null {
  try {
    const out: Element[] = [];
    doc.querySelectorAll(selector).forEach((e) => void (e.closest(HOST) || out.push(e)));
    return out;
  } catch {
    return null;
  }
}

/** 当たる数。書き方の誤りは null、正しく 0 件なら 0。エディタの置き場の中は数えない */
export function countMatches(selector: string, doc: Document): number | null {
  const m = matchesOf(selector, doc);
  return m && m.length;
}

/** 引数の組み合わせ(要素数 k) */
function combos<T>(items: T[], k: number): T[][] {
  if (k === 0) return [[]];
  const out: T[][] = [];
  items.forEach((it, i) => combos(items.slice(i + 1), k - 1).forEach((rest) => out.push([it, ...rest])));
  return out;
}

export function selectorFor(el: Element, doc: Document, opts: { mode: "one" | "many" }): { selector: string; count: number; reason: string; skipped: string[] } {
  const skipped = new Set<string>();
  /** 安定した名前だけ通し、除いたものを記録する */
  const stable = (kind: Kind, v: string, label: string, withSc?: boolean): boolean => {
    if (!isUnstableToken(kind, v, withSc)) return true;
    skipped.add(`${label} ${v} は自動の名前なので除いた`);
    return false;
  };
  // id・class は属性から読む(form.id は <input name="id"> に化けるため)
  const stableId = (e: Element): string => {
    const v = e.getAttribute("id") || "";
    return v && stable("id", v, "id") ? v : "";
  };
  // class の区切りは HTML と同じ ASCII 空白だけ(NBSP などは class の名前の一部)
  const stableClasses = (e: Element): string[] => {
    const all = (e.getAttribute("class") || "").split(/[\t\n\f\r ]+/);
    const sc = all.some((c) => /^sc-/.test(c));
    return all.filter((c) => c && stable("class", c, "class", sc));
  };
  const tag = el.tagName.toLowerCase();
  const attr = (n: string, v: string): string => `[${n}="${v.replace(/["\\]/g, "\\$&")}"]`;

  const done = (selector: string, reason: string) => {
    const count = countMatches(selector, doc) ?? 0;
    return { selector, count, reason, skipped: Array.from(skipped) };
  };
  /** 候補を試す。500 字以内で、当たるのが 1 件で、その 1 件がクリックした要素自身のものだけ採る */
  const tryCand = (selector: string): boolean => {
    if (selector.length > MAX_LEN) return false;
    const m = matchesOf(selector, doc);
    return !!m && m.length === 1 && m[0] === el;
  };

  if (opts.mode === "one") {
    // 1. id
    const id = stableId(el);
    if (id && tryCand("#" + esc(id))) return done("#" + esc(id), "id で 1 件に絞れた");
    // 2. data 属性(testid → test/qa/cy → ほか)。タグ名を前に付けた形も試す
    const rank = (n: string): number => ["data-testid", "data-test", "data-qa", "data-cy"].indexOf(n);
    const datas = Array.from(el.attributes)
      .filter((a) => a.name.startsWith("data-") && !a.name.startsWith("data-wtt-") && stable("data", a.value, a.name))
      .sort((a, b) => (rank(a.name) + 1 || 9) - (rank(b.name) + 1 || 9));
    for (const a of datas) {
      for (const s of [attr(a.name, a.value), tag + attr(a.name, a.value)]) if (tryCand(s)) return done(s, `${a.name} で 1 件に絞れた`);
    }
    // 3. タグ + class(1 → 2 → 3 個)
    const cls = stableClasses(el).slice(0, 6);
    for (let k = 1; k <= Math.min(3, cls.length); k++) {
      for (const c of combos(cls, k)) {
        const s = tag + c.map((x) => "." + esc(x)).join("");
        if (tryCand(s)) return done(s, "タグ名と class で 1 件に絞れた");
      }
    }
  }

  // 4. 安定した id の祖先(無ければ body)からの道。el 自身の id は起点にしない。many は nth-of-type を付けない
  const stepOf = (cur: Element): string => {
    let step = cur.tagName.toLowerCase() + stableClasses(cur).slice(0, 2).map((c) => "." + esc(c)).join("");
    const parent = cur.parentElement;
    if (opts.mode === "one" && parent) {
      const sibs = Array.from(parent.children).filter((s) => s.tagName === cur.tagName);
      if (sibs.filter((s) => s.matches(step)).length > 1) step += `:nth-of-type(${sibs.indexOf(cur) + 1})`;
    }
    return step;
  };
  const steps: string[] = [stepOf(el)];
  for (let cur = el.parentElement; cur; cur = cur.parentElement) {
    const id = stableId(cur);
    if (id) {
      steps.unshift("#" + esc(id));
      break;
    }
    if (cur === doc.body || !cur.parentElement) {
      steps.unshift(cur.tagName.toLowerCase());
      break;
    }
    steps.unshift(stepOf(cur));
  }
  // 500 字を超えるときは根元の側の段から落とす(絞れる数は変わり得るので reason に件数を出す)
  let trimmed = false;
  while (steps.length > 1 && steps.join(" > ").length > MAX_LEN) {
    steps.shift();
    trimmed = true;
  }
  let path = steps.join(" > ");
  if (path.length > MAX_LEN) {
    path = tag;
    trimmed = true;
  }
  const r = done(path, opts.mode === "many" ? "同じ種類をまとめて選ぶ形(順番の指定なし)" : "祖先からの道で絞った");
  if (trimmed) r.reason = `道が ${MAX_LEN} 字を超えるため根元側を省きました(${r.count} 件に当たります)`;
  return r;
}
