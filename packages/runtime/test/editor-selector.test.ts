import { afterEach, describe, expect, it, vi } from "vitest";
import { countMatches, isUnstableToken, selectorFor } from "../src/editor/selector";

const html = (s: string): void => {
  document.body.innerHTML = s;
};
const $ = (q: string): Element => document.querySelector(q) as Element;
const nth = (q: string, i: number): Element => document.querySelectorAll(q)[i] as Element;
const one =(el: Element) => selectorFor(el, document, { mode: "one" });

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("selectorFor", () => {
  it("picker_selector_prefers_stable_id_then_data_attr_then_class_then_path", () => {
    // 1 id
    html(`<div id="hero" class="a"></div><p class="a"></p>`);
    expect(one($("#hero")).selector).toBe("#hero");
    // 2 data-testid(id が不安定なとき)
    html(`<div id=":r1:" data-testid="buy"></div><div data-testid="x"></div>`);
    expect(one($("[data-testid=buy]")).selector).toBe('[data-testid="buy"]');
    // 2 その他の data-*
    html(`<div data-foo="bar"></div><div data-foo="baz"></div>`);
    expect(one($("[data-foo=bar]")).selector).toBe('[data-foo="bar"]');
    // 3 タグ + class
    html(`<div class="card"></div><p class="card"></p>`);
    expect(one($("div.card")).selector).toBe("div.card");
    // 3 class 2 個の組み合わせで絞る
    html(`<p class="a b"></p><p class="a"></p><p class="b"></p>`);
    expect(one($("p.a.b")).selector).toBe("p.a.b");
    // 4 祖先の id からの道 + nth-of-type
    html(`<section id="list"><ul><li>1</li><li>2</li></ul></section>`);
    const r = one(nth("li", 1));
    expect(r.selector).toBe("#list > ul > li:nth-of-type(2)");
    expect(r.count).toBe(1);
    // 祖先に id が無ければ body から
    html(`<div><span>a</span></div>`);
    expect(one($("span")).selector).toBe("body > div > span");
  });

  it("picker_skips_unstable_tokens", () => {
    html(`<div id=":r1:" class="css-1x2y3z is-active card" data-x="item-8812"></div><div class="card"></div>`);
    const r = one($("div"));
    expect(r.selector).not.toMatch(/:r1|css-|is-active|8812/);
    expect(r.skipped.join("\n")).toContain(":r1:");
    expect(r.skipped.join("\n")).toContain("css-1x2y3z");
    expect(r.skipped.join("\n")).toContain("is-active");
    expect(r.count).toBe(1);
  });

  it("picker_selector_is_unique_or_reports_count", () => {
    // CSS.escape が要る名前
    html(`<div id="a.b#c"></div>`);
    const e = one($("div"));
    expect(e.selector).toBe("#a\\.b\\#c");
    expect(e.count).toBe(1);
    // 同じ道でも nth-of-type が付いて 1 件
    html(`<div><i></i><i></i></div>`);
    expect(one(nth("i", 0)).count).toBe(1);
    // id を持つ要素の id が重複 → 道で 1 件に絞る(#id を道の起点にしない)
    html(`<div id="d"></div><div id="d"></div>`);
    const dup = one(nth("div", 1));
    expect(dup.selector).toBe("body > div:nth-of-type(2)");
    expect(dup.count).toBe(1);
  });

  it("caps the selector at 500 chars (boundary 500 / 501) in every route", () => {
    // body > div x80 > <leaf> : 4 + 80*6 + 3 + leaf = 487 + leaf
    const build = (leaf: string): string => {
      let h = `<${leaf}></${leaf}>`;
      for (let i = 0; i < 80; i++) h = `<div>${h}</div>`;
      return h;
    };
    html(build("q".repeat(13)));
    const at500 = one($("q".repeat(13)));
    expect(at500.selector.length).toBe(500);
    expect(at500.count).toBe(1);
    expect(at500.reason).not.toMatch(/500/);
    html(build("q".repeat(14)));
    for (const mode of ["one", "many"] as const) {
      const r = selectorFor($("q".repeat(14)), document, { mode });
      expect(r.selector.length).toBeLessThanOrEqual(500);
      expect(r.count).toBeGreaterThanOrEqual(1);
      expect(r.reason).toMatch(/500/);
    }
  });

  it('mode "many" drops nth-of-type', () => {
    html(`<div class="pcard"><span class="price">1</span></div><div class="pcard"><span class="price">2</span></div>`);
    const r = selectorFor($(".price"), document, { mode: "many" });
    expect(r.selector).not.toContain("nth-of-type");
    expect(r.count).toBe(2);
    html(`<ul id="u"><li>1</li><li>2</li></ul>`);
    const m = selectorFor($("li"), document, { mode: "many" });
    expect(m.selector).toBe("#u > li");
    expect(m.count).toBe(2);
    // id を持つ要素を many で選んでも、自身の #id 1 件にならず道の形になる
    html(`<ul id="u"><li id="a1">1</li><li id="b1">2</li></ul>`);
    const withId = selectorFor($("#a1"), document, { mode: "many" });
    expect(withId.selector).toBe("#u > li");
    expect(withId.count).toBe(2);
  });

  it("reads id via attribute (form > input[name=id] does not hijack form.id)", () => {
    html(`<form id="f1x"><input name="id"></form><form><input name="id"></form>`);
    const r = one($("form"));
    expect(r.selector).toBe("#f1x");
    expect(r.count).toBe(1);
  });

  it("never selects or counts wtt-editor content", () => {
    html(`<p class="x"></p><wtt-editor><p class="x"></p></wtt-editor>`);
    expect(countMatches("p.x", document)).toBe(1);
    expect(countMatches("wtt-editor", document)).toBe(0);
  });

  it("class は HTML と同じ ASCII 空白で分け、1 件に当たっても選んだ要素でなければ採らない(NBSP)", () => {
    // class="hero&nbsp;title" は「hero」「title」の 2 つではなく 1 つの class。div.hero は隣の要素にしか当たらない
    // (happy-dom はセレクタの中の NBSP を区切りとして読むので、ここでは当たる数を 1 と決めず「隣の要素に当たらない」ことを見る。
    //  実ブラウザでは div.hero<NBSP>title がこの要素 1 件に当たる)
    html(`<div class="hero\u00a0title"></div><div class="hero"></div>`);
    const el = nth("div", 0);
    const other = nth("div", 1);
    const r = one(el);
    expect(r.selector).not.toBe("div.hero");
    const hits = Array.from(document.querySelectorAll(r.selector));
    expect(hits).not.toContain(other);
    expect(hits.every((h) => h === el)).toBe(true);
  });

  it("候補が 1 件に当たっても、それがクリックした要素でなければ次の手へ進む", () => {
    html(`<div class="card"></div><p class="card"></p>`);
    const el = $("div");
    const p = $("p");
    const real = document.querySelectorAll.bind(document);
    // div.card が(書き方の読み違いで)別の要素 1 件に当たる場合を作る
    vi.spyOn(document, "querySelectorAll").mockImplementation(((q: string) => (q === "div.card" ? [p] : real(q))) as typeof document.querySelectorAll);
    const r = one(el);
    expect(r.selector).not.toBe("div.card");
    expect(r.selector).toBe("body > div.card");
  });

  it("class の区切りはタブ・改行も ASCII 空白として扱う", () => {
    html(`<p class="a\tb"></p><p class="a"></p><p class="b"></p>`);
    const r = one($("p"));
    expect(r.selector).toBe("p.a.b");
  });

  it("React useId(_r_0_)の id より安定した data-testid を選ぶ", () => {
    html(`<button id="_r_0_" data-testid="buy"></button><button data-testid="other"></button>`);
    const r = one($("button"));
    expect(r.selector).toBe('[data-testid="buy"]');
    expect(r.skipped.join("\n")).toContain("_r_0_");
  });

  it("styled-components の sc- と並ぶ動的な class は使わず、ほかの名前で選ぶ", () => {
    html(`<div class="sc-fVOeaW fVOeaW card"></div><div class="card2"></div>`);
    const r = one($("div"));
    expect(r.selector).toBe("div.card");
    expect(r.skipped.join("\n")).toContain("fVOeaW は自動の名前");
  });
});

