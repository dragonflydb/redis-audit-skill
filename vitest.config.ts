import { defineConfig } from "vitest/config";

// Many tests start the built CLI as a child process. Under a parallel run (or a busy CI machine) a few of them pass 5 s
// without anything being wrong, so the default timeout made the suite fail at random.
export default defineConfig({ test: { testTimeout: 30_000, hookTimeout: 30_000 } });
