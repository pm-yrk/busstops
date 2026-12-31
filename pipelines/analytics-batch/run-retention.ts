#!/usr/bin/env node
/**
 * Retention, roll-up and storage inventory.
 *
 * This job is separate from the analytics batch on purpose. Raw expiry outranks every optional
 * analytical workload, so it must not be able to fail because a sampling or aggregation stage
 * did — and it runs in every governor state, including critical.
 *
 * Order is enforced: roll up first, then delete. Deleting first would destroy the only copy of
 * information no upstream feed will serve again.
 */

import { pipelineStore } from "@busstops/pipeline-core/src/runner-store.js";
import { writeFileSync } from "node:fs";
import {
  ArtifactStore,
  RETENTION_CLASSES,
  R2_OPTIONAL_PUBLISH_LIMIT_BYTES,
  positiveNumberFromEnv,
} from "@busstops/pipeline-core";
import { rollUpBuckets, planPruning, type PruneCandidate } from "./src/rollup.js";
import {
  takeInventory,
  projectStorage,
  type StorageClassInventory,
  type StorageInventory,
} from "./src/inventory.js";
import type { SegmentIntervalBucket } from "./src/aggregates.js";
import { INTELLIGENCE_DATASETS } from "./src/publish.js";

const INVENTORY_DATASET = "intelligence/storage-inventory";
const FIFTEEN_MINUTES = 900;
const MAX_ROLLUP_BYTES = 8_000_000;
type AccountInventory = StorageInventory & { scope?: "r2_account" };

