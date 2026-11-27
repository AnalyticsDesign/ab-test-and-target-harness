"use client";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import {
  applyPicked,
  canReceivePick,
  checkEditorTarget,
  editorTabId,
  openPicker,
  randomToken,
  type EditorState,
  type EditorTargetReason,
  type PickedValue,
  type PickerHandle,
} from "@/lib/editor-link";
import type { Change, Site, Variant } from "@/lib/types";

/** 「要素を選ぶ」の対象カード(パターンの ID・変更の ID の組。change.id だけではパターンをまたいで一意でない) */
export type PickTarget = { variantId: string; changeId: string };
/** 最後に受け取った値(どのカードに入れたか・当たった数) */
type PickResult = PickTarget & { selector: string; count: number };
/** 下書きを今変えられない理由(保存中・終了した・権限)。変えられれば null */
export type PickBlocked = "saving" | "archived" | "readonly";
/** ページから届いた値を捨てた理由(画面には決まった短い文だけを出す。届いた値は出さない) */
type DropReason = PickBlocked | "gone" | "original" | "css" | "retargeted" | "repressed";
/** 最後に捨てた値の印(どのカードに出すか・理由) */
type PickDropped = PickTarget & { reason: DropReason };

export type EditorLink = {
  /** 今の対象カード(押した最後のカード)。無ければ null */
  target: PickTarget | null;
  /** つなぎの状態(まだ押していなければ null) */
  state: EditorState | null;
  /** 開いた URL にアンカーがあったか(外して開いた) */
  hadFragment: boolean;
  result: PickResult | null;
  /** 最後に捨てた値(次に押したとき・受け取れたときに消す) */
  dropped: PickDropped | null;
  /** 開くページが決まらないときに入れた URL(この画面の中だけで覚える) */
  enteredUrl: string | null;
  /** 窓を開く(または開いている窓の対象を変える)。開けない URL なら断った理由を返す。押した操作の中で同期で呼ぶこと */
  pick(target: PickTarget, pageUrl: string, entered?: boolean): EditorTargetReason | null;
};

/** 実験の編集画面に 1 つだけ置くつなぎ(ExperimentEditor が provider を置く)。無ければボタンを出さない */
export const EditorLinkContext = createContext<EditorLink | null>(null);

const sameTarget = (a: PickTarget | null, b: PickTarget): boolean => !!a && a.variantId === b.variantId && a.changeId === b.changeId;

/** canReceivePick が偽のときの理由(カードが無い・パターンがオリジナル・CSS) */
function unreceivable(variants: Variant[], t: PickTarget): DropReason {
  const v = variants.find((x) => x.id === t.variantId);
  const c = v?.changes.find((x) => x.id === t.changeId);
  if (!v || !c) return "gone";
  return v.original ? "original" : "css";
}

/**
 * つなぎを 1 つ持つ hook。受け取った値は、受けた時点の最新の下書きと編集できるか(権限・保存中・終了した)を読み、
 * 対象カードのセレクタだけを変える(開いたときの callback・配列の位置を閉じ込めない)。
 * 対象の印(forChange)は押すたびの乱数で、管理画面の側で(パターンの ID・変更の ID)に対応付ける。ページへ ID は送らない。
 * 捨てた値は、押したカードに理由を 1 行出す(dropped)
 */
