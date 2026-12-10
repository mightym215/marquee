import {
  buildSchema,
  execute,
  getOperationAST,
  GraphQLError,
  Kind,
  parse,
  validate,
  type DocumentNode,
  type ExecutionArgs,
  type FormattedExecutionResult,
  type FragmentDefinitionNode,
  type SelectionSetNode,
} from "graphql";
import { imageUrl, TmdbError, type MovieDetails, type MovieSummary, type TmdbClient } from "@marquee/tmdb-mcp";
import { ZodError } from "zod";
import { checkConciergeAccess, type ConciergeRunner, type RateLimiter } from "./access.js";
import { conciergeRequestSchema, type ConciergeEvent, type ConciergeResult } from "./agent.js";

/**
 * The same movie data as the REST routes, as a graph.
 *
 * REST returns a fixed shape per URL. Here the client names the fields it wants, and a
 * field only costs something if it was asked for: list fields come from one TMDB call,
 * while detail fields (director, cast, where to watch) and recommendations are fetched
 * lazily, per movie, the first time a query selects them.
 */
export const schema = buildSchema(/* GraphQL */ `
  type Query {
    "One movie by its TMDB id. Null when TMDB has no such movie."
    movie(id: Int!): Movie
    "Title search, optionally narrowed to a release year."
    search(query: String!, year: Int, page: Int = 1): MoviePage!
    "Now playing in theaters, or trending this week."
    movies(list: MovieList = NOW_PLAYING, page: Int = 1): MoviePage!
    genres: [Genre!]!
  }

  type Subscription {
    "Runs the concierge agent and streams each step as it happens. WebSocket only."
    concierge(message: String!, letterboxd: String): ConciergeEvent!
  }

  enum MovieList {
    NOW_PLAYING
    TRENDING
  }

  type MoviePage {
    page: Int!
    totalPages: Int!
    totalResults: Int!
    movies: [Movie!]!
  }

  type Movie {
    id: Int!
    title: String!
    year: Int
    releaseDate: String
    rating: Float!
    voteCount: Int!
    overview: String!
    genres: [String!]!
    originalLanguage: String
    posterUrl: String

    "Detail fields. Selecting any of these costs one extra TMDB lookup for that movie."
    runtime: Int
    tagline: String
    director: String
    cast(first: Int = 10): [CastMember!]!
    trailerYoutubeKey: String
    watchProviders: WatchProviders
    imdbId: String

    "Similar movies. Costs one extra TMDB lookup for that movie."
    recommendations(first: Int = 10): [Movie!]!
  }

  type CastMember {
    name: String!
    character: String!
  }

  type WatchProviders {
    country: String!
    link: String
    stream: [String!]!
    rent: [String!]!
    buy: [String!]!
  }

  type Genre {
    id: Int!
    name: String!
  }

  enum ConciergeEventType {
    STEP
    TOOL_START
    TOOL_END
    DONE
    ERROR
  }

  "One moment in an agent run. Which fields are set depends on the type."
  type ConciergeEvent {
    type: ConciergeEventType!
    step: Int
    tool: String
    "Tool arguments, as a JSON string."
    args: String
    ok: Boolean
    ms: Int
    summary: String
    "Set on DONE."
    result: ConciergeResult
    "Set on ERROR."
    error: String
  }

  type ConciergeResult {
    reply: String!
    picks: [Pick!]!
    steps: Int!
    droppedPicks: Int!
    ms: Int!
  }

  type Pick {
    movie: Movie!
    reason: String!
    "True when the movie came back from a tool call in this run, not from the model's memory."
    grounded: Boolean!
  }
`);

/** Longest query text accepted, in characters. */
export const MAX_QUERY_LENGTH = 4000;
/** Deepest selection nesting accepted. Checked before anything runs. */
export const MAX_DEPTH = 6;
/** Most lazy TMDB lookups one request may trigger. Checked while it runs. */
export const MAX_UPSTREAM_LOOKUPS = 25;
const MAX_LIST = 20;

const userError = (message: string, code = "BAD_USER_INPUT") => new GraphQLError(message, { extensions: { code } });

export interface GraphqlDeps {
  tmdb: TmdbClient;
  concierge: ConciergeRunner | null;
  limiter: RateLimiter;
  /** Overrides MAX_UPSTREAM_LOOKUPS. Tests use it, since the sample catalog is too small to hit the real limit. */
  maxLookups?: number;
}

