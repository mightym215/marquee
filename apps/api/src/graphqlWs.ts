import type { IncomingMessage, Server } from "node:http";
import { useServer } from "graphql-ws/use/ws";
import { WebSocketServer } from "ws";
import { prepare, publicError, type GraphqlDeps } from "./graphql.js";

/** Same answer Express gives for req.ip with `trust proxy` set to 1: the address the nearest proxy saw. */
export function clientIp(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  const chain = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? "")).split(",").map((s) => s.trim());
  return chain.filter(Boolean).at(-1) ?? req.socket.remoteAddress ?? "unknown";
}

/**
 * GraphQL over WebSocket (the graphql-ws protocol) on the same path as the HTTP endpoint.
 *
 * This is what makes subscriptions work: HTTP is one request, one response, while a
 * subscription is one request and many responses pushed over time. Queries work here too.
 * Every operation goes through `prepare`, the same checks the HTTP route runs.
 */
export function attachGraphqlWs(server: Server, deps: GraphqlDeps, path = "/api/graphql"): WebSocketServer {
  const wss = new WebSocketServer({ server, path, maxPayload: 16 * 1024 });
  useServer(
    {
      onSubscribe(ctx, _id, payload) {
        const prepared = prepare(deps, payload, clientIp(ctx.extra.request));
        return "errors" in prepared ? prepared.errors : prepared.args;
      },
      onError: (_ctx, _id, _payload, errors) => errors.map((e) => publicError(e).toJSON()),
      onNext: (_ctx, _id, _payload, _args, result) =>
        result.errors ? { ...result, errors: result.errors.map((e) => publicError(e).toJSON()) } : undefined,
    },
    wss,
  );
  return wss;
}