export function useEditorLink(opts: {
  site: Site;
  experimentId: string;
  variants: Variant[];
  /** 今この下書きを変えられない理由(編集者以上・保存中でない・終了していないなら null) */
  blocked: PickBlocked | null;
  /** 下書きのパターンの並びを最新の値から変える(同じ参照を返したら何もしない) */
  updateVariants(fn: (vs: Variant[]) => Variant[]): void;
}): EditorLink {
  const [target, setTarget] = useState<PickTarget | null>(null);
  const [state, setState] = useState<EditorState | null>(null);
  const [hadFragment, setHadFragment] = useState(false);
  const [result, setResult] = useState<PickResult | null>(null);
  const [dropped, setDropped] = useState<PickDropped | null>(null);
  const [enteredUrl, setEnteredUrl] = useState<string | null>(null);
  // 受け取りのときに読む最新の値(描画ごとに書き換える)
  const latest = useRef(opts);
  latest.current = opts;
  /** 開いているつなぎ。token = 今の対象の印(forChange)。prev = 1 つ前に押したときの印と対象(押し直しの前にページが送った値の行き先) */
  const conn = useRef<{ handle: PickerHandle; pageUrl: string; token: string; target: PickTarget; prev: { token: string; target: PickTarget } | null } | null>(null);

  // 画面を離れたら、port・時計・離れる前の確かめを外す(窓は閉じない)
  useEffect(
    () => () => {
      conn.current?.handle.close();
      conn.current = null;
    },
    [],
  );

  const onPicked = useCallback((p: PickedValue) => {
    const c = conn.current;
    if (!c) return;
    // つなぎ(editor-link)は今の印の値だけを渡すので、印の食い違いはふつう起きない。起きたら前の対象として扱う
    if (p.forChange !== c.token) return void (c.prev && p.forChange === c.prev.token && setDropped({ ...c.prev.target, reason: "retargeted" }));
    const { variants, blocked, updateVariants } = latest.current;
    const t = c.target;
    // 対象が今の選択先で、そのカードで今「要素を選ぶ」が使える(CSS でない・パターンがオリジナルでない・まだある)ときだけ
    if (blocked) return setDropped({ ...t, reason: blocked });
    if (!canReceivePick(variants, t)) return setDropped({ ...t, reason: unreceivable(variants, t) });
    updateVariants((vs) => applyPicked(vs, t, p.selector));
    setResult({ ...t, selector: p.selector, count: p.count });
    setDropped(null);
  }, []);
  /** 前に押したときの印で届いた値(つなぎが形を確かめて捨てた): 前のカードに理由を出す。同じカードの押し直しなら、その旨の理由 */
  const onStalePick = useCallback((token: string) => {
    const c = conn.current;
    if (!c?.prev || token !== c.prev.token) return;
    setDropped({ ...c.prev.target, reason: sameTarget(c.target, c.prev.target) ? "repressed" : "retargeted" });
  }, []);

  const pick = useCallback(
    (next: PickTarget, pageUrl: string, entered = false): EditorTargetReason | null => {
      const { site, experimentId } = latest.current;
      const check = checkEditorTarget(pageUrl, site, location.origin);
      if (!check.ok) return check.reason;
      if (entered) setEnteredUrl(pageUrl);
      const token = randomToken();
      setTarget(next);
      setDropped(null);
      setHadFragment(new URL(pageUrl).hash !== "");
      const c = conn.current;
      if (c) {
        // つなぎは 1 つを使い続ける。開くページが変わったら、同じ名前の窓で開き直す(前の窓の見張りと離れる前の確かめは、
        // 開き直しをポップアップで止められても、その窓が閉じるまで続く)
        c.prev = { token: c.token, target: c.target };
        c.token = token;
        c.target = next;
        const changed = c.pageUrl !== pageUrl;
        c.pageUrl = pageUrl;
        c.handle.retarget(token, changed ? pageUrl : undefined);
        return null;
      }
      // onPicked は port の手紙で(後から)呼ばれるので、conn.current を入れる前に呼ばれることはない
      const handle = openPicker({ pageUrl, experimentId, tabId: editorTabId(), siteId: site.id, forChange: token, onPicked, onStalePick, onState: setState });
      conn.current = { handle, pageUrl, token, target: next, prev: null };
      return null;
    },
    [onPicked, onStalePick],
  );

  return { target, state, hadFragment, result, dropped, enteredUrl, pick };
}

const REASONS: Record<EditorTargetReason, string> = {
  not_site_domain: "このサイトのタグを置くドメインのページだけ開けます",
  same_host: "管理画面と同じホストのページは開けません",
  insecure: "https のページだけ開けます(管理画面とページの両方が localhost / 127.0.0.1 のときは http も可)",
  bad_url: "URL を読めません。https:// から始まる URL を入れてください",
};
const CHOOSE = "ページの窓で要素をクリックして選び、帯の「管理画面に送る」を押してください";
const STATES: Partial<Record<EditorState, string>> = {
  waiting: "ページの窓を開きました。つながるのを待っています",
  connected: CHOOSE,
  // 裏に回った窓は時計が間引かれ、生存の確認が遅れる(切れたとは限らないので、赤い案内にしない)
  // 窓を前に出す頼み(w.focus)は、ブラウザによっては何も起きないので、前に出るとは書かない
  quiet: "ページの窓が裏にある間は、つながりを確かめられません。ページの窓に切り替えると、つながりを確かめ直します。",
  checking: "ページの窓の返事を待っています。ページの窓に切り替えると、早く確かめられます。",
  // 返事が無く port を手放した。次に押すと、押した操作の中で開き直す(赤い案内にしない)
  unanswered: "ページの窓から返事がありません。もう一度押すと開き直します。",
  reloading: "ページの窓の読み直しを待っています",
  closed: "ページの窓が開いていません。もう一度「要素を選ぶ」を押すと開きます",
};
/** 捨てた値の理由(短く。押したカードに 1 行) */
const DROP_REASONS: Record<DropReason, string> = {
  saving: "保存中のため",
  archived: "終了したエクスペリエンスは編集できないため",
  readonly: "今は編集できないため",
  gone: "対象の変更が見つからないため",
  original: "オリジナルのパターンには変更を入れられないため",
  css: "CSS の変更はセレクタを使わないため",
  retargeted: "別のカードで『要素を選ぶ』を押したため",
  repressed: "押し直す前に選んだ値のため",
};

