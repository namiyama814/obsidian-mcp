/** Request-local transport. Never store tokens, URLs, bodies or per-request state globally. */
export class GitHubTransportError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly retryable = false,
    readonly retryAfter?: number,
    readonly outcomeUnknown = false,
  ) {
    super(message);
  }
}
export class GitHubRequestContext {
  readonly requestId = crypto.randomUUID();
  readonly started = Date.now();
  readonly deadline: number;
  attempts = 0;
  retries = 0;
  constructor(
    readonly limit = 45,
    durationMs = 90000,
  ) {
    if (!Number.isInteger(limit) || limit < 10 || limit > 10000)
      throw new Error("Invalid GitHub request budget");
    this.deadline = this.started + durationMs;
  }
  get remaining() {
    return this.limit - this.attempts;
  }
  assertCapacity(reserve = 1) {
    if (Date.now() >= this.deadline)
      throw new GitHubTransportError(
        "REQUEST_TIMEOUT",
        0,
        "処理時間の上限に達しました。",
        false,
      );
    if (this.remaining < reserve)
      throw new GitHubTransportError(
        "REQUEST_BUDGET_EXCEEDED",
        0,
        "通信予算を使い切りました。検証を省略せず停止しました。",
        false,
      );
  }
  diagnostics() {
    return {
      requestId: this.requestId,
      requestCount: this.attempts,
      retries: this.retries,
      durationMs: Date.now() - this.started,
    };
  }
}
function retryDelay(headers: Headers): number | undefined {
  const after = headers.get("retry-after");
  if (after !== null) {
    const seconds = Number(after);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
    const date = Date.parse(after);
    if (Number.isFinite(date))
      return Math.max(0, Math.ceil((date - Date.now()) / 1000));
  }
  if (headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(headers.get("x-ratelimit-reset"));
    if (reset > 0) return Math.max(0, Math.ceil(reset - Date.now() / 1000));
  }
  return undefined;
}
async function boundedResponse(
  response: Response,
  operation: string,
): Promise<Response> {
  const maximum =
    operation === "git.blobs"
      ? 36 * 1024 * 1024
      : operation.startsWith("actions.") && operation.includes("log")
        ? 2 * 1024 * 1024
        : 20 * 1024 * 1024;
  if (Number(response.headers?.get("content-length")) > maximum) {
    await response.body?.cancel();
    throw new GitHubTransportError(
      "GITHUB_RESPONSE_TOO_LARGE",
      response.status,
      "GitHub応答が受信上限を超えました。",
    );
  }
  if (!response.body) return response;
  const reader = response.body.getReader();
  let bytes = 0;
  // Stream into the parser rather than buffering a second full copy before JSON.parse.
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (part.done) {
          controller.close();
          reader.releaseLock();
          return;
        }
        bytes += part.value.byteLength;
        if (bytes > maximum) {
          controller.error(
            new GitHubTransportError(
              "GITHUB_RESPONSE_TOO_LARGE",
              response.status,
              "GitHub応答が受信上限を超えました。",
            ),
          );
          await reader.cancel();
          return;
        }
        controller.enqueue(part.value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: response.status,
    headers: response.headers,
  });
}
export async function githubRequest<T>(
  context: GitHubRequestContext,
  url: string | URL,
  init: RequestInit,
  operation: string,
  consume: (response: Response) => Promise<T>,
  readOnly = (init.method ?? "GET") === "GET",
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    context.assertCapacity();
    context.attempts++;
    const started = Date.now();
    const signal = AbortSignal.timeout(
      Math.max(1, Math.min(30000, context.deadline - Date.now())),
    );
    let onAbort: (() => void) | undefined;
    let responseStatus = 0;
    let githubRequestId: string | undefined;
    try {
      const work = async () => {
        const response = await fetch(url, {
          ...init,
          signal,
          redirect: "manual",
        });
        responseStatus = response.status;
        const upstreamId = response.headers?.get("x-github-request-id");
        if (upstreamId && /^[A-Za-z0-9:-]{1,100}$/.test(upstreamId))
          githubRequestId = upstreamId;
        if (
          !response.ok &&
          !(response.status === 302 && operation === "actions.job_log")
        ) {
          const status = response.status,
            headers = response.headers;
          const after = retryDelay(headers);
          // GitHub secondary limits include 403. Read only the bounded error body for classification; never log it.
          let limited =
            status === 429 ||
            (status === 403 &&
              (headers.get("x-ratelimit-remaining") === "0" ||
                headers.has("retry-after")));
          if (status === 403 && !limited) {
            const body = await (
              await boundedResponse(response, operation)
            ).text();
            try {
              limited = /rate limit|secondary rate|abuse detection/i.test(
                String(JSON.parse(body).message ?? ""),
              );
            } catch {
              /* untrusted body */
            }
          } else {
            try {
              await response.body?.cancel();
            } catch {
              /* retain known status */
            }
          }
          const code = limited
            ? "GITHUB_RATE_LIMITED"
            : status === 401
              ? "GITHUB_AUTH_FAILED"
              : status === 403
                ? "PERMISSION_DENIED"
                : status === 404
                  ? "NOT_FOUND"
                  : status === 409
                    ? "CONFLICT"
                    : status === 422
                      ? "GITHUB_VALIDATION_FAILED"
                      : status >= 300 && status < 400
                        ? "GITHUB_REDIRECT_REJECTED"
                        : "GITHUB_ERROR";
          const transient = limited || [500, 502, 503, 504].includes(status);
          throw new GitHubTransportError(
            code,
            status,
            status === 401
              ? operation.startsWith("auth.")
                ? "GitHubのログイン認証に失敗しました (401)。GitHubログインをやり直してください。"
                : "サーバー側のGitHubトークンが拒否されました (401)。管理者が対象リポジトリ用のSecret（GITHUB_REPO_TOKEN、officeSystemはOFFICE_GITHUB_TOKEN）の有効期限・失効・設定値を確認し、更新してください。MCPへの再ログインでは復旧しません。"
              : `GitHub APIに失敗しました (${status})。`,
            transient,
            limited ? (after ?? 60) : after,
            !readOnly && status >= 500,
          );
        }
        return consume(await boundedResponse(response, operation));
      };
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () =>
          reject(new DOMException("Request deadline", "TimeoutError"));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
      const data = await Promise.race([work(), aborted]);
      console.log("github_request", {
        ...context.diagnostics(),
        operation,
        method: init.method ?? "GET",
        status: responseStatus,
        githubRequestId,
        attempt: attempt + 1,
        requestDurationMs: Date.now() - started,
      });
      return data;
    } catch (cause) {
      // Domain validation failures are already classified and must never be retried.
      if (
        cause instanceof Error &&
        "code" in cause &&
        typeof cause.code === "string" &&
        !(cause instanceof GitHubTransportError)
      )
        throw cause;
      const limit =
        cause instanceof Error &&
        /^Too many (subrequests|API requests)\b/.test(cause.message);
      const timedOut =
        signal.aborted ||
        (cause instanceof Error &&
          ["TimeoutError", "AbortError"].includes(cause.name));
      const error =
        cause instanceof GitHubTransportError
          ? !readOnly && cause.status >= 200 && cause.status < 300
            ? new GitHubTransportError(
                cause.code,
                cause.status,
                cause.message,
                false,
                cause.retryAfter,
                true,
              )
            : cause
          : new GitHubTransportError(
              limit
                ? "VERIFICATION_LIMIT"
                : timedOut
                  ? "GITHUB_TIMEOUT"
                  : cause instanceof SyntaxError
                    ? "GITHUB_INVALID_RESPONSE"
                    : "GITHUB_UNAVAILABLE",
              responseStatus,
              limit
                ? "Workerの通信回数上限に達しました。検証を省略せず停止しました。"
                : timedOut
                  ? "GitHub APIがタイムアウトしました。"
                  : "GitHub応答を確認できません。",
              !limit && !(cause instanceof SyntaxError),
              undefined,
              !readOnly,
            );
      console.error("github_request_failed", {
        ...context.diagnostics(),
        operation,
        method: init.method ?? "GET",
        status: error.status,
        githubRequestId,
        code: error.code,
        attempt: attempt + 1,
        requestDurationMs: Date.now() - started,
        outcomeUnknown: error.outcomeUnknown,
      });
      const delay =
        error.retryAfter === undefined
          ? 100 * 2 ** attempt + Math.floor(Math.random() * 100)
          : error.retryAfter * 1000;
      if (
        !readOnly ||
        !error.retryable ||
        attempt >= 2 ||
        delay > 1000 ||
        context.remaining < 5 ||
        Date.now() + delay + 1000 >= context.deadline
      )
        throw error;
      context.retries++;
      await new Promise((resolve) => setTimeout(resolve, delay));
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
}
