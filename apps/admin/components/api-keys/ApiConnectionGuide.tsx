import { AppLink } from "../ui/AppLink";
import { CopyButton } from "../ui/CopyButton";

const AGENT_GUIDE_URL = "https://github.com/AnalyticsDesign/ab-test-and-target-harness/blob/main/docs/agent-guide.md";

export function ApiConnectionGuide({ controlUrl }: { controlUrl: string }) {
  return (
    <div>
      <h3>接続のしかた</h3>
      <div className="row">
        <span>API の接続先</span>
        <code style={{ overflowWrap: "anywhere" }}>{controlUrl}</code>
        <CopyButton text={controlUrl} label="接続先の URL をコピー" className="btn btn-sm" />
      </div>
      <div className="row" style={{ marginTop: 8 }}>
        <AppLink href={AGENT_GUIDE_URL} prefetch={false} target="_blank" rel="noreferrer">エージェント向けガイド</AppLink>
        <AppLink href={`${controlUrl}/llms.txt`} prefetch={false} target="_blank" rel="noreferrer">/llms.txt</AppLink>
        <AppLink href={`${controlUrl}/openapi.json`} prefetch={false} target="_blank" rel="noreferrer">/openapi.json</AppLink>
      </div>
      <p>
        接続先は環境変数 <code>AB_CONTROL_URL</code> に、キーは <code>AB_API_KEY</code> に設定してください。キーの値はチャットに貼らないでください。
      </p>
      <p>
        <strong>エージェントへの指示</strong><br />
        <code style={{ overflowWrap: "anywhere" }}>環境変数 AB_CONTROL_URL の接続先で /llms.txt を読み、管理 API の認証には AB_API_KEY を使ってください。</code>
      </p>
    </div>
  );
}