/** 押したカードに、捨てた値の 1 行を出す(PickButton の中と、CSS に替えたカード) */
export function PickDropNotice({ variantId, changeId }: PickTarget) {
  const link = useContext(EditorLinkContext);
  const d = link?.dropped;
  if (!d || !sameTarget(d, { variantId, changeId })) return null;
  return (
    <span role="alert" className="field-error" data-testid="pick-dropped">
      ページから届いたセレクタを受け取れませんでした({DROP_REASONS[d.reason]})。もう一度『要素を選ぶ』を押してください
    </span>
  );
}
const ERRORS: Partial<Record<EditorState, string>> = {
  unsupported: "配信ファイルが古いので、管理者が『配信ファイルを作り直す』を押してください",
  wrong_site: "このページは別のサイトの設置タグです",
};
/** 15 秒たってもつながらないとき(区別できないので、考えられる理由を並べる) */
const TIMEOUT_LINES = [
  "ページで設置タグが動いていないようです。タグを置いたページか、URL を確かめてください。転送されるページなら、転送の後の URL を開いてください",
  "このサイトは別の窓とのつながりを切る設定のようです",
  "管理画面を、導入で設定したアドレスで開いているか確かめてください(導入に管理画面のアドレスの設定が無いときも、ページとつながりません)。管理者が『配信ファイルを作り直す』を押すと直ります",
  "選べないときは、ブラウザの開発者ツールで要素を右クリックし、Copy → Copy selector で写したセレクタを入力してください",
];
const ANCHOR = "アドレスの # の後ろは外して開きます。# で画面を切り替えるページでは、意図した画面にならないことがあります";
const UNPUBLISHED = "このサイトはまだ公開していないので、ページで選べません。管理者が一度公開すると使えます";

/**
 * 変更のカードの「要素を選ぶ」。出すかは ChangeEditor が決める(編集者以上・CSS でない)。
 * 押すと対象のページを別の窓で開き、ページの帯で選んだセレクタをこのカードの欄に入れる(保存はしない)
 */
export function PickButton({ site, pageUrl, change, variantId, disabled }: { site: Site; pageUrl: string | null; change: Change; variantId: string; disabled?: boolean }) {
  const link = useContext(EditorLinkContext);
  const [asking, setAsking] = useState(false);
  const [url, setUrl] = useState("");
  const [error, setError] = useState<EditorTargetReason | null>(null);
  if (!link) return null;
  const me: PickTarget = { variantId, changeId: change.id };
  const mine = sameTarget(link.target, me);
  const unpublished = site.activeVersion === null;

  const start = (u: string, entered = false) => {
    const reason = link.pick(me, u, entered);
    setError(reason);
    if (!reason) return setAsking(false);
    // 断られたら(対象 URL から作った URL が開けないときも)URL の入力を開く。行き止まりにしない
    setUrl(u);
    setAsking(true);
  };
  const onPress = () => {
    // 入れた URL を対象 URL から作った URL より先に使う(作った URL が断られて入れ直した場合のため)
    const known = link.enteredUrl ?? pageUrl;
    if (known) return start(known);
    setUrl("");
    setError(null);
    setAsking(true);
  };
  const result = link.result && sameTarget(link.result, me) && change.selector === link.result.selector ? link.result : null;
  const state = mine ? link.state : null;

  return (
    <div className="field" data-testid="pick-button">
      <div className="row">
        <button type="button" className="btn btn-sm" disabled={disabled || unpublished} onClick={onPress}>
          要素を選ぶ
        </button>
        {link.enteredUrl && mine && !asking ? (
          <button type="button" className="btn btn-sm" disabled={disabled} onClick={() => (setUrl(link.enteredUrl ?? ""), setAsking(true))}>
            開くページを変える
          </button>
        ) : null}
      </div>
      {unpublished ? <span className="muted">{UNPUBLISHED}</span> : null}
      {asking ? (
        <div className="row">
          <input aria-label="開くページの URL" placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} style={{ flex: 1 }} />
          <button type="button" className="btn btn-sm" disabled={disabled || url.trim() === ""} onClick={() => start(url.trim(), true)}>
            開く
          </button>
        </div>
      ) : null}
      {asking && !error ? <span className="muted">対象 URL からは開くページが決まらないので、このサイトのページの URL を入れてください</span> : null}
      {error ? (
        <span role="alert" className="field-error">
          {REASONS[error]}
        </span>
      ) : null}
      {mine && link.hadFragment ? <span className="muted">{ANCHOR}</span> : null}
      {state && STATES[state] ? <span className="muted" role="status">{STATES[state]}</span> : null}
      {state && ERRORS[state] ? (
        <span role="alert" className="field-error">
          {ERRORS[state]}
        </span>
      ) : null}
      {state === "timeout" ? (
        <div role="alert" className="field-error">
          {TIMEOUT_LINES.map((t) => (
            <p key={t} style={{ margin: "2px 0" }}>
              {t}
            </p>
          ))}
        </div>
      ) : null}
      {state === "disconnected" ? (
        <span role="alert" className="field-error">
          ページの窓とのつながりが切れました。
          <button type="button" className="btn btn-sm" disabled={disabled} onClick={onPress}>
            開き直す
          </button>
        </span>
      ) : null}
      <PickDropNotice variantId={variantId} changeId={change.id} />
      {result ? <span className="muted">ページで {result.count} 件に当たりました(送った時点。後でページが変われば変わります)</span> : null}
    </div>
  );
}
