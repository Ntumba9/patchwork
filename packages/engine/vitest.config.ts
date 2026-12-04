import { defineConfig } from "vitest/config";

// Most tests build fixture git repositories and run the analyser, which takes several seconds on a small CI runner.
export default defineConfig({
  test: { testTimeout: 60000, hookTimeout: 60000 },
});
