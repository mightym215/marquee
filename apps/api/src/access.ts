import type { ConciergeEvent, ConciergeRequest, ConciergeResult } from "./agent.js";
import { createRateLimiter } from "./rateLimit.js";

export interface ConciergeHooks {
  onEvent?: (event: ConciergeEvent) => void;
  signal?: AbortSignal;
}

export type ConciergeRunner = (req: ConciergeRequest, hooks?: ConciergeHooks) => Promise<ConciergeResult>;
export type RateLimiter = ReturnType<typeof createRateLimiter>;

/** The limiter in front of anything that runs the agent, since that is the only part that costs money. */
export function defaultConciergeLimiter(): RateLimiter {
  return createRateLimiter({
    perIpLimit: Number(process.env.CONCIERGE_PER_MINUTE ?? 4),
    windowMs: 60_000,
    perIpDaily: Number(process.env.CONCIERGE_PER_VISITOR_DAILY ?? 8),
    dailyLimit: Number(process.env.CONCIERGE_DAILY_LIMIT ?? 30),
  });
}

export type ConciergeAccess =
  | { ok: true }
  | { ok: false; status: 503; message: string }
  | { ok: false; status: 429; retryAfterSeconds: number; message: string };

/**
 * One gate for every way of reaching the agent (REST, server-sent events, GraphQL subscription).
 * A second transport that skipped this would be a second, unmetered door to the bill.
 */
export function checkConciergeAccess(concierge: ConciergeRunner | null, limiter: RateLimiter, ip: string): ConciergeAccess {
  if (!concierge) {
    return { ok: false, status: 503, message: "The concierge isn't set up yet. Add ANTHROPIC_API_KEY on the server to turn it on." };
  }
  const limit = limiter.check(ip);
  if (limit.ok) return { ok: true };
  return {
    ok: false,
    status: 429,
    retryAfterSeconds: limit.retryAfterSeconds,
    message:
      limit.reason === "daily"
        ? "The concierge hit its daily limit. Browsing, Letterboxd, and Blend still work, and the concierge is back tomorrow."
        : limit.reason === "ip_daily"
          ? "You've used today's concierge questions. Browsing, Letterboxd, and Blend still work, and you get more tomorrow."
          : `That's a lot of questions at once. Try again in ${limit.retryAfterSeconds} seconds.`,
  };
}
