import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Test against the MCP server's source so tests don't need a build first.
    alias: {
      "@marquee/tmdb-mcp": fileURLToPath(new URL("../../packages/tmdb-mcp/src/index.ts", import.meta.url)),
    },
  },
  test: {
    // graphql ships both a CommonJS and an ES module build. Left alone, the test runner loads one
    // copy for our code while Node loads the other for graphql-ws, and graphql refuses to mix the two
    // ("Cannot use GraphQLSchema from another module or realm"). Inlining puts both on the same copy.
    // Production is unaffected: under plain Node everything resolves to the single CommonJS build.
    server: { deps: { inline: ["graphql", "graphql-ws"] } },
  },
});
