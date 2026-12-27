/**
 * OpenAI's moderation tool (free): the words of a post in, how much of each kind of harm it holds out.
 *
 * It gets the words and nothing else: no author, no address of the post, no account of ours beyond the key.
 * OpenAI's documentation says that what this endpoint is sent is neither kept nor learned from
 * (https://developers.openai.com/api/docs/guides/your-data, /v1/moderations). An error can quote the post back, so only
 * its status and code are ever passed on.
 */
export const HARM_KINDS = ["hate", "threat", "self-harm", "rude"] as const;
export type HarmKind = (typeof HARM_KINDS)[number];
export type HarmScores = Record<HarmKind, number>;

/** OpenAI's categories that make up each kind; the highest counts. Sexual posts are the by-use terms' matter (TermSense.ts). */
const CATEGORIES: Record<HarmKind, readonly string[]> = {
  hate: ["hate", "hate/threatening"],
  threat: ["harassment/threatening", "violence"],
  "self-harm": ["self-harm", "self-harm/intent", "self-harm/instructions"],
  rude: ["harassment"],
};

const ENDPOINT = "https://api.openai.com/v1/moderations";
const MODEL = "omni-moderation-latest";
const TIMEOUT_MS = 10_000;
const TRIES = 3;
const LONGEST_WAIT_MS = 30_000;

export class ModerationError extends Error {
  /**
   * `about`: what stood in the way. "account": the key or the account isn't accepted, which trying again soon won't
   * change. "post": it won't read this one, and may well read the next.
   */
  constructor(message: string, readonly about: "service" | "account" | "post" = "service") {
    super(message);
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); });

export class OpenAiModeration {
  constructor(private readonly apiKey: string, private readonly deps: { fetch?: typeof fetch; pause?: (ms: number) => Promise<void> } = {}) {}

  /** From 0 to 1 per kind. Throws a ModerationError without anything of the post in it. */
  async score(text: string): Promise<HarmScores> {
    for (let attempt = 1; ; attempt += 1) {
      const answer = await this.ask(text);
      if ("scores" in answer) return answer.scores;
      if (answer.final || attempt >= TRIES) throw answer.error;
      await (this.deps.pause ?? pause)(Math.min(LONGEST_WAIT_MS, answer.waitMs ?? 1000 * 4 ** (attempt - 1)));
    }
  }

  private async ask(text: string): Promise<{ scores: HarmScores } | { error: ModerationError; final: boolean; waitMs?: number }> {
    let response: Response;
    let body: Record<string, unknown> | null;
    try {
      response = await (this.deps.fetch ?? fetch)(ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ model: MODEL, input: text }),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      body = await response.json().catch(() => null) as Record<string, unknown> | null;
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return { error: new ModerationError(timedOut ? "no answer in time" : "not reachable"), final: false };
    }
    if (!response.ok) {
      const code = (body?.["error"] as { code?: unknown } | undefined)?.code;
      const named = typeof code === "string" && /^\w{1,60}$/u.test(code) ? ` ${code}` : "";
      const refused = [401, 403].includes(response.status) || code === "insufficient_quota";
      const after = Number(response.headers.get("retry-after"));
      const about = refused ? "account" : [400, 413, 422].includes(response.status) ? "post" : "service";
      return {
        error: new ModerationError(`HTTP ${response.status}${named}`, about),
        final: refused || (response.status !== 429 && response.status < 500),
        ...(after > 0 ? { waitMs: after * 1000 } : {}),
      };
    }
    const results = body?.["results"];
    const given = Array.isArray(results) ? (results[0] as { category_scores?: Record<string, unknown> } | undefined)?.category_scores : undefined;
    const scores = {} as HarmScores;
    for (const kind of HARM_KINDS) {
      const values = CATEGORIES[kind].map((name) => given?.[name]);
      if (!values.every((value): value is number => typeof value === "number" && value >= 0 && value <= 1)) {
        return { error: new ModerationError("an answer of another form"), final: true };
      }
      scores[kind] = Math.max(...values);
    }
    return { scores };
  }
}
