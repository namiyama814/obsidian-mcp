import { DurableObject } from "cloudflare:workers";

export type SyncReceipt = {
  attemptId: string;
  status: "attempted" | "accepted" | "rejected";
  runId?: number;
  runUrl?: string;
};
export interface SyncCoordinator {
  claim(attemptId: string): Promise<{ claimed: boolean; receipt: SyncReceipt }>;
  complete(
    attemptId: string,
    status: "accepted" | "rejected",
    runId?: number,
    runUrl?: string,
  ): Promise<void>;
}
/** One object per source commit. No credentials, private paths or document contents are stored. */
export class PublicationSyncCoordinator
  extends DurableObject
  implements SyncCoordinator
{
  async claim(attemptId: string) {
    if (!/^[a-f0-9-]{36}$/.test(attemptId))
      throw new Error("Invalid attempt ID");
    return this.ctx.storage.transaction(async (txn) => {
      const previous = await txn.get<SyncReceipt>("receipt");
      if (previous && previous.status !== "rejected")
        return { claimed: false, receipt: previous };
      const receipt: SyncReceipt = { attemptId, status: "attempted" };
      // Persist uncertainty BEFORE any external dispatch. Crashes never cause a blind resend.
      await txn.put("receipt", receipt);
      return { claimed: true, receipt };
    });
  }
  async complete(
    attemptId: string,
    status: "accepted" | "rejected",
    runId?: number,
    runUrl?: string,
  ) {
    await this.ctx.storage.transaction(async (txn) => {
      const receipt = await txn.get<SyncReceipt>("receipt");
      if (!receipt || receipt.attemptId !== attemptId)
        throw new Error("Dispatch lease changed");
      await txn.put("receipt", {
        attemptId,
        status,
        ...(runId ? { runId } : {}),
        ...(runUrl ? { runUrl } : {}),
      } satisfies SyncReceipt);
    });
  }
}
