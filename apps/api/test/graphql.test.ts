import { createFixtureFetch, createTmdbClient } from "@marquee/tmdb-mcp";
import { getIntrospectionQuery, parse } from "graphql";
import { createClient, type Client } from "graphql-ws";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { defaultConciergeLimiter, type ConciergeRunner } from "../src/access.js";
import type { ConciergeResult } from "../src/agent.js";
import { createApp } from "../src/app.js";
import { MAX_DEPTH, MAX_QUERY_LENGTH, queryDepth } from "../src/graphql.js";
import { attachGraphqlWs, clientIp } from "../src/graphqlWs.js";
import { createRateLimiter } from "../src/rateLimit.js";

const fixtureFetch = createFixtureFetch();

/** A fresh client per test, with a spy on fetch so tests can count real upstream calls. */
function setup(overrides: { concierge?: ConciergeRunner | null } = {}) {
  const spy = vi.fn(fixtureFetch);
  const tmdb = createTmdbClient({ apiKey: "test", fetch: spy });
  const app = createApp({ tmdb, concierge: overrides.concierge ?? null });
  const calls = (pattern: RegExp) => spy.mock.calls.filter(([url]) => pattern.test(new URL(String(url)).pathname)).length;
  const gql = (query: string, extra: Record<string, unknown> = {}) => request(app).post("/api/graphql").send({ query, ...extra });
  return { app, tmdb, gql, calls };
}

const DETAILS = /^\/3\/movie\/\d+$/;
const RECS = /\/recommendations$/;

describe("GraphQL queries", () => {
  it("returns exactly the fields the query names, nested", async () => {
    const { gql } = setup();
    const res = await gql(`{
      search(query: "arrival") {
        totalResults
        movies { title year director cast(first: 2) { name } recommendations(first: 2) { title } }
      }
    }`);
    expect(res.status).toBe(200);
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data.search).toEqual({
      totalResults: 1,
      movies: [
        {
          title: "Arrival",
          year: 2016,
          director: "Denis Villeneuve",
          cast: [{ name: "Amy Adams" }, { name: "Jeremy Renner" }],
          recommendations: [{ title: "Interstellar" }, { title: "The Martian" }],
        },
      ],
    });
  });

  it("only pays for detail fields when a query selects them", async () => {
    const cheap = setup();
    await cheap.gql(`{ movies { movies { id title rating genres posterUrl } } }`);
    expect(cheap.calls(DETAILS)).toBe(0);
    expect(cheap.calls(RECS)).toBe(0);

    const one = setup();
    const res = await one.gql(`{ search(query: "arrival") { movies { director runtime tagline cast { name } watchProviders { stream } } } }`);
    expect(res.body.data.search.movies[0].director).toBe("Denis Villeneuve");
    // five detail fields on one movie, one lookup
    expect(one.calls(DETAILS)).toBe(1);
  });

  it("looks a movie up once even when it appears many times in one response", async () => {
    const { gql, calls } = setup();
    // every movie's recommendations overlap heavily, so the same movies come back over and over
    const res = await gql(`{ movies { movies { recommendations { id director } } } }`);
    expect(res.body.errors).toBeUndefined();
    const lists = res.body.data.movies.movies.map((m: { recommendations: { id: number }[] }) => m.recommendations);
    const mentions = lists.flat().length;
    const distinct = new Set(lists.flat().map((m: { id: number }) => m.id)).size;
    expect(mentions).toBeGreaterThan(distinct * 2);
    expect(calls(DETAILS)).toBe(distinct);
  });

  it("returns null for a movie TMDB doesn't have, and takes variables", async () => {
    const { gql } = setup();
    const query = `query One($id: Int!) { movie(id: $id) { title director } }`;
    expect((await gql(query, { variables: { id: 1 } })).body).toEqual({ data: { movie: null } });
    expect((await gql(query, { variables: { id: 496243 } })).body.data.movie).toEqual({ title: "Parasite", director: "Bong Joon Ho" });
  });

  it("picks the named operation when a document has several", async () => {
    const { gql } = setup();
    const query = `query A { genres { name } } query B { movie(id: 496243) { title } }`;
    expect((await gql(query, { operationName: "B" })).body.data).toEqual({ movie: { title: "Parasite" } });
    expect((await gql(query)).status).toBe(400);
  });

  it("answers the GET form too", async () => {
    const { app } = setup();
    const res = await request(app).get("/api/graphql").query({ query: "query($id: Int!) { movie(id: $id) { title } }", variables: '{"id":496243}' });
    expect(res.body.data.movie.title).toBe("Parasite");
    const bad = await request(app).get("/api/graphql").query({ query: "{ genres { name } }", variables: "{nope" });
    expect(bad.status).toBe(400);
  });

  it("supports introspection, so tools can read the schema", async () => {
    const { gql } = setup();
    const res = await gql(getIntrospectionQuery());
    expect(res.status).toBe(200);
    const types = res.body.data.__schema.types.map((t: { name: string }) => t.name);
    expect(types).toEqual(expect.arrayContaining(["Movie", "MoviePage", "ConciergeEvent"]));
  });
});

