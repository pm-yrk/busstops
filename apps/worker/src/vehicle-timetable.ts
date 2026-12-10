import type { LiveVehicleCall } from "@busstops/adapters";
import type { Coordinate } from "@busstops/contracts";
import { objectKeyFor, objectKeyForBytes, tileIdFor } from "@busstops/pipeline-core";
import {
  PatternTripShard,
  patternTripsDataset,
  TRIP_TILE_DEGREES,
  tripWindowFor,
  type PatternTripRow,
} from "@busstops/pipeline-static-network";
import { streamLines } from "./stream-lines.js";
import { R2BindingStore, type R2BucketLike } from "./env.js";

/** A feed can repeat the monitored call in its onward calls. Keep each agreed time. */
export function confirmedVehicleCall(
  calls: readonly LiveVehicleCall[],
  atcoCode: string,
): { scheduledAt: string | null; expectedAt: string | null } {
  const match = atcoCode.toUpperCase();
  const scheduled = new Set<string>();
  const expected = new Set<string>();
  for (const call of calls) {
    if (call.atcoCode.toUpperCase() !== match) continue;
    if (call.scheduledAt) scheduled.add(call.scheduledAt);
    if (call.expectedAt) expected.add(call.expectedAt);
  }
  return {
    scheduledAt: scheduled.size === 1 ? scheduled.values().next().value! : null,
    expectedAt: expected.size === 1 ? expected.values().next().value! : null,
  };
}

const MAX_SCAN_CHARS = 128 * 1024;
const MAX_SHARD_BYTES = 2 * 1024 * 1024;

/** Read one bounded timetable shard for a vehicle matched to a route pattern. */
export async function vehicleTimetable(
  bucket: R2BucketLike,
  version: string,
  trip: {
    ref?: string;
    serviceDate: string;
    originAimedAt?: string;
    originMatches?: boolean;
    observedAtMs?: number;
  },
  pattern: { id: string; firstStop: Coordinate; length: number },
): Promise<readonly number[] | null> {
  const scheduledStart = Date.parse(trip.originAimedAt ?? "") / 1000;
  const hasScheduledStart = Number.isInteger(scheduledStart);
  const observed = Math.floor((trip.observedAtMs ?? Number.NaN) / 1000);
  const anchor = hasScheduledStart ? scheduledStart : observed;
  if (!Number.isInteger(anchor) || !Number.isFinite(Date.parse(trip.serviceDate))) return null;
  if (!hasScheduledStart && !trip.ref) return null;
  const plausible = (first: number, last: number) =>
    hasScheduledStart
      ? first === scheduledStart
      : observed >= first - 1800 && observed <= last + 5400;
  const dataset = patternTripsDataset(
    trip.serviceDate,
    tileIdFor(pattern.firstStop, TRIP_TILE_DEGREES),
    tripWindowFor(anchor, trip.serviceDate),
  );
  let originMatch: readonly number[] | null = null;
  let ambiguous = false;
  const remember = (times: readonly number[]) => {
    if (originMatch && times.some((time, at) => time !== originMatch?.[at])) ambiguous = true;
    else originMatch = times;
  };

  const binary = await bucket.get(objectKeyForBytes(dataset, version), {
    range: { offset: 0, length: MAX_SHARD_BYTES + 1 },
  });
  if (binary?.arrayBuffer) {
    const bytes = await binary.arrayBuffer();
    if (bytes.byteLength > MAX_SHARD_BYTES) return null;
    const shard = new PatternTripShard(bytes);
    let patternIndex = 0;
    while (patternIndex < shard.patternCount && shard.patternId(patternIndex) !== pattern.id) {
      patternIndex += 1;
    }
    if (patternIndex === shard.patternCount) return null;
    for (let i = 0; i < shard.tripCount; i += 1) {
      if (shard.patternOf(i) !== patternIndex || shard.callsIn(i) !== pattern.length) continue;
      if (!plausible(shard.firstDeparture(i), shard.lastDeparture(i))) continue;
      const exact = trip.ref !== undefined && shard.tripId(i) === trip.ref;
      if (!exact && !(hasScheduledStart && trip.originMatches)) continue;
      const times = Array.from({ length: pattern.length }, (_, at) => shard.arrival(i, at));
      if (exact && hasScheduledStart) return times;
      remember(times);
    }
    return ambiguous ? null : originMatch;
  }

  const key = objectKeyFor(dataset, version);
  const body = await new R2BindingStore(bucket).getStream(key);
  if (!body) return null;

  // The publisher emits p then j. Check the identity before parsing a trip.
  const prefix = `{"p":${JSON.stringify(pattern.id)},"j":`;
  let scanned = 0;
  let result: readonly number[] | null = null;
  await streamLines(
    body,
    (buffer, from, to) => {
      scanned += to - from + 1;
      if (scanned > MAX_SCAN_CHARS) return "stop";
      if (!buffer.startsWith(prefix, from)) return;
      const row = JSON.parse(buffer.slice(from, to)) as PatternTripRow;
      if (row.t.length !== pattern.length || !plausible(row.t[0]!, row.t.at(-1)!)) return;
      const times = row.a ?? row.t;
      if (
        times.length !== pattern.length ||
        !times.every((seconds) => Number.isInteger(seconds) && Math.abs(seconds - anchor) < 86_400)
      )
        return;
      if (row.j === trip.ref) {
        if (hasScheduledStart) {
          result = times;
          return "stop";
        }
        remember(times);
      } else if (hasScheduledStart && trip.originMatches) {
        remember(times);
      }
    },
    { key },
  );
  return result ?? (ambiguous || scanned > MAX_SCAN_CHARS ? null : originMatch);
}