export interface GraphqlContext {
  /** Full details for one movie. Shared across the whole request, so asking twice costs once. */
  details(id: number): Promise<MovieDetails>;
  recommendations(id: number): Promise<MovieSummary[]>;
  ip: string;
  deps: GraphqlDeps;
}

/**
 * Per request state. Two jobs:
 * 1. Dedupe. A movie that shows up in three places is looked up once.
 * 2. Budget. Depth alone doesn't bound cost: 20 movies each asking for 20
 *    recommendations is only three levels deep but 400 lookups. So lookups are counted.
 */
export function createContext(deps: GraphqlDeps, ip = "unknown"): GraphqlContext {
  const detailCache = new Map<number, Promise<MovieDetails>>();
  const recCache = new Map<number, Promise<MovieSummary[]>>();
  const budget = deps.maxLookups ?? MAX_UPSTREAM_LOOKUPS;
  let lookups = 0;
  const spend = () => {
    if (++lookups > budget) {
      throw userError(
        `This query needs more than ${budget} extra lookups. Ask for fewer movies, or fewer detail and recommendation fields.`,
        "QUERY_TOO_EXPENSIVE",
      );
    }
  };
  return {
    ip,
    deps,
    details(id) {
      let hit = detailCache.get(id);
      if (!hit) {
        spend();
        hit = deps.tmdb.details(id);
        detailCache.set(id, hit);
      }
      return hit;
    },
    recommendations(id) {
      let hit = recCache.get(id);
      if (!hit) {
        spend();
        hit = deps.tmdb.recommendations(id).then((page) => page.movies);
        recCache.set(id, hit);
      }
      return hit;
    },
  };
}

const clamp = (n: number) => Math.min(Math.max(Math.trunc(n), 1), MAX_LIST);

/**
 * Wraps a movie for the executor. Plain properties resolve for free. The function
 * properties are the lazy fields: graphql-js calls them only if the query selected them.
 */
function movieNode(m: MovieSummary) {
  const detail =
    <K extends keyof MovieDetails>(key: K) =>
    async (_args: unknown, ctx: GraphqlContext) =>
      (await ctx.details(m.id))[key];
  return {
    id: m.id,
    title: m.title,
    year: m.year,
    releaseDate: m.releaseDate,
    rating: m.rating,
    voteCount: m.voteCount,
    overview: m.overview,
    genres: m.genres,
    originalLanguage: m.originalLanguage,
    posterUrl: imageUrl(m.posterPath),
    runtime: detail("runtime"),
    tagline: detail("tagline"),
    director: detail("director"),
    trailerYoutubeKey: detail("trailerYoutubeKey"),
    watchProviders: detail("watchProviders"),
    imdbId: detail("imdbId"),
    cast: async ({ first }: { first: number }, ctx: GraphqlContext) => (await ctx.details(m.id)).cast.slice(0, clamp(first)),
    recommendations: async ({ first }: { first: number }, ctx: GraphqlContext) =>
      (await ctx.recommendations(m.id)).slice(0, clamp(first)).map(movieNode),
  };
}

function pageArg(page: number): number {
  if (!Number.isInteger(page) || page < 1 || page > 500) throw userError("page must be between 1 and 500");
  return page;
}

const pageNode = (p: { page: number; totalPages: number; totalResults: number; movies: MovieSummary[] }) => ({
  ...p,
  movies: p.movies.map(movieNode),
});

type GqlEvent = {
  type: "STEP" | "TOOL_START" | "TOOL_END" | "DONE" | "ERROR";
  step?: number;
  tool?: string;
  args?: string;
  ok?: boolean;
  ms?: number;
  summary?: string;
  result?: unknown;
  error?: string;
};

function toGqlEvent(e: ConciergeEvent): GqlEvent {
  if (e.type === "step") return { type: "STEP", step: e.step };
  if (e.type === "tool_start") return { type: "TOOL_START", tool: e.tool, args: JSON.stringify(e.args) };
  return { type: "TOOL_END", tool: e.tool, ok: e.ok, ms: e.ms, summary: e.summary };
}

const resultNode = (r: ConciergeResult) => ({
  reply: r.reply,
  steps: r.steps,
  droppedPicks: r.droppedPicks,
  ms: r.ms,
  picks: r.picks.map((p) => ({ movie: movieNode(p.movie), reason: p.reason, grounded: p.grounded })),
});