async function main(): Promise<number> {
  const now = new Date();
  const dryRun = process.argv.includes("--dry-run");
  const report: Record<string, unknown> = { startedAt: now.toISOString(), dryRun };

  const storeResult = pipelineStore(process.env);
  if (!storeResult.ok) {
    report.outcome = "not_configured";
    report.missing = storeResult.missing;
    console.error(`Artifact storage is not configured. Missing: ${storeResult.missing.join(", ")}`);
    writeReport(report);
    return 0;
  }

  const store = storeResult.store;
  const artifacts = new ArtifactStore(store);

  const accountBytes = await store.accountStorageBytes().catch((error: unknown) => {
    console.warn("R2 account storage could not be measured:", error);
    return null;
  });

  // 1. Roll up before pruning. Metrics or roll-up failures must let mandatory expiry run.
  const fine = await artifacts
    .readCurrent<SegmentIntervalBucket>(INTELLIGENCE_DATASETS.segmentMetrics)
    .catch(() => ({ records: [] as SegmentIntervalBucket[] }));
  const rolled = rollUpBuckets(fine.records, FIFTEEN_MINUTES, now);
  report.rollUp = {
    source: fine.records.length,
    produced: rolled.buckets.length,
    blocked: rolled.blocked,
    notes: rolled.notes,
  };

  if (
    !dryRun &&
    rolled.buckets.length > 0 &&
    accountBytes !== null &&
    accountBytes + MAX_ROLLUP_BYTES + 100_000 <= R2_OPTIONAL_PUBLISH_LIMIT_BYTES
  ) {
    const bytes = rolled.buckets.reduce(
      (size, bucket) => size + Buffer.byteLength(JSON.stringify(bucket)) + 1,
      0,
    );
    if (bytes <= MAX_ROLLUP_BYTES - 4096)
      await artifacts
        .publish({
          dataset: `${INTELLIGENCE_DATASETS.segmentMetrics}-15min`,
          version: now.toISOString(),
          records: rolled.buckets,
          schemaVersion: "1.0.0",
          sources: ["bods"],
          /*
           * Same reason as `intelligence/observations`: this count is how many road segments had
           * traffic to measure, which is a fact about the evening rather than about the read.
           *
           * The default 25% guard exists to stop a half-read upstream replacing a good artifact. It
           * cannot tell that apart from a quiet Wednesday night, and when it fires it throws out of
           * the retention run — which is the run that also prunes, so a refused publish would stop the
           * pruning that keeps this account inside its storage allowance. Found by audit after the
           * 20:04 collection threw on exactly this, 57% down from the afternoon.
           */
          maximumShrinkFraction: 1,
        })
        .catch((error: unknown) => console.warn("Roll-up publication failed:", error));
  }

  // 2. Prune, only what has been rolled up, plus everything with a mandatory expiry.
  const rolledUpKeys = new Set(
    fine.records
      .filter((bucket) => bucket.state === "closed")
      .map((bucket) => `${bucket.segmentId}|${bucket.intervalStart}`),
  );

  if (!store.listDetailed) {
    // Without real sizes and upload times a projection would be a guess dressed as a measurement.
    report.outcome = "inventory_unavailable";
    console.error("The configured object store cannot report object sizes; no pruning attempted.");
    writeReport(report);
    return 1;
  }

  // Keep the retention scan independent of the national timetable's object count.
  const objects = await store.listDetailed("data/intelligence/");
  const candidates: PruneCandidate[] = objects.map((object) => ({
    key: object.key,
    retentionClassKey: retentionClassForKey(object.key),
    timestamp: object.uploadedAt,
    approximateBytes: object.sizeBytes,
  }));

  const plan = planPruning(candidates, now, rolledUpKeys);
  report.pruning = {
    deletions: plan.deletions.length,
    heldForRollUp: plan.heldForRollUp.length,
    mandatoryDeletions: plan.mandatoryDeletions,
    bytesReclaimed: plan.bytesReclaimed,
    notes: plan.notes.slice(0, 20),
  };

  let deleted = 0;
  const deletionFailures: string[] = [];
  for (const candidate of dryRun ? [] : plan.deletions) {
    try {
      await store.delete(candidate.key);
      deleted += 1;
    } catch (error) {
      deletionFailures.push(error instanceof Error ? error.message : String(error));
    }
  }
  report.deleted = deleted;
  report.deletionFailures = deletionFailures.slice(0, 10);

  // 3. Inventory and projection, so quota pressure is visible before it becomes a bill.
  const byClass = new Map<string, StorageClassInventory>();
  for (const object of objects) {
    const key = retentionClassForKey(object.key);
    const existing = byClass.get(key) ?? {
      retentionClassKey: key,
      objectCount: 0,
      bytes: 0,
      oldestTimestamp: null,
      newestTimestamp: null,
    };
    existing.objectCount += 1;
    existing.bytes += object.sizeBytes;
    const timestamp = object.uploadedAt;
    if (existing.oldestTimestamp === null || timestamp < existing.oldestTimestamp) {
      existing.oldestTimestamp = timestamp;
    }
    if (existing.newestTimestamp === null || timestamp > existing.newestTimestamp) {
      existing.newestTimestamp = timestamp;
    }
    byClass.set(key, existing);
  }

  const inventory = takeInventory([...byClass.values()], now);
  if (accountBytes === null) {
    report.outcome = deletionFailures.length > 0 ? "partial" : "inventory_unavailable";
    writeReport(report);
    return deletionFailures.length > 0 ? 1 : 0;
  }
  const accountInventory: AccountInventory = {
    ...inventory,
    // These are pre-prune account metrics. The class breakdown describes this job's own scope.
    totalBytes: accountBytes,
    totalObjects: 0,
    scope: "r2_account",
  };
  const history = await artifacts.readCurrent<AccountInventory>(INVENTORY_DATASET);
  const projection = projectStorage(accountInventory, {
    /*
     * A zero limit is not a limit, it is an instruction to delete everything.
     *
     * `R2_STORAGE_LIMIT_BYTES: ${{ vars.R2_STORAGE_LIMIT_BYTES }}` with the variable unset passes
     * the empty string, `??` does not catch it, and `Number("")` is 0 — so this job believed the
     * allowance was zero bytes, concluded it was infinitely over, and pruned as hard as it could.
     * It deleted all 13 observation versions, 36,114 records, between one batch run at 12:23 and
     * the next at 12:40: the first saw them, the second reported `versionsAvailable: 0`. That is
     * why Pro never accumulated anything even on the days collection worked.
     */
    limitBytes: positiveNumberFromEnv(process.env.R2_STORAGE_LIMIT_BYTES, 10_000_000_000),
    history: history.records.filter((entry) => entry.scope === "r2_account"),
    daysRemainingInPeriod: daysRemainingInMonth(now),
  });

  report.inventory = {
    accountBytes,
    intelligenceBytes: inventory.totalBytes,
    intelligenceObjects: inventory.totalObjects,
    unclassifiedKeys: inventory.unclassifiedKeys,
  };
  report.projection = projection;

  if (!dryRun && accountBytes + MAX_ROLLUP_BYTES + 100_000 <= R2_OPTIONAL_PUBLISH_LIMIT_BYTES) {
    await artifacts.publish({
      dataset: INVENTORY_DATASET,
      version: now.toISOString(),
      // Keep a bounded history: enough to measure growth, not an archive in its own right.
      records: [
        ...history.records.filter((entry) => entry.scope === "r2_account").slice(-29),
        accountInventory,
      ],
      schemaVersion: "1.0.0",
      sources: ["cloudflare_r2"],
      maximumShrinkFraction: 1,
    });
  }

  report.outcome = deletionFailures.length > 0 ? "partial" : "completed";
  console.log(
    (dryRun
      ? `Found ${plan.deletions.length} expired intelligence objects eligible for pruning, `
      : `Prepared ${rolled.buckets.length} roll-up buckets, deleted ${deleted} objects, `) +
      `${(accountBytes / 1e9).toFixed(2)} GB stored across R2 (${(projection.utilization * 100).toFixed(1)}% of limit, state ${projection.state}).`,
  );
  writeReport(report);
  return deletionFailures.length > 0 ? 1 : 0;
}

/**
 * Maps an object key to its retention class. Anything unrecognised is reported as unclassified
 * rather than assigned a default: silently giving unknown data a long retention is how an
 * unbounded archive appears without anyone deciding to create one.
 */
function retentionClassForKey(key: string): string {
  if (key.includes("intelligence/observations")) return "raw_trace";
  if (key.includes("segment-metrics-15min")) return "aggregate_15min";
  if (key.includes("segment-metrics")) return "aggregate_5min";
  if (key.includes("intelligence/incidents")) return "incident_summary";
  if (key.includes("storage-inventory")) return "aggregate_daily";
  return RETENTION_CLASSES.some((c) => key.includes(c.key)) ? key : "unclassified";
}

function daysRemainingInMonth(now: Date): number {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return Math.max(1, (end.getTime() - now.getTime()) / 86_400_000);
}

function writeReport(report: Record<string, unknown>): void {
  report.finishedAt = new Date().toISOString();
  writeFileSync("retention-report.json", JSON.stringify(report, null, 2));
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error("Retention job failed:", error);
    process.exitCode = 1;
  });