describe("GraphQL guardrails", () => {
  it("rejects requests that never should run with a 400", async () => {
    const { gql, app } = setup();
    const unknownField = await gql(`{ movie(id: 1) { nope } }`);
    expect(unknownField.status).toBe(400);
    expect(unknownField.body.errors[0].message).toMatch(/Cannot query field "nope"/);
    expect((await gql(`{ movie(id: 1) { title `)).status).toBe(400);
    expect((await gql(`{ movie(id: "one") { title } }`)).status).toBe(400);
    expect((await request(app).post("/api/graphql").send({})).status).toBe(400);
    expect((await gql(`{ genres { name } }`, { variables: [1] })).status).toBe(400);
    const long = await gql(`{ genres { name } } ${"#".repeat(MAX_QUERY_LENGTH)}`);
    expect(long.body.errors[0].extensions.code).toBe("QUERY_TOO_LARGE");
  });

  it("validates arguments the type system can't", async () => {
    const { gql } = setup();
    for (const query of [`{ search(query: "   ") { page } }`, `{ movies(page: 0) { page } }`, `{ movies(page: 501) { page } }`]) {
      const res = await gql(query);
      expect(res.body.errors[0].extensions.code).toBe("BAD_USER_INPUT");
    }
  });

  it("caps list arguments at both ends", async () => {
    // the sample catalog is small, so this one uses a stand in client with long lists
    const base = createTmdbClient({ apiKey: "test", fetch: fixtureFetch });
    const parasite = await base.details(496243);
    const many = { ...base };
    many.details = async () => ({ ...parasite, cast: Array.from({ length: 30 }, (_, i) => ({ name: `Actor ${i}`, character: "", profilePath: null })) });
    many.recommendations = async () => ({ page: 1, totalPages: 1, totalResults: 30, movies: Array.from({ length: 30 }, (_, i) => ({ ...parasite, id: 1000 + i })) });
    const app = createApp({ tmdb: many, concierge: null });
    const run = async (first: number) =>
      (await request(app).post("/api/graphql").send({ query: `{ movie(id: 496243) { cast(first: ${first}) { name } recommendations(first: ${first}) { id } } }` })).body.data.movie;
    expect((await run(9999)).cast).toHaveLength(20);
    expect((await run(9999)).recommendations).toHaveLength(20);
    expect((await run(-5)).cast).toHaveLength(1);
    expect((await run(3)).recommendations).toHaveLength(3);
  });

  it("measures depth through fragments and ignores introspection", () => {
    expect(queryDepth(parse(`{ a { b { c } } }`))).toBe(3);
    expect(queryDepth(parse(`{ a { ...F } } fragment F on X { b { ...G } } fragment G on X { c { d } }`))).toBe(4);
    expect(queryDepth(parse(`{ a { ... on X { b } } }`))).toBe(2);
    expect(queryDepth(parse(`{ __schema { types { fields { type { ofType { ofType { name } } } } } } }`))).toBe(0);
  });

  it("refuses queries nested past the depth limit, before running anything", async () => {
    const { gql, calls } = setup();
    const nest = (levels: number): string => (levels ? `recommendations { ${nest(levels - 1)} }` : "title");
    const ok = await gql(`{ movie(id: 496243) { ${nest(MAX_DEPTH - 2)} } }`);
    expect(ok.status).toBe(200);
    const before = calls(/./);
    const deep = await gql(`{ movie(id: 496243) { ...R } } fragment R on Movie { ${nest(MAX_DEPTH - 1)} }`);
    expect(deep.status).toBe(400);
    expect(deep.body.errors[0].extensions.code).toBe("QUERY_TOO_DEEP");
    expect(calls(/./)).toBe(before);
  });

  it("stops a wide query that is shallow but expensive, and keeps what it already had", async () => {
    const spy = vi.fn(fixtureFetch);
    const tmdb = createTmdbClient({ apiKey: "test", fetch: spy });
    const { runGraphql } = await import("../src/graphql.js");
    const out = await runGraphql(
      { tmdb, concierge: null, limiter: defaultConciergeLimiter(), maxLookups: 3 },
      { query: `{ movies { movies { title recommendations { title } } } }` },
    );
    // ran, so it's a 200: the titles are good data even though most recommendation lists were refused
    expect(out.status).toBe(200);
    expect(out.body.errors?.[0]?.extensions?.code).toBe("QUERY_TOO_EXPENSIVE");
    expect(spy.mock.calls.filter(([url]) => RECS.test(String(url).split("?")[0]!)).length).toBe(3);
  });

  it("never leaks upstream or internal error text", async () => {
    const broken = createTmdbClient({
      apiKey: "test",
      fetch: async () => new Response(JSON.stringify({ status_message: "secret upstream detail" }), { status: 500 }),
    });
    const app = createApp({ tmdb: broken, concierge: null });
    const res = await request(app).post("/api/graphql").send({ query: `{ genres { name } }` });
    expect(res.status).toBe(200);
    expect(res.body.errors[0].extensions.code).toBe("UPSTREAM_ERROR");
    expect(JSON.stringify(res.body)).not.toContain("secret");
  });

  it("rate limits per visitor", async () => {
    const { gql } = setup();
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await gql(`{ __typename }`)).status);
    expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
  });

  it("sends subscriptions to the WebSocket endpoint", async () => {
    const { gql } = setup();
    const res = await gql(`subscription { concierge(message: "hi") { type } }`);
    expect(res.status).toBe(400);
    expect(res.body.errors[0].message).toMatch(/WebSocket/);
  });
});

