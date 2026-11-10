// Seeds an AWS emulator (moto) with 14 days of hourly ElastiCache metrics. Test helper only.
import { CloudWatchClient, PutMetricDataCommand } from "@aws-sdk/client-cloudwatch";
const [endpoint, clusterId, profile] = process.argv.slice(2);
const cw = new CloudWatchClient({ region: "us-east-1", endpoint, credentials: { accessKeyId: "test", secretAccessKey: "test" } });
const PROFILES = {
  // low everything: a candidate for a smaller node
  oversized: { ProcessedCommands: [12000, 36000], GetTypeCmds: [9600, 28800], SetTypeCmds: [2400, 7200], NetworkBytesIn: [1.8e6, 5.4e6], NetworkBytesOut: [7.2e6, 21.6e6], SuccessfulReadRequestLatency: [40, 90], SuccessfulWriteRequestLatency: [60, 130], EngineCPUUtilization: [3, 8], CPUUtilization: [2, 6], DatabaseMemoryUsagePercentage: [9, 12], DatabaseMemoryUsageCountedForEvictPercentage: [9, 12], BytesUsedForCache: [1.2e9, 1.7e9], Evictions: [0, 0], CurrConnections: [30, 55], NewConnections: [0, 4], CacheHitRate: [92, 97], SwapUsage: [0, 0], FreeableMemory: [11e9, 12e9], TrafficManagementActive: [0, 0], NetworkBandwidthInAllowanceExceeded: [0, 0], NetworkBandwidthOutAllowanceExceeded: [0, 0], NetworkPacketsPerSecondAllowanceExceeded: [0, 0], NetworkConntrackAllowanceExceeded: [0, 0], NetworkBaselineUsageInPercentage: [1, 3], NetworkBaselineUsageOutPercentage: [1, 4] },
  // full, evicting, throttled
  pressured: { ProcessedCommands: [2.4e6, 5.4e6], GetTypeCmds: [1.9e6, 4.3e6], SetTypeCmds: [0.5e6, 1.1e6], NetworkBytesIn: [3.6e8, 8.1e8], NetworkBytesOut: [1.44e9, 3.24e9], SuccessfulReadRequestLatency: [300, 1400], SuccessfulWriteRequestLatency: [400, 1800], EngineCPUUtilization: [40, 93], CPUUtilization: [30, 70], DatabaseMemoryUsagePercentage: [88, 99], DatabaseMemoryUsageCountedForEvictPercentage: [88, 99], BytesUsedForCache: [12e9, 13.9e9], Evictions: [200, 5000], CurrConnections: [800, 1500], NewConnections: [5, 200], CacheHitRate: [60, 80], SwapUsage: [0, 0], FreeableMemory: [0.4e9, 1e9], TrafficManagementActive: [0, 1], NetworkBandwidthInAllowanceExceeded: [0, 900], NetworkBandwidthOutAllowanceExceeded: [0, 1200], NetworkPacketsPerSecondAllowanceExceeded: [0, 10], NetworkConntrackAllowanceExceeded: [0, 0], NetworkBaselineUsageInPercentage: [60, 130], NetworkBaselineUsageOutPercentage: [70, 140] },
}[profile ?? "oversized"];
const COUNTS = new Set(["ProcessedCommands", "GetTypeCmds", "SetTypeCmds", "NetworkBytesIn", "NetworkBytesOut"]);
const now = Date.now(); const hours = 14 * 24;
const data = [];
for (let h = hours; h >= 1; h--) {
  const t = new Date(Math.floor((now - h * 3600e3) / 3600e3) * 3600e3);
  for (const [name, [lo, hi]] of Object.entries(PROFILES)) {
    // deterministic daily wave between lo and hi
    const w = (Math.sin((h / 24) * 2 * Math.PI) + 1) / 2;
    const v = lo + (hi - lo) * w;
    // counts arrive once a minute: an hour is 60 samples of v, so its Sum is 60 * v and its Maximum is v
    const body = COUNTS.has(name) ? { StatisticValues: { SampleCount: 60, Sum: 60 * v, Minimum: v, Maximum: v } } : { Value: v };
    data.push({ MetricName: name, Timestamp: t, ...body, Dimensions: [{ Name: "CacheClusterId", Value: clusterId }, { Name: "CacheNodeId", Value: "0001" }] });
  }
}
for (let i = 0; i < data.length; i += 150) await cw.send(new PutMetricDataCommand({ Namespace: "AWS/ElastiCache", MetricData: data.slice(i, i + 150) }));
console.log("seeded", data.length, "points for", clusterId, profile ?? "oversized");
