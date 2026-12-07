import { DurableObject } from "cloudflare:workers";
import type { Env } from "../index.ts";
import { PublicationService } from "./service.ts";
import { GitHubRequestContext } from "../github/transport.ts";
import type { ToolResult } from "../../../shared/src/response.ts";
import type { PublicationApi } from "../mcp-server.ts";

/** CPU-heavy verification runs in a DO's CPU budget, not the HTTP Worker's.
 * Each invocation uses a separate object and request context. Nothing is persisted.
 * Only the authenticated, scope-checked MCP handlers can invoke this binding.
 */
export class PublicationExecutor extends DurableObject<Env> {
  private service(context: GitHubRequestContext) {
    const env = this.env;
    return new PublicationService({
      source: {
        owner: env.GITHUB_OWNER, repo: env.GITHUB_REPO,
        branch: env.GITHUB_BRANCH, token: env.GITHUB_REPO_TOKEN, context,
      },
      planSecret: env.PUBLICATION_PLAN_SECRET,
      syncCoordinator: (commit) => env.PUBLICATION_SYNC.getByName(
        `${env.GITHUB_OWNER}/${env.GITHUB_REPO}:${env.GITHUB_BRANCH}:${commit}`,
      ),
      office: env.OFFICE_GITHUB_TOKEN ? {
        owner: "zuikakuedit", repo: "officeSystem", branch: "main",
        token: env.OFFICE_GITHUB_TOKEN, context,
      } : undefined,
    });
  }
  private async run(
    method: keyof PublicationApi,
    execute: (service: PublicationService) => Promise<ToolResult>,
  ) {
    const context = new GitHubRequestContext();
    const result = await execute(this.service(context));
    console.log("publication_execution_complete", {
      method, ...context.diagnostics(), ok: result.ok,
      code: result.ok ? undefined : result.error,
    });
    return result;
  }
  async prepare(input: Parameters<PublicationApi["prepare"]>[0]) {
    return this.run("prepare", (service) => service.prepare(input));
  }
  async publish(input: Parameters<PublicationApi["publish"]>[0]) {
    return this.run("publish", (service) => service.publish(input));
  }
  async status(input: Parameters<PublicationApi["status"]>[0]) {
    return this.run("status", (service) => service.status(input));
  }
  async unpublish(input: Parameters<PublicationApi["unpublish"]>[0]) {
    return this.run("unpublish", (service) => service.unpublish(input));
  }
  async trigger(input: Parameters<PublicationApi["trigger"]>[0]) {
    return this.run("trigger", (service) => service.trigger(input));
  }
  async setVisibility(input: Parameters<PublicationApi["setVisibility"]>[0]) {
    return this.run("setVisibility", (service) => service.setVisibility(input));
  }
}