describe("GraphQL subscription over WebSocket", () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  const fakeResult: ConciergeResult = {
    reply: "Try Arrival.",
    picks: [],
    trace: [],
    steps: 2,
    usage: { inputTokens: 1, outputTokens: 1 },
    droppedPicks: 0,
    ms: 5,
  };

  /** A real HTTP server on a free port with the WebSocket endpoint attached, and a real client. */
  async function live(concierge: ConciergeRunner | null, limiter = createRateLimiter({ perIpLimit: 50, windowMs: 60_000, dailyLimit: 500 })) {
    const tmdb = createTmdbClient({ apiKey: "test", fetch: fixtureFetch });
    const server = createApp({ tmdb, concierge, limiter }).listen(0);
    const wss = attachGraphqlWs(server, { tmdb, concierge, limiter });
    await new Promise((resolve) => server.once("listening", resolve));
    const client: Client = createClient({
      url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/graphql`,
      webSocketImpl: WebSocket,
      retryAttempts: 0,
    });
    cleanup.push(
      () => client.dispose(),
      () => new Promise((resolve) => wss.close(resolve)),
      () => new Promise((resolve) => server.close(resolve)),
    );
    return { client, tmdb };
  }

  /** Collects everything one operation sends until it completes or errors. */
  function collect(client: Client, query: string) {
    const events: Record<string, unknown>[] = [];
    let stop!: () => void;
    const done = new Promise<{ events: typeof events; errors?: unknown }>((resolve) => {
      stop = client.subscribe(
        { query },
        {
          next: (msg) => void events.push(msg as Record<string, unknown>),
          error: (errors) => resolve({ events, errors }),
          complete: () => resolve({ events }),
        },
      );
    });
    return { done, stop, events };
  }

  const SUB = `subscription { concierge(message: "like Arrival") {
    type step tool args ok summary error
    result { reply steps picks { reason grounded movie { title director } } }
  } }`;

  it("pushes each agent step as it happens, then the result", async () => {
    const arrival = (await createTmdbClient({ apiKey: "test", fetch: fixtureFetch }).search("arrival")).movies[0]!;
    const { client } = await live(async (req, hooks) => {
      expect(req.message).toBe("like Arrival");
      hooks?.onEvent?.({ type: "step", step: 1 });
      hooks?.onEvent?.({ type: "tool_start", id: "t1", tool: "search_movies", args: { query: "Arrival" } });
      await new Promise((r) => setTimeout(r, 5));
      hooks?.onEvent?.({ type: "tool_end", id: "t1", tool: "search_movies", ok: true, ms: 12, summary: "1 movie" });
      return { ...fakeResult, picks: [{ movie: arrival, reason: "First contact, done quietly.", grounded: true }] };
    });
    const { events, errors } = await collect(client, SUB).done;
    expect(errors).toBeUndefined();
    const stream = events.map((e) => (e.data as { concierge: Record<string, unknown> }).concierge);
    expect(stream.map((e) => e.type)).toEqual(["STEP", "TOOL_START", "TOOL_END", "DONE"]);
    expect(stream[1]).toMatchObject({ tool: "search_movies", args: '{"query":"Arrival"}' });
    expect(stream[2]).toMatchObject({ ok: true, summary: "1 movie" });
    // a pick is a full Movie node, so the client can ask the graph for more about it in the same message
    expect(stream[3]!.result).toEqual({
      reply: "Try Arrival.",
      steps: 2,
      picks: [{ reason: "First contact, done quietly.", grounded: true, movie: { title: "Arrival", director: "Denis Villeneuve" } }],
    });
  });

  it("stops the agent when the client goes away", async () => {
    let signal: AbortSignal | undefined;
    const started = Promise.withResolvers<void>();
    const { client } = await live(async (_req, hooks) => {
      signal = hooks?.signal;
      hooks?.onEvent?.({ type: "step", step: 1 });
      started.resolve();
      await new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted"))));
      return fakeResult;
    });
    const sub = collect(client, SUB);
    await started.promise;
    await vi.waitFor(() => expect(sub.events).toHaveLength(1));
    expect(signal!.aborted).toBe(false);
    sub.stop();
    await vi.waitFor(() => expect(signal!.aborted).toBe(true));
  });

  it("reports a failed run as an ERROR event without the cause", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client } = await live(async () => {
      throw new Error("boom: sk-secret");
    });
    const { events } = await collect(client, SUB).done;
    errSpy.mockRestore();
    expect(JSON.stringify(events)).not.toContain("boom");
    expect((events.at(-1)!.data as { concierge: { type: string } }).concierge.type).toBe("ERROR");
  });

  it("is behind the same gate as the HTTP routes", async () => {
    const off = await live(null);
    // a refusal is a normal GraphQL result with an errors array, then the operation completes
    const unavailable = await collect(off.client, SUB).done;
    expect(JSON.stringify(unavailable.events)).toContain("UNAVAILABLE");

    const runs = vi.fn(async () => fakeResult);
    const limiter = createRateLimiter({ perIpLimit: 2, windowMs: 60_000, dailyLimit: 100 });
    const { client } = await live(runs, limiter);
    // bad input is refused before it can use up a turn
    const empty = await collect(client, `subscription { concierge(message: "  ") { type } }`).done;
    expect(JSON.stringify(empty.events)).toContain("BAD_USER_INPUT");
    const types = (run: { events: Record<string, unknown>[] }) => JSON.stringify(run.events);
    expect(types(await collect(client, SUB).done)).toContain("DONE");
    expect(types(await collect(client, SUB).done)).toContain("DONE");
    const third = await collect(client, SUB).done;
    expect(JSON.stringify(third.events)).toContain("RATE_LIMITED");
    expect(runs).toHaveBeenCalledTimes(2);
  });

  it("runs queries on the socket too, under the same limits", async () => {
    const { client } = await live(null);
    const ok = await collect(client, `{ movie(id: 496243) { title } }`).done;
    expect(ok.events).toEqual([{ data: { movie: { title: "Parasite" } } }]);
    const nest = (levels: number): string => (levels ? `recommendations { ${nest(levels - 1)} }` : "title");
    const deep = await collect(client, `{ movie(id: 496243) { ${nest(MAX_DEPTH)} } }`).done;
    expect(JSON.stringify(deep.errors)).toContain("QUERY_TOO_DEEP");
  });

  it("reads the visitor address the way Express does behind one proxy", () => {
    const req = (forwarded: string | undefined, remote = "10.0.0.1") =>
      ({ headers: forwarded ? { "x-forwarded-for": forwarded } : {}, socket: { remoteAddress: remote } }) as never;
    expect(clientIp(req("203.0.113.9"))).toBe("203.0.113.9");
    // a client can put anything at the front of this header, only the last hop was written by our proxy
    expect(clientIp(req("1.1.1.1, 203.0.113.9"))).toBe("203.0.113.9");
    expect(clientIp(req(undefined))).toBe("10.0.0.1");
  });
});
