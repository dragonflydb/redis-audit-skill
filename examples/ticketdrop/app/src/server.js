const http = require("http");
const { getClient } = require("./redis");

// Atomic purchase: rate limit per IP, check the blocklist, decrement stock, count a sale.
const PURCHASE_LUA = `
local sold = redis.call('INCR', KEYS[1])
if sold == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
if redis.call('GET', 'blocklist:' .. ARGV[2]) then return -1 end
local left = redis.call('DECR', KEYS[2])
if left < 0 then redis.call('INCR', KEYS[2]) return -2 end
redis.call('ZINCRBY', KEYS[3], 1, ARGV[3])
return left
`;

const send = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

async function loadEventFromDb(id) {
  return { id, name: `Event ${id}`, venue: "Arena", price: 120 }; // stand-in for a SQL query
}

const routes = {
  // Event page cache.
  async event(id, res) {
    const r = getClient();
    const key = `cache:event:${id}`;
    const hit = await r.get(key);
    if (hit) return send(res, 200, JSON.parse(hit));
    const ev = await loadEventFromDb(id);
    await r.set(key, JSON.stringify(ev));
    send(res, 200, ev);
  },

  // Cart view.
  async cart(userId, res) {
    const r = getClient();
    const ids = await r.smembers(`cart:${userId}`);
    const items = [];
    for (const id of ids) items.push(await r.get(`cache:event:${id}`));
    send(res, 200, items.filter(Boolean).map((i) => JSON.parse(i)));
  },

  async purchase(eventId, ip, user, res) {
    const r = getClient();
    r.defineCommand("purchase", { numberOfKeys: 3, lua: PURCHASE_LUA });
    const left = await r.purchase(`rl:${ip}`, `stock:${eventId}`, `leaderboard:${eventId}`, 60, ip, user);
    if (left >= 0) await r.xadd("orders", "*", "event", eventId, "user", user);
    send(res, left >= 0 ? 200 : 409, { left });
  },

  async leaderboard(eventId, res) {
    const r = getClient();
    send(res, 200, await r.zrevrange(`leaderboard:${eventId}`, 0, 9, "WITHSCORES"));
  },

  // Ops route: session count and diagnostics.
  async admin(res) {
    const r = getClient();
    const keys = await r.keys("session:*");
    const freq = keys.length ? await r.call("OBJECT", "FREQ", keys[0]) : null;
    const lat = await r.call("LATENCY", "DOCTOR");
    send(res, 200, { sessions: keys.length, freq, lat });
  },
};

http
  .createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    const [, a, b] = u.pathname.split("/");
    try {
      if (a === "event") return await routes.event(b, res);
      if (a === "cart") return await routes.cart(b, res);
      if (a === "purchase" && req.method === "POST")
        return await routes.purchase(b, req.socket.remoteAddress, u.searchParams.get("user") || "anon", res);
      if (a === "leaderboard") return await routes.leaderboard(b, res);
      if (a === "admin") return await routes.admin(res);
      send(res, 404, { error: "not found" });
    } catch (e) {
      send(res, 500, { error: String(e.message) });
    }
  })
  .listen(3000, () => console.log("ticketdrop on :3000"));
