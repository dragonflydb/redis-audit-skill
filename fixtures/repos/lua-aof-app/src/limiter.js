const Redis = require("ioredis");
const redis = new Redis(process.env.REDIS_URL);

// Reads a key that is not passed in KEYS[]: Dragonfly forbids undeclared keys by default.
const script = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
local blocked = redis.call('GET', 'blocklist:' .. ARGV[2])
if blocked then return -1 end
return count
`;

redis.defineCommand("rateLimit", { numberOfKeys: 1, lua: script });

module.exports = (key, ttl, ip) => redis.rateLimit(key, ttl, ip);