/**
 * Turns the agent's callback (onEvent) into the async iterator a subscription needs.
 * Events queue up while the client is busy reading, and the run is aborted the moment
 * the client goes away, so an abandoned request stops spending tokens.
 *
 * Written by hand rather than as an async generator on purpose: a generator that is
 * parked on an `await` can't act on return() until that await settles, so a client
 * that disconnected mid tool call would keep the agent running until its next event.
 */
function conciergeEvents(
  run: ConciergeRunner,
  request: ReturnType<typeof conciergeRequestSchema.parse>,
): AsyncIterableIterator<{ concierge: GqlEvent }> {
  type Step = IteratorResult<{ concierge: GqlEvent }>;
  const queue: GqlEvent[] = [];
  let waiting: ((step: Step) => void) | null = null;
  let finished = false;
  const abort = new AbortController();
  const end: Step = { value: undefined, done: true };

  const push = (event: GqlEvent) => {
    if (finished) return;
    if (waiting) {
      waiting({ value: { concierge: event }, done: false });
      waiting = null;
    } else queue.push(event);
  };
  const finish = () => {
    finished = true;
    waiting?.(end);
    waiting = null;
  };

  void run(request, { onEvent: (e) => push(toGqlEvent(e)), signal: abort.signal })
    .then(
      (result) => push({ type: "DONE", result: resultNode(result) }),
      (err) => {
        if (!abort.signal.aborted) console.error(err);
        push({ type: "ERROR", error: "The concierge hit a problem. Try asking again." });
      },
    )
    .finally(finish);

  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      const event = queue.shift();
      if (event) return Promise.resolve({ value: { concierge: event }, done: false });
      if (finished) return Promise.resolve(end);
      return new Promise<Step>((resolve) => (waiting = resolve));
    },
    return() {
      abort.abort();
      queue.length = 0;
      finish();
      return Promise.resolve(end);
    },
    throw(err) {
      abort.abort();
      finish();
      return Promise.reject(err);
    },
  };
}

export const rootValue = {
  async movie({ id }: { id: number }, ctx: GraphqlContext) {
    if (id < 1) throw userError("id must be a positive integer");
    try {
      // The details land in the request cache, so detail fields on this movie are free from here.
      return movieNode(await ctx.details(id));
    } catch (err) {
      if (err instanceof TmdbError && err.status === 404) return null;
      throw err;
    }
  },
  async search({ query, year, page }: { query: string; year?: number | null; page: number }, ctx: GraphqlContext) {
    const q = query.trim();
    if (!q || q.length > 200) throw userError("query must be between 1 and 200 characters");
    return pageNode(await ctx.deps.tmdb.search(q, { year: year ?? undefined, page: pageArg(page) }));
  },
  async movies({ list, page }: { list: "NOW_PLAYING" | "TRENDING"; page: number }, ctx: GraphqlContext) {
    const { tmdb } = ctx.deps;
    return pageNode(list === "TRENDING" ? await tmdb.trending("week", pageArg(page)) : await tmdb.nowPlaying(pageArg(page)));
  },
  genres: (_args: unknown, ctx: GraphqlContext) => ctx.deps.tmdb.genres(),

  /** Subscription root. Goes through the same gate as the REST and SSE routes. */
  concierge({ message, letterboxd }: { message: string; letterboxd?: string | null }, ctx: GraphqlContext) {
    let request: ReturnType<typeof conciergeRequestSchema.parse>;
    try {
      request = conciergeRequestSchema.parse({ message, letterboxd: letterboxd ?? undefined });
    } catch (err) {
      if (err instanceof ZodError) throw userError(err.issues[0]?.message ?? "Invalid request");
      throw err;
    }
    const access = checkConciergeAccess(ctx.deps.concierge, ctx.deps.limiter, ctx.ip);
    if (!access.ok) throw userError(access.message, access.status === 503 ? "UNAVAILABLE" : "RATE_LIMITED");
    return conciergeEvents(ctx.deps.concierge!, request);
  },
};

/** How deeply the selections nest, following fragments. Introspection is not counted. */
export function queryDepth(doc: DocumentNode): number {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of doc.definitions) if (def.kind === Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def);

  const depthOf = (set: SelectionSetNode | undefined, seen: Set<string>): number => {
    if (!set) return 0;
    let deepest = 0;
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        if (sel.name.value.startsWith("__")) continue;
        deepest = Math.max(deepest, 1 + depthOf(sel.selectionSet, seen));
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        deepest = Math.max(deepest, depthOf(sel.selectionSet, seen));
      } else if (!seen.has(sel.name.value)) {
        // validate() already rejects fragment cycles, `seen` is a second lock on the same door
        const fragment = fragments.get(sel.name.value);
        if (fragment) deepest = Math.max(deepest, depthOf(fragment.selectionSet, new Set(seen).add(sel.name.value)));
      }
    }
    return deepest;
  };

  let deepest = 0;
  for (const def of doc.definitions) {
    if (def.kind === Kind.OPERATION_DEFINITION) deepest = Math.max(deepest, depthOf(def.selectionSet, new Set()));
  }
  return deepest;
}

