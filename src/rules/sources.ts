/** Every threshold in the catalog points at one of these. Full notes live in docs/research/. */
export const SRC = {
  infoDocs: "https://redis.io/docs/latest/commands/info/",
  evictionDocs: "https://redis.io/docs/latest/develop/reference/eviction/",
  latencyDocs: "https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/",
  adminDocs: "https://redis.io/docs/latest/operate/oss_and_stack/management/admin/",
  memoryDoctor: "https://raw.githubusercontent.com/redis/redis/unstable/src/object.c",
  latencyDoctor: "https://raw.githubusercontent.com/redis/redis/unstable/src/latency.c",
  serverCron: "https://raw.githubusercontent.com/redis/redis/unstable/src/server.c",
  antiPatterns: "https://redis.io/tutorials/redis-anti-patterns-every-developer-should-avoid/",
  awsMonitor: "https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/CacheMetrics.WhichShouldIMonitor.html",
  awsMetrics: "https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/CacheMetrics.Redis.html",
  awsBlogMonitoring:
    "https://aws.amazon.com/blogs/database/monitoring-best-practices-with-amazon-elasticache-for-redis-using-amazon-cloudwatch/",
  awsMemory: "https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/redis-memory-management.html",
  awsParams: "https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/ParameterGroups.Engine.html",
  awsIdle:
    "https://aws.amazon.com/blogs/aws-cloud-financial-management/announcing-six-new-idle-resource-recommendations-in-aws-compute-optimizer/",
  promAlerts: "https://samber.github.io/awesome-prometheus-alerts/rules/databases/redis/",
  datadog: "https://www.datadoghq.com/blog/how-to-monitor-redis-performance-metrics/",
  gitlabTtl: "https://gitlab.com/gitlab-com/gl-infra/scalability/-/issues/1854",
  slackQueue: "https://slack.engineering/scaling-slacks-job-queue/",
  bullmq: "https://docs.bullmq.io/guide/going-to-production",
  transloadit: "https://transloadit.com/blog/2025/09/us-east-redis-connection-exhaustion-post-mortem/",
  azureMonitor: "https://learn.microsoft.com/en-us/azure/azure-cache-for-redis/monitor-cache-reference",
  gcpMetrics: "https://docs.cloud.google.com/monitoring/api/metrics_gcp_p_z",
  providerMetrics: "https://github.com/dragonflydb/dfly/blob/main/docs/research/provider-metrics.md",
  azureServerLoad: "https://learn.microsoft.com/en-us/azure/azure-cache-for-redis/cache-best-practices-server-load",
} as const;
