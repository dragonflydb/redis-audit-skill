/**
 * Plain-English wording for the health report. For every rule: `name` is what we checked (a question a person would ask), `meaning` is what it means when
 * it finds a problem, and `short` is a few words for the scorecard. The rule's own `summary` still supplies the numbers. A test checks that every rule in the
 * report has all three.
 */
export const PLAIN = {
    "MEM-NEAR-MAX": { name: "Is memory close to its limit?", meaning: "Redis is using almost all the memory it is allowed. When it runs out, it starts deleting keys or refusing writes.", short: "memory is close to its limit" },
    "MEM-EVICTING": { name: "Is Redis deleting keys to make room?", meaning: "Redis is throwing keys away to free memory. That is normal for a cache, but it means the data no longer fits.", short: "keys are being deleted to make room" },
    "MEM-OOM-WRITES": { name: "Are writes being refused because memory is full?", meaning: "Writes are failing because Redis is out of memory.", short: "writes refused, out of memory" },
    "POLICY-MISMATCH": { name: "Does the memory-full setting fit how Redis is used?", meaning: "The setting that decides what to delete when memory is full does not match how this Redis is used. For example, a queue could lose jobs.", short: "memory-full setting does not fit" },
    "TTL-COVERAGE": { name: "Do keys expire?", meaning: "Most keys never expire, so a cache keeps growing until it reaches its limit.", short: "keys never expire" },
    "CACHE-HIT-RATE": { name: "Are reads finding what they ask for?", meaning: "Fewer reads find their key than the target, so the cache is helping less than it should.", short: "hit rate below the target" },
    "MEM-FRAG": { name: "Is memory wasted on fragmentation?", meaning: "Redis is holding noticeably more memory from the system than its data needs.", short: "memory wasted on fragmentation" },
    "MEM-SWAP": { name: "Is the server swapping memory to disk?", meaning: "Part of Redis's memory has been moved to disk, which makes it slow.", short: "server is swapping" },
    "MAXMEM-UNSET": { name: "Is there a memory limit?", meaning: "Redis has no memory limit, so it can grow until the server runs out of memory.", short: "no memory limit set" },
    "EVICT-SAMPLES": { name: "How carefully does Redis choose which keys to delete?", meaning: "When it deletes keys, Redis looks at only a few at random, so it may delete useful ones. Looking at more is more accurate but uses a little more CPU.", short: "deletes keys with little care" },
    "BUF-OMEM": { name: "Are connection buffers using a lot of memory?", meaning: "Connections are holding a lot of memory in their buffers, or some were cut off for using too much.", short: "buffers using a lot of memory" },
    "OVERSIZED": { name: "Is the instance bigger than it needs to be?", meaning: "Memory use has stayed low, so a smaller instance may be enough. Check the busiest CPU and traffic over a longer period before making it smaller.", short: "may be bigger than needed" },
    "CLOUD-MEM": { name: "Was memory close to its limit over the last days?", meaning: "In the history window, memory came close to its limit.", short: "memory near its limit over time" },
    "CLOUD-EVICTIONS": { name: "Were keys deleted for lack of memory over the last days?", meaning: "In the history window, Redis deleted keys to make room.", short: "keys deleted over time" },
    "CPU-MAIN": { name: "Is the CPU that runs commands busy?", meaning: "The CPU that runs commands is close to full. When it is full, every request has to wait its turn.", short: "the command CPU is busy" },
    "THROUGHPUT": { name: "How much traffic is Redis handling?", meaning: "Traffic is close to the most this plan or setup allows.", short: "traffic near its limit" },
    "CLOUD-CPU": { name: "Was the CPU busy over the last days?", meaning: "In the history window, the CPU was close to full at times.", short: "CPU busy over time" },
    "CLOUD-THROUGHPUT": { name: "How much traffic was handled over the last days?", meaning: "In the history window, peak traffic came close to the most this setup can handle.", short: "traffic near its limit over time" },
    "LAT-COMMANDS": { name: "Are slow commands being used?", meaning: "Some commands that get slower as data grows, like KEYS, are running often or taking a long time.", short: "slow commands in use" },
    "LAT-MEAN": { name: "How long does each command take?", meaning: "Commands are taking longer than expected inside the server.", short: "commands are slow" },
    "LAT-SLOWLOG": { name: "Did any command run unusually slowly?", meaning: "At least one command took longer than the slow-command threshold during the sample.", short: "some commands ran very slowly" },
    "LAT-FORK": { name: "Does saving to disk pause Redis?", meaning: "Redis pauses while it starts a background save, and the pause was long.", short: "saving to disk pauses Redis" },
    "EXPIRE-BACKLOG": { name: "Can Redis keep up with expiring keys?", meaning: "Redis could not remove expired keys as fast as they expire, which can cause pauses.", short: "expiring keys pile up" },
    "LUA-RISK": { name: "Are scripts causing problems?", meaning: "Scripts are running in a way that can block other commands or fill the script cache.", short: "scripts may block Redis" },
    "CLOUD-LATENCY": { name: "Were commands slow over the last days?", meaning: "In the history window, commands took longer than expected at times.", short: "slow commands over time" },
    "CONN-NEAR-MAX": { name: "Are connections close to the limit?", meaning: "Almost every allowed connection is in use. New ones will be refused when it runs out.", short: "connections near the limit" },
    "CONN-CHURN": { name: "Do clients keep opening new connections?", meaning: "Clients are opening and closing connections all the time instead of reusing them, which wastes CPU.", short: "clients keep reconnecting" },
    "CLOUD-CONN": { name: "Were connections close to the limit over the last days?", meaning: "In the history window, connections came close to the limit, or some were refused.", short: "connections near the limit over time" },
    "REPL-LAG": { name: "Are replicas keeping up?", meaning: "A replica is behind the primary or has lost its link, so a failover could lose recent writes.", short: "replicas are behind" },
    "CLUSTER-SKEW": { name: "Is the load spread evenly across shards?", meaning: "One shard carries much more traffic or data than the others, and it will fill up first.", short: "shards are uneven" },
    "CROSSSLOT": { name: "Are commands failing because keys sit on different shards?", meaning: "Some commands fail or get redirected because the keys they use live on different shards.", short: "commands span shards" },
    "CLOUD-REPL-LAG": { name: "Did replicas fall behind over the last days?", meaning: "In the history window, replicas fell behind the primary at times.", short: "replicas behind over time" },
    "CLOUD-SKEW": { name: "Was load uneven across shards over the last days?", meaning: "In the history window, one shard carried much more load than the others.", short: "shards uneven over time" },
    "PERSIST-CFG": { name: "Are the save-to-disk settings safe for speed?", meaning: "A setting makes every write wait for the disk, which slows Redis down.", short: "save settings slow writes" },
    "FORK-HEADROOM": { name: "Is there room for a background save?", meaning: "A background save can need extra memory. There may not be enough room, which could crash Redis during a save.", short: "no room for a background save" },
    "CELERY-BROKER": { name: "Is a job queue sharing an instance that can delete keys?", meaning: "Celery's queue keys are stored here and the memory-full setting can delete them, which loses jobs.", short: "job queue can lose jobs" },
    "SIDEKIQ-QUEUES": { name: "Are background jobs piling up or failing?", meaning: "Sidekiq's queues, retries or dead jobs are large or growing, or its keys can be deleted when memory is full, which loses jobs.", short: "background jobs piling up" },
    "HEADROOM": { name: "What runs out first if traffic grows?", meaning: "One resource is already close to its limit, so growth will hit it first.", short: "little room to grow" },
};