export interface GraphqlRequestBody {
  query?: unknown;
  variables?: unknown;
  operationName?: unknown;
}

/**
 * Everything that happens before execution: size, syntax, schema validation, depth.
 * Returns ready to run arguments, or the errors to send back. Shared by HTTP and WebSocket
 * so the limits can't drift apart between the two transports.
 */
export function prepare(
  deps: GraphqlDeps,
  body: GraphqlRequestBody,
  ip?: string,
): { args: ExecutionArgs; operation: "query" | "mutation" | "subscription" } | { errors: readonly GraphQLError[] } {
  const { query, variables, operationName } = body;
  if (typeof query !== "string" || !query.trim()) return { errors: [userError("Send a GraphQL query in the `query` field")] };
  if (query.length > MAX_QUERY_LENGTH) {
    return { errors: [userError(`Query is too long (limit ${MAX_QUERY_LENGTH} characters)`, "QUERY_TOO_LARGE")] };
  }
  if (variables != null && (typeof variables !== "object" || Array.isArray(variables))) {
    return { errors: [userError("`variables` must be an object")] };
  }
  if (operationName != null && typeof operationName !== "string") {
    return { errors: [userError("`operationName` must be a string")] };
  }

  let document: DocumentNode;
  try {
    document = parse(query);
  } catch (err) {
    return { errors: [err instanceof GraphQLError ? err : userError("Could not parse the query")] };
  }
  const invalid = validate(schema, document);
  if (invalid.length) return { errors: invalid };

  const depth = queryDepth(document);
  if (depth > MAX_DEPTH) {
    return { errors: [userError(`Query is nested ${depth} levels deep (limit ${MAX_DEPTH})`, "QUERY_TOO_DEEP")] };
  }

  const operation = getOperationAST(document, operationName ?? undefined);
  if (!operation) {
    return { errors: [userError("The query has several operations. Say which one to run with `operationName`.")] };
  }

  return {
    operation: operation.operation,
    args: {
      schema,
      document,
      rootValue,
      contextValue: createContext(deps, ip),
      variableValues: (variables as Record<string, unknown> | null | undefined) ?? undefined,
      operationName: operationName ?? undefined,
    },
  };
}

/**
 * What the client is allowed to see. Our own messages pass through. Anything thrown
 * by TMDB or by a bug is replaced, so stack traces and upstream text never leak.
 */
export function publicError(error: GraphQLError): GraphQLError {
  const cause = error.originalError;
  if (!cause || cause instanceof GraphQLError) return error;
  const upstream = cause instanceof TmdbError;
  if (!upstream) console.error(cause);
  return new GraphQLError(upstream ? "TMDB is having trouble. Try again in a moment." : "Something went wrong on our side.", {
    nodes: error.nodes,
    path: error.path,
    extensions: { code: upstream ? "UPSTREAM_ERROR" : "INTERNAL_ERROR" },
  });
}

/**
 * Runs one GraphQL request over HTTP. Status follows the usual convention: 400 when the
 * request never ran (bad syntax, unknown field, too deep), 200 with an `errors` array when
 * it ran and part of it failed, because the rest of `data` is still good.
 */
export async function runGraphql(
  deps: GraphqlDeps,
  body: GraphqlRequestBody,
  ip?: string,
): Promise<{ status: number; body: FormattedExecutionResult }> {
  const prepared = prepare(deps, body, ip);
  if ("errors" in prepared) return { status: 400, body: { errors: prepared.errors.map((e) => e.toJSON()) } };
  if (prepared.operation === "subscription") {
    return { status: 400, body: { errors: [userError("Subscriptions run over WebSocket. Connect to this same path with the graphql-ws protocol.").toJSON()] } };
  }
  const result = await execute(prepared.args);
  return {
    status: 200,
    body: {
      ...(result.errors ? { errors: result.errors.map((e) => publicError(e).toJSON()) } : {}),
      data: result.data,
    },
  };
}
