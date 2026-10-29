import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export interface SnapshotFile {
  file: string;
  modified: string;
}

export function findSnapshots(dir: string): SnapshotFile[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => /^dfly-snapshot-.*\.json$/.test(n));
  } catch {
    return [];
  }
  return names
    .map((file) => ({ file, modified: statSync(join(dir, file)).mtime.toISOString() }))
    .sort((a, b) => b.modified.localeCompare(a.modified));
}

export function homeView(cwd: string): Record<string, unknown> {
  const snaps = findSnapshots(cwd);
  const out: Record<string, unknown> = {};
  if (snaps.length === 0) {
    out.snapshots = "0 snapshots in this directory";
    out.help = [
      "Run `dfly doctor --help` to see how to collect a read-only snapshot",
      "Run `dfly skills show cache-code-review --refs` to read the code-review instructions, or `dfly skills install --help` to add them to your agent harness",
    ];
  } else {
    out.snapshots = snaps.slice(0, 5);
    out.count = `${Math.min(5, snaps.length)} of ${snaps.length} total`;
    out.help = [
      `Run \`dfly doctor view ${snaps[0].file}\` to see the findings`,
      "Run `dfly doctor --help` to collect a new snapshot",
    ];
  }
  return out;
}