/** Rules whose one-line result becomes unreadable after the glossary: say what was seen from the evidence instead. */
export const PLAIN_SAW = {
    "EVICT-SAMPLES": (e) => (e?.maxmemory_samples !== undefined ? `Redis looks at only ${e.maxmemory_samples} random keys when it chooses which one to delete` : undefined),
};

export const SEVERITY_WORD = { high: "High", warn: "Medium", info: "Low", medium: "Medium", low: "Low", none: "None" };

export const CONFIDENCE_WORD = {
    confirmed_now: "measured during this sample",
    snapshot_only: "true of this moment, but may not be typical",
    needs_history: "needs a longer history to be sure",
    history_window: "measured over the history window",
};

/** Jargon in a rule's one-line result, said in plain words. Applied after the numbers are formatted. */
const GLOSSARY = [
    [/(?<![-\w])maxmemory-samples(?![-\w])/g, "the number of keys Redis checks"],
    [/\bO\(N\) hot spots\b/g, "commands that slow down as data grows"],
    [/\bp99\b/g, "the slowest 1% of commands"],
    [/\b1 commands\b/g, "1 command"],
    [/\bslow-log threshold\b/g, "slow-command limit"],
    [/\bslow-log\b/g, "slow-command log"],
    [/\benough RAM for the last save's copy-on-write\b/g, "there is enough memory for a background save"],
    [/\bcopy-on-write\b/g, "the extra memory a save needs"],
    [/(?<![-\w])maxmemory(?![-\w])/g, "its memory limit"],
    [/(?<![-\w])TTLs?(?![-\w])/g, "expiry time"],
    [/(?<![-\w])evicting(?![-\w])/g, "deleting keys"],
    [/(?<![-\w])evicted(?![-\w])/g, "deleted"],
    [/(?<![-\w])evictions(?![-\w])/g, "deletions"],
    [/(?<![-\w])keyspace hits or misses(?![-\w])/g, "reads that found or missed a key"],
    [/(?<![-\w])RSS(?![-\w])/g, "the memory the system gave Redis"],
    [/(?<![-\w])OOM errors(?![-\w])/g, "out-of-memory errors"],
    [/(?<![-\w])keys\/s(?![-\w])/g, "keys a second"],
    [/(?<![-\w])(?:ops|operations)\/s(?![-\w])/g, "commands a second"],
];

/** Numbers read better with commas and no needless decimals, and the wording should be plain. */
export function plainText(text) {
    let out = String(text ?? "")
        .replace(/\b(\d+)\.\d{2,}(?= (?:keys|ops|operations)\/s)/g, "$1")
        .replace(/\b(\d{5,})\b/g, (m) => Number(m).toLocaleString("en-US"));
    for (const [re, to] of GLOSSARY) out = out.replace(re, to);
    return out;
}

/** A caveat can point at another check by its ID ("Read it with CACHE-HIT-RATE"): name that check in words instead, then apply the plain wording. */
export function plainCaveat(text) {
    let out = String(text ?? "");
    for (const [id, p] of Object.entries(PLAIN)) out = out.replace(new RegExp(`(?<![-\\w])${id}(?![-\\w])`, "g"), `the “${p.name}” check`);
    return plainText(out);
}
export const plainNumbers = plainText;
