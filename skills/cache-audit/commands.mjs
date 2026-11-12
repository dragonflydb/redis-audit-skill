/** Which commands read and which write, for the read/write mix. Commands not listed (EVAL, MULTI, PING...) count as neither. */
export const READ_CMDS = [
    "get", "mget", "getex", "strlen", "hget", "hmget", "hgetall", "hexists", "hlen", "lrange", "lindex", "llen", "smembers", "sismember", "scard",
    "zrange", "zrevrange", "zrangebyscore", "zrevrangebyscore", "zscore", "zrank", "zcard", "exists", "ttl", "pttl", "type", "xrange", "xrevrange", "xread", "xreadgroup", "xlen",
];
export const WRITE_CMDS = [
    "set", "setex", "psetex", "setnx", "mset", "append", "getset", "getdel", "incr", "incrby", "incrbyfloat", "decr", "decrby", "hset", "hmset", "hsetnx",
    "hincrby", "hdel", "lpush", "rpush", "lpop", "rpop", "lrem", "ltrim", "sadd", "srem", "spop", "zadd", "zincrby", "zrem", "xadd", "xack", "xtrim", "expire", "pexpire", "del", "unlink",
];