describe("countMatches", () => {
  it("returns count, 0 for valid no match, null for invalid", () => {
    html(`<p></p><p></p>`);
    expect(countMatches("p", document)).toBe(2);
    expect(countMatches("h1", document)).toBe(0);
    expect(countMatches("p[", document)).toBeNull();
    expect(countMatches("", document)).toBeNull();
  });
});

describe("isUnstableToken", () => {
  // 表の見方: [流儀: 例 → 外す / 残す, 種類(id / class / data), 値, 同じ要素に sc- の class があるか]
  // 「外す」= 自動で振られた・描き直しで変わりうる名前としてセレクタに使わない。「残す」= 人が付けた名前として使ってよい。
  // 直すときは、流儀の名前の付いた行を足すか動かし、selector.ts の isUnstableToken の正規表現を合わせる
  type Row = [label: string, kind: Parameters<typeof isUnstableToken>[0], value: string, withSc?: boolean];
  const unstable: Row[] = [
    ["React useId(区切りが : の形): :r1: → 外す", "id", ":r1:"],
    ["React useId(区切りが « » の形): «r3» → 外す", "id", "«r3»"],
    ["React useId(区切りが _ の形): _r_0_ → 外す", "id", "_r_0_"],
    ["React useId(区切りが _ の形・サーバー): _R_1_ → 外す", "id", "_R_1_"],
    ["React useId(区切りが _ の形・長い連番): _r_1a_ → 外す", "id", "_r_1a_"],
    ["Ember: ember123 → 外す", "id", "ember123"],
    ["YUI: yui_3_17 → 外す", "id", "yui_3_17"],
    ["__ で始まる id(__next 以外): __abc → 外す", "id", "__abc"],
    ["数字だけ: 12345 → 外す", "id", "12345"],
    ["4 桁以上の数字: item-8812 → 外す", "id", "item-8812"],
    ["数字だけ(1 桁): 3 → 外す", "id", "3"],
    ["数字だけ(2 桁): 12 → 外す", "id", "12"],
    ["数字だけ(class): 12 → 外す", "class", "12"],
    ["数字だけ(data): 3 → 外す", "data", "3"],
    ["JSF: j_idt12 → 外す", "id", "j_idt12"],
    ["連番の id: comp-12 → 外す", "id", "comp-12"],
    ["WordPress: menu-item-42 → 外す(保守的。保存された ID だが数字の連番と見分けない)", "id", "menu-item-42"],
    ["Drupal: edit-submit--2 → 外す", "id", "edit-submit--2"],
    ["このツールの印(id): wtt-x → 外す", "id", "wtt-x"],
    ["Emotion: css-1x2y3z → 外す", "class", "css-1x2y3z"],
    ["styled-components: sc-bdVaJa → 外す", "class", "sc-bdVaJa"],
    ["styled-components: sc-fVOeaW → 外す", "class", "sc-fVOeaW"],
    ["styled-components: sc-fVOeaW と並ぶ fVOeaW → 外す", "class", "fVOeaW", true],
    ["styled-components: sc- と並ぶ kgNQhb → 外す", "class", "kgNQhb", true],
    ["CSS Modules: Button_root__a1B2c → 外す", "class", "Button_root__a1B2c"],
    ["CSS Modules: Button_root__abcde → 外す(ハッシュが小文字だけでも、<ファイル>_<名前>__<5 字> の形)", "class", "Button_root__abcde"],
    ["CSS Modules: Card_title-main__x_9-Q → 外す", "class", "Card_title-main__x_9-Q"],
    ["styled-jsx: jsx-123456 → 外す", "class", "jsx-123456"],
    ["Svelte: svelte-xyz123 → 外す", "class", "svelte-xyz123"],
    ["ハッシュ風の短い名前: _3kN2x → 外す", "class", "_3kN2x"],
    ["Tailwind: w-[1200px] → 外す(4 桁以上の数字の規則による)", "class", "w-[1200px]"],
    ["状態: is-active → 外す", "class", "is-active"],
    ["状態: has-error → 外す", "class", "has-error"],
    ["状態: open → 外す", "class", "open"],
    ["AOS: aos-animate → 外す", "class", "aos-animate"],
    ["このツールの印(class): wtt-x → 外す", "class", "wtt-x"],
    ["このツールの印(class): __ab → 外す", "class", "__ab"],
    ["4 桁以上の数字(data): item-8812 → 外す", "data", "item-8812"],
    ["このツールの印(data): wtt-x → 外す", "data", "wtt-x"],
    ["長すぎる data の値(41 字) → 外す", "data", "x".repeat(41)],
    ["React useId を data に入れた: _r_0_ → 外す", "data", "_r_0_"],
  ];
  it.each(unstable)("%s", (_l, k, v, sc) => expect(isUnstableToken(k, v, sc)).toBe(true));
  const stable: Row[] = [
    ["人が付けた id: hero → 残す", "id", "hero"],
    ["Next.js: __next → 残す", "id", "__next"],
    ["人が付けた id: main-nav → 残す", "id", "main-nav"],
    ["人が付けた id: section2 → 残す", "id", "section2"],
    ["人が付けた id(短い): nav-2 → 残す", "id", "nav-2"],
    ["BEM: card__title → 残す", "class", "card__title"],
    ["BEM: hero__inner → 残す", "class", "hero__inner"],
    ["BEM: menu__items → 残す", "class", "menu__items"],
    ["BEM: nav__links → 残す", "class", "nav__links"],
    ["BEM の修飾子: card__title_big → 残す", "class", "card__title_big"],
    ["BEM の修飾子: card--wide → 残す", "class", "card--wide"],
    ["人が付けた class: card → 残す", "class", "card"],
    ["人が付けた class: price-box → 残す", "class", "price-box"],
    ["Bootstrap: btn-primary → 残す", "class", "btn-primary"],
    ["Tailwind: grid-cols-12 → 残す", "class", "grid-cols-12"],
    ["Tailwind: md:grid-cols-3 → 残す", "class", "md:grid-cols-3"],
    ["WordPress(class): menu-item-42 → 残す(class は連番の規則の外。grid-cols-12 と同じ扱い)", "class", "menu-item-42"],
    ["sc- の class が無い要素の英字だけの名前: Header → 残す", "class", "Header"],
    ["sc- の class が無い要素の大小混じりの英字: fVOeaW → 残す(sc- と並ぶときだけ外す)", "class", "fVOeaW"],
    ["styled-components と並ぶ小文字だけの名前: header → 残す", "class", "header", true],
    ["人が付けた data の値: buy → 残す", "data", "buy"],
    ["前後に _ の付いた手書きの名前: _footer_nav_ → 残す(React useId の形は _r_<連番>_ / _R_<連番>_ だけ)", "id", "_footer_nav_"],
  ];
  it.each(stable)("%s", (_l, k, v, sc) => expect(isUnstableToken(k, v, sc)).toBe(false));
});
