import { editorTrustOf, staticPaths, type StaticBatchDeployRequest, type StaticDeployer, type StaticDeployRequest, type StaticInstanceStatus } from "@wtt/core";
import type { DeployInput } from "../../deployer/src/cf-api";
import { DeployQueueLogic, type QueueStorage, type RuntimeBundle } from "../../deployer/src/queue";

/**
 * 本物のデプロイ専用の Worker の中身(apps/deployer の DeployQueueLogic。DO に依存しない部分)を、control の DEPLOYER binding の形
 * (StaticDeployer)で包む。control → deployer → 配信ファイルの実際の本文までを 1 つのテストで通すため(ビジュアルエディタの editorTrust)。
 * storage は DO の storage の代わり(KV の API と alarm だけ)、Cloudflare の API は受けた manifest を控えるだけ。
 * RPC と同じく、依頼と応答は structuredClone で写して渡す(参照を共有しない)。
 * redeploySites は本物と同じく受け付けるだけで配らない(配るのは tick() = alarm)。
 * failDeploy(n) = 次の n 回の配置を失敗させる(CF API の失敗)。failCount() = 次の instanceStatus の集計だけを失敗させる。
 * statusCalls = instanceStatus が受けた引数(adminOrigin を渡したか)。requests / batches = 受けた個別・一括の依頼(写し)。
 * failBatches(n) = 次の n 回の redeploySites を RPC の失敗にする
 */
class MemStorage implements QueueStorage {
  data = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(k: string) { return structuredClone(this.data.get(k)) as T | undefined; }
  async put<T>(k: string, v: T) { this.data.set(k, structuredClone(v)); }
  async delete(k: string) { return this.data.delete(k); }
  async getAlarm() { return this.alarm; }
  async setAlarm(at: number) { this.alarm = at; }
  async deleteAlarm() { this.alarm = null; }
}

const RT: RuntimeBundle = { source: "/*RT*/", hash: "rt1", previewSource: "/*PV*/", previewHash: "pv1", editorSource: "/*ED*/", editorHash: "ed1" };

export function realDeployer() {
  const storage = new MemStorage();
  const deploys: DeployInput[] = [];
  const statusCalls: Array<{ adminOrigin?: string } | undefined> = [];
  const requests: StaticDeployRequest[] = [];
  const batches: StaticBatchDeployRequest[] = [];
  let failDeploys = 0;
  let failBatchCalls = 0;
  let failTrust = false;
  const logic = new DeployQueueLogic({
    storage,
    runtime: RT,
    rebakeBatch: 5,
    now: () => Date.now(),
    editorTrustOf: async (siteId, adminOrigin) => {
      if (failTrust) throw new Error("trust failed");
      return editorTrustOf(siteId, adminOrigin);
    },
    deploy: async (input) => {
      if (failDeploys > 0) {
        failDeploys--;
        throw new Error("HTTP 503");
      }
      deploys.push(input);
      return { uploadedFiles: 0, buckets: 0, apiCalls: 2 };
    },
  });
  const rpc = <T>(v: T): T => structuredClone(v);
  const d: StaticDeployer & {
    deploys: DeployInput[];
    statusCalls: typeof statusCalls;
    requests: StaticDeployRequest[];
    batches: StaticBatchDeployRequest[];
    failBatches(n: number): void;
    tick(): Promise<void>;
    failDeploy(n: number): void;
    failCount(on: boolean): void;
    servedText(siteId: string): Promise<string | null>;
  } = {
    deploys,
    statusCalls,
    requests,
    batches,
    failBatches(n) { failBatchCalls = n; },
    tick: () => logic.tick(),
    failDeploy(n) { failDeploys = n; },
    failCount(on) { failTrust = on; },
    async servedText(siteId) {
      const last = deploys.at(-1);
      const e = last?.manifest[staticPaths.site(siteId)];
      if (!e) return null;
      const b64 = await last!.contentOf(e.hash);
      return new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
    },
    redeploySite: async (req) => {
      requests.push(rpc(req));
      return rpc(await logic.redeploySite(rpc(req)));
    },
    removeSite: async (req) => rpc(await logic.removeSite(rpc(req))),
    siteStatus: async (siteId) => rpc(await logic.siteStatus(siteId)),
    redeploySites: async (req) => {
      batches.push(rpc(req));
      if (failBatchCalls > 0) {
        failBatchCalls--;
        throw new Error("binding down");
      }
      return rpc(await logic.redeploySites(rpc(req)));
    },
    instanceStatus: async (opts) => {
      statusCalls.push(opts === undefined ? undefined : rpc(opts));
      return rpc<StaticInstanceStatus>(await logic.instanceStatus(opts === undefined ? undefined : rpc(opts)));
    },
  };
  return d;
}
