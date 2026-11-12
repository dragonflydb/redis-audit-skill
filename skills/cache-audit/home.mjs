import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
function findSnapshots(dir) {
    let names = [];
    try {
        names = readdirSync(dir).filter((n) => /^cache-audit-snapshot-.*\.json$/.test(n));
    }
    catch {
        return [];
    }
    return names
        .map((file) => ({ file, modified: statSync(join(dir, file)).mtime.toISOString() }))
        .sort((a, b) => b.modified.localeCompare(a.modified));
}
export function homeView(cwd) {
    const snaps = findSnapshots(cwd);
    const out = {};
    if (snaps.length === 0) {
        out.snapshots = "0 snapshots in this directory";
        out.help = [
            "Run `cache-audit doctor --help` to collect a read-only snapshot of a running instance",
            "Run `cache-audit instructions` for the full audit instructions an agent follows (code review, snapshot, Dragonfly check)",
        ];
    }
    else {
        out.snapshots = snaps.slice(0, 5);
        out.count = `${Math.min(5, snaps.length)} of ${snaps.length} total`;
        out.help = [
            `Run \`cache-audit doctor view ${snaps[0].file}\` to see the findings`,
            "Run `cache-audit doctor --help` to collect a new snapshot",
        ];
    }
    return out;
}
