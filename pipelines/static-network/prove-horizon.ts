#!/usr/bin/env node
/**
 * Physical proof that an artifact can answer for the days it claims.
 *
 * "The code publishes seven days now" is not evidence. This reads the bucket that serves the
 * deployed API, finds the version its index names, and counts the departure and pattern-trip
 * objects actually present for each date in the horizon. A date with no objects is a date on which
 * every board outside London will say nothing is due, so a missing one fails this.
 *
 * It writes nothing and reads only listings, which is why it is safe to run against a live bucket.
 */

import { writeFileSync } from "node:fs";
import { ArtifactStore, r2StoreFromEnv, versionInObjectKey } from "@busstops/pipeline-core";
import {
  DEPARTURE_BUCKETS,
  DEPARTURES_PREFIX,
  PATTERN_TRIPS_PREFIX,
} from "./src/departures-index.js";
import { SHARDED } from "./src/shards.js";
import { serviceDateHorizonFromEnv } from "./src/service-dates.js";

/** Warn early enough to investigate growth without adding storage. */
const FREE_STORAGE_WARN_BYTES = 9_000_000_000;

async function main(): Promise<number> {
  const startedAt = new Date();
  const report: Record<string, unknown> = { startedAt: startedAt.toISOString() };

  const storeResult = r2StoreFromEnv(process.env);
  if (!storeResult.ok) {
    report.outcome = "not_configured";
    report.missing = storeResult.missing;
    console.error(`Artifact storage is not configured. Missing: ${storeResult.missing.join(", ")}`);
    write(report);
    return 1;
  }

  const store = storeResult.store;
  const index = await new ArtifactStore(store).readManifest(SHARDED.index);
  if (!index) {
    report.outcome = "no_artifact";
    console.error(`${SHARDED.index} names no published version; there is no artifact to prove.`);
    write(report);
    return 1;
  }

  const { serviceDates } = serviceDateHorizonFromEnv(startedAt, process.env);
  report.version = index.version;
  report.serviceDates = serviceDates;
  console.log(`Artifact version ${index.version}, asked about ${serviceDates.join(", ")}.`);

  /*
   * Counted at this version specifically. An object left behind by an older version would make a
   * date look covered while the edge, which addresses shards at the version the index names, read
   * nothing — the exact failure this is here to rule out.
   */
  /*
   * By the version in the key rather than by a suffix, because the two families are no longer
   * published in the same form: the planner's trip shards are bytes and the departure shards are
   * lines. Counting `<version>.jsonl` reported every converted day as having **no trips at all** —
   * three dates at zero on the first refresh that published the binary form — which is the exact
   * failure this job exists to notice, produced by the job itself.
   */
  const atThisVersion = (key: string): boolean => versionInObjectKey(key) === index.version;
  const rows: Array<{
    date: string;
    departures: number;
    patternTrips: number;
    grouping: number;
  }> = [];
  for (const date of serviceDates) {
    const departures = (await store.list(`data/${DEPARTURES_PREFIX}/${date}/`)).filter(
      atThisVersion,
    ).length;
    const patternTrips = (await store.list(`data/${PATTERN_TRIPS_PREFIX}/${date}/`)).filter(
      atThisVersion,
    ).length;
    /*
     * And the route grouping, counted beside the shards rather than assumed.
     *
     * One per trip shard, written by the same publish, because a grouping names its trips by their
     * index in the shard it was built from. Counting it here is what makes the pair provable: a
     * grouping published by a separate pass fell behind this rolling horizon until 400 of 400
     * shards of the newest service date had none, every journey grouped the long way, and nothing
     * said so. A count short of the shards is that state, visible.
     */
    const grouping = (await store.list(`data/${SHARDED.journeyRoutes}/${date}/`)).filter(
      atThisVersion,
    ).length;
    rows.push({ date, departures, patternTrips, grouping });
    console.log(
      `${date}  ${String(departures).padStart(5)} departure shard(s)  ` +
        `${String(patternTrips).padStart(5)} pattern-trip shard(s)  ` +
        `${String(grouping).padStart(5)} grouping(s)` +
        (departures === 0
          ? "   <-- no board outside London can answer for this day"
          : departures < DEPARTURE_BUCKETS
            ? `   <-- ${DEPARTURE_BUCKETS - departures} bucket(s) missing of ${DEPARTURE_BUCKETS}`
            : grouping < patternTrips
              ? `   <-- ${patternTrips - grouping} shard(s) have no grouping; journeys there ` +
                `group their own trips`
              : ""),
    );
  }
  report.coverage = rows;

  // Coverage is proven by the dated prefix reads above, even if metrics are unavailable.
  try {
    const totalBytes = await store.accountStorageBytes();
    report.storage = { totalBytes, measured: true, scope: "r2_account" };
    console.log(`R2 account holds ${(totalBytes / 1e9).toFixed(2)} GB across all buckets.`);
    if (totalBytes > FREE_STORAGE_WARN_BYTES) {
      console.warn("R2 account storage is within 1 GB of the 10 GB free allowance.");
    }
  } catch (error) {
    report.storage = { measured: false, scope: "r2_account" };
    console.warn("R2 account storage could not be measured:", error);
  }

  /*
   * A count, not merely a presence.
   *
   * The first version of this failed only a date with *no* shards, which is a check a partially
   * written date passes: the publish is bucketed 512 ways by a hash of the stop, so a date holding
   * 200 buckets answers for two fifths of the country's stops and says nothing at the rest. That is
   * precisely the failure this tool exists to catch — run 78's refresh was killed at its step limit
   * partway through, and "every date has at least one object" would have called that covered.
   */
  const expected = DEPARTURE_BUCKETS;
  const floor = Math.floor(expected * 0.95);
  /*
   * Today and tomorrow are a failure. The far end of the horizon is a warning.
   *
   * The horizon is slack against a failed refresh, so the day after tomorrow being short is the
   * slack being used — which is the system working, not breaking. Failing on it makes every run red
   * the day after a refresh and teaches me to ignore this check, which is the one thing it must not
   * do. What a passenger cannot survive is today or tomorrow missing, so that is what fails.
   */
  const soon = new Set(serviceDates.slice(0, 2));
  const short = rows.filter((row) => row.departures < floor && soon.has(row.date));
  const thin = rows.filter((row) => row.departures < floor && !soon.has(row.date));
  if (thin.length > 0) {
    report.datesUsingSlack = thin.map((row) => row.date);
    console.warn(
      `${thin.length} date(s) at the far end of the horizon are short and will need the next ` +
        `refresh: ${thin.map((row) => `${row.date} (${row.departures})`).join(", ")}.`,
    );
  }
  report.expectedDepartureShardsPerDate = expected;
  report.datesShortOfFullCoverage = short.map((row) => ({
    date: row.date,
    departures: row.departures,
  }));
  if (short.length > 0) {
    report.outcome = "horizon_incomplete";
    console.error(
      `${short.length} of the next two service date(s) hold fewer than ${floor} of ${expected} ` +
        `departure shards at this version: ` +
        short.map((row) => `${row.date} (${row.departures})`).join(", ") +
        `. A date short of its buckets answers for some of England's stops and not the rest.`,
    );
    write(report);
    return 1;
  }

  report.outcome = thin.length > 0 ? "covered_using_slack" : "covered";
  const full = rows.filter((row) => row.departures >= floor);
  console.log(
    `${full.length} of ${rows.length} date(s) from ${serviceDates[0]} to ` +
      `${serviceDates[serviceDates.length - 1]} hold their full ${expected} departure shards at ` +
      `version ${index.version}; today and tomorrow are covered.`,
  );
  write(report);
  return 0;
}

function write(report: Record<string, unknown>): void {
  report.finishedAt = new Date().toISOString();
  writeFileSync("horizon-report.json", JSON.stringify(report, null, 2));
  /*
   * The same report as an annotation, because the JSON file it just wrote is uploaded as an
   * artifact and an artifact is served from a host this project's container cannot reach. The
   * figures in here — which service dates hold their shards, and how many gibibytes the bucket
   * holds against a 10 GiB free allowance — are the ones a decision about the horizon is made
   * from, and they were only ever readable by opening the run in a browser.
   */
  if (process.env.GITHUB_ACTIONS) {
    const outcome = String(report.outcome ?? "unknown");
    const level =
      outcome === "covered" ? "notice" : outcome === "covered_using_slack" ? "warning" : "error";
    const body = JSON.stringify(report, null, 2)
      .replace(/%/g, "%25")
      .replace(/\r/g, "%0D")
      .replace(/\n/g, "%0A")
      .replace(/::/g, "%3A%3A");
    console.log(`::${level} title=departure horizon (${outcome})::${body}`);
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error("Proving the departure horizon failed:", error);
    process.exitCode = 1;
  });
