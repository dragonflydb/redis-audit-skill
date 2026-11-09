const { getClient } = require("./redis");

// Order worker on a Redis Stream consumer group.
async function main() {
  const r = getClient();
  try { await r.xgroup("CREATE", "orders", "fulfil", "$", "MKSTREAM"); } catch {}
  for (;;) {
    const res = await r.xreadgroup("GROUP", "fulfil", "w1", "COUNT", 100, "BLOCK", 5000, "STREAMS", "orders", ">");
    if (!res) continue;
    for (const [, entries] of res) for (const [id] of entries) await r.xack("orders", "fulfil", id);
  }
}
main();
