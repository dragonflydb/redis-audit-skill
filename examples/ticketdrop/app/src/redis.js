const Redis = require("ioredis");

function getClient() {
  return new Redis(process.env.REDIS_URL || "redis://localhost:6379/1", {
    maxRetriesPerRequest: null,
  });
}

module.exports = { getClient };
