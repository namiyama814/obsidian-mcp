import type { PublicationExecutor } from "./executor.ts";
import type { PublicationApi } from "../mcp-server.ts";
import { fail, type ToolResult } from "../../../shared/src/response.ts";

/** Do not retry RPC automatically: a disconnected mutation may have committed. */
export function publicationExecutor(
  namespace: DurableObjectNamespace<PublicationExecutor>,
): PublicationApi {
  const invoke = async (
    method: keyof PublicationApi,
    execute: (stub: DurableObjectStub<PublicationExecutor>) => Promise<ToolResult>,
  ) => {
    try {
      const stub = namespace.get(namespace.newUniqueId());
      return await execute(stub);
    } catch {
      return fail("PUBLICATION_EXECUTION_FAILED",
        "公開処理の実行基盤との通信に失敗しました。更新操作の場合は同じplanTokenで結果を確認してください。",
        { retryable: false, mutationOutcome:
          ["prepare", "status"].includes(method) ? "not_attempted" : "unknown" });
    }
  };
  return {
    prepare: (input) => invoke("prepare", (stub) => stub.prepare(input)),
    publish: (input) => invoke("publish", (stub) => stub.publish(input)),
    status: (input) => invoke("status", (stub) => stub.status(input)),
    unpublish: (input) => invoke("unpublish", (stub) => stub.unpublish(input)),
    trigger: (input) => invoke("trigger", (stub) => stub.trigger(input)),
    setVisibility: (input) => invoke("setVisibility", (stub) => stub.setVisibility(input)),
  };
}
