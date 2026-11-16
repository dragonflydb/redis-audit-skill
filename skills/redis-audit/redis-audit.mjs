#!/usr/bin/env node
// Entry point. Run it with: node skills/redis-audit/redis-audit.mjs <command>   (needs Node 22 or newer, nothing else)
// A bare --version is answered without loading the rest of the code.
import { VERSION } from "./version.mjs";

const argv = process.argv.slice(2);
if (argv.length === 1 && ["-v", "-V", "--version"].includes(argv[0])) {
  process.stdout.write(`${VERSION}\n`);
} else {
  const { main } = await import("./cli.mjs");
  await main();
}
