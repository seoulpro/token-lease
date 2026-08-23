import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { TokenLeaseLedger } from "../src/index.js";

const MIB = 1024 * 1024;
const execFileAsync = promisify(execFile);
const script = fileURLToPath(import.meta.url);

const parsePositiveIntegers = (value, fallback, label) => {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = value.split(",").map((item) => Number(item.trim()));
  if (
    parsed.length === 0
    || parsed.some((item) => !Number.isSafeInteger(item) || item <= 0)
  ) {
    throw new TypeError(`${label} must contain positive integers`);
  }
  return parsed;
};

const round = (value) => Math.round(value * 1000) / 1000;
const median = (values) => {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
};

const worker = async (leaseCount) => {
  let nextId = 0;
  const ledger = new TokenLeaseLedger({
    clock: () => 1,
    idFactory: () => `lease-${String(nextId += 1).padStart(8, "0")}`,
    maxLeasesPerBucket: leaseCount,
  });
  await ledger.openBucket({ bucket: "benchmark", limit: leaseCount * 2 });
  globalThis.gc?.();
  const baselineRssBytes = process.memoryUsage().rss;

  const startedAt = performance.now();
  for (let index = 0; index < leaseCount; index += 1) {
    const reserved = await ledger.reserve({
      bucket: "benchmark",
      requestKey: `request-${index}`,
      fingerprint: `operation-${index}`,
      tokens: 1,
    });
    await ledger.commit({
      bucket: "benchmark",
      leaseId: reserved.lease.id,
      actualTokens: 1,
    });
  }
  const durationMs = performance.now() - startedAt;

  const inspectStartedAt = performance.now();
  const snapshot = await ledger.inspect({ bucket: "benchmark" });
  const inspectDurationMs = performance.now() - inspectStartedAt;
  assert.equal(snapshot.leases.length, leaseCount);
  assert.equal(snapshot.usedTokens, leaseCount);
  assert.equal(snapshot.revision, 1 + leaseCount * 2);
  globalThis.gc?.();
  const peakRssBytes = process.resourceUsage().maxRSS * 1024;

  process.stdout.write(JSON.stringify({
    durationMs,
    inspectDurationMs,
    baselineRssBytes,
    peakRssBytes,
    peakRssDeltaBytes: Math.max(0, peakRssBytes - baselineRssBytes),
  }));
};

const runWorker = async (leaseCount) => {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ["--expose-gc", script, "--worker", String(leaseCount)],
    { maxBuffer: MIB },
  );
  if (stderr.trim() !== "") process.stderr.write(stderr);
  return JSON.parse(stdout);
};

const benchmark = async () => {
  const leaseCounts = parsePositiveIntegers(
    process.env.LEASE_COUNTS,
    [100, 250, 500],
    "LEASE_COUNTS",
  );
  const [runs] = parsePositiveIntegers(
    process.env.BENCHMARK_RUNS,
    [3],
    "BENCHMARK_RUNS",
  );
  const cases = [];

  for (const leaseCount of leaseCounts) {
    const samples = [];
    for (let index = 0; index < runs; index += 1) {
      samples.push(await runWorker(leaseCount));
    }
    const durations = samples.map((sample) => sample.durationMs);
    cases.push({
      retainedLeases: leaseCount,
      reserveCommitPairs: leaseCount,
      runs,
      durationMs: {
        median: round(median(durations)),
        min: round(Math.min(...durations)),
        max: round(Math.max(...durations)),
      },
      medianMsPerPair: round(median(durations) / leaseCount),
      inspectDurationMs: {
        median: round(median(samples.map((sample) => sample.inspectDurationMs))),
      },
      peakRssDeltaMiB: {
        median: round(
          median(samples.map((sample) => sample.peakRssDeltaBytes / MIB)),
        ),
      },
    });
  }

  process.stdout.write(`${JSON.stringify({
    benchmark: "in-memory retained lease scaling",
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    cpu: os.cpus()[0]?.model ?? "unknown",
    workerIsolated: true,
    cases,
  }, null, 2)}\n`);
};

if (process.argv[2] === "--worker") {
  const leaseCount = Number(process.argv[3]);
  assert.equal(Number.isSafeInteger(leaseCount) && leaseCount > 0, true);
  await worker(leaseCount);
} else {
  await benchmark();
}
