# Marquee as an Agentforce action

An Apex invocable action that lets a Salesforce Agentforce agent look up movies through Marquee's [GraphQL API](../../README.md#graphql-api).

```
Agentforce agent  ->  Apex action (MarqueeMovieSearch)  ->  POST /api/graphql  ->  TMDB
```

The action sends one GraphQL query that names exactly the four fields the agent needs:

```graphql
query Find($text: String!) {
  search(query: $text) { movies { title year rating director } }
}
```

`director` is a nested detail field. The Marquee server only fetches it because this query selects it.

## The agent using it

![Agentforce Builder preview: the agent answers "Can you find the movie Arrival?" with five results, and the trace shows it routing to the Movie Search subagent and running the Find Movies action](./agent-preview.png)

Asked "Can you find the movie Arrival?" in the Agentforce Builder preview, the agent routed the message to a Movie Search subagent, ran the Find Movies action, and showed the result. The trace on the right is the agent's own record of those steps.

How the pieces line up with the rest of this repo: an Agentforce action is the same idea as one of Marquee's MCP tools. Each is a function with a plain language description, and the model reads the description to decide when to call it. Here the description lives in the `@InvocableMethod` and `@InvocableVariable` annotations, and Agentforce copies it into the action when you register it.

## What a live call returns

Run from Execute Anonymous in a Developer Edition org against the deployed API, searching for `Arrival`:

```
Arrival (2016), directed by Denis Villeneuve, rated 7.6/10
The Arrival (1996), directed by David Twohy, rated 6/10
Arrival (2018), directed by Ahan Kadam, rated 7.5/10
The Arrival, directed by Bijan Sheibani, rated 0/10
Dead on Arrival (2007), directed by Karl Kozak, rated 6.2/10
```

The fourth line has no year because TMDB has none for that film. GraphQL returns null for a field it can't fill and keeps the rest, so the action treats year and director as optional rather than failing the whole answer.

## Design notes

- **The search text is a GraphQL variable, never part of the query string.** Whatever a user types travels as data, so it can't change what the query does. There is a test that sends text containing `} { genres` and checks the query is untouched.
- **It never throws at the agent.** A timeout, a non 200 status, a body that isn't JSON, and an empty result each come back as a plain sentence the agent can relay. The first live call hit a sleeping server and got `The movie service returned an error (503).` instead of a stack trace.
- **Blank input skips the callout.** No point spending a callout on nothing.
- **At most five movies.** An agent answer is a short list, not a page of results.
- **One result per request, in order.** Invocable methods receive a list, and the platform matches results to requests by position.

## Tests

`MarqueeMovieSearchTest` has 10 test methods and covers 100% of the action (59 of 59 lines) in the org it was run in. Apex doesn't allow real callouts in tests, so each test installs an `HttpCalloutMock` that answers the way Marquee would, including the partial answer GraphQL gives when one nested field fails.

## Setup

1. **Allow the callout.** Setup, Remote Site Settings, New Remote Site. Name `Marquee`, URL `https://marquee-rdgp.onrender.com`.
2. **Create the classes.** Add `classes/MarqueeMovieSearch.cls`, then `classes/MarqueeMovieSearchTest.cls`.
3. **Run the tests.** All of `MarqueeMovieSearchTest`.
4. **Try it.** In Execute Anonymous:

```apex
MarqueeMovieSearch.Request r = new MarqueeMovieSearch.Request();
r.searchText = 'Arrival';
System.debug(MarqueeMovieSearch.findMovies(new List<MarqueeMovieSearch.Request>{ r })[0].movies);
```

The demo server sleeps when idle, so the first call after a quiet spell can come back as a 503. Run it again.

5. **Register the action.** Setup, Agentforce Assets, Actions, New Agent Action. Reference Action Type `Apex`, category `Invocable Methods`, action `Find Movies`. Tick "Show in conversation" on the Movies output.
6. **Give it to an agent.** In Agentforce Builder, create a subagent (here, Movie Search), add Find Movies under Actions Available For Reasoning with Add from Asset Library, and tell the subagent in its reasoning instructions to run the action when someone asks about a movie.
7. **Preview** and ask it for a movie.

A Remote Site Setting is the quick way to allow a callout to a public, unauthenticated API. For an API that needs credentials, a Named Credential is the right tool, since it keeps the secret out of the code.
