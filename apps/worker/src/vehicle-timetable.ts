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

const MAX_SCAN_CHARS = 128 * 1024;
const MAX_SHARD_BYTES = 2 * 1024 * 1024;

/** Read one bounded shard only when the vehicle identifies the trip and its scheduled start. */
export async function vehicleTimetable(
  bucket: R2BucketLike,
  version: string,
  trip: { ref?: string; serviceDate: string; originAimedAt: string; originMatches?: boolean },
  pattern: { id: string; firstStop: Coordinate; length: number },
): Promise<readonly number[] | null> {
  const start = Date.parse(trip.originAimedAt) / 1000;
  if (!Number.isInteger(start) || !Number.isFinite(Date.parse(trip.serviceDate))) return null;
  const dataset = patternTripsDataset(
    trip.serviceDate,
    tileIdFor(pattern.firstStop, TRIP_TILE_DEGREES),
    tripWindowFor(start, trip.serviceDate),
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
    for (let i = 0; i < shard.tripCount; i += 1) {
      if (shard.firstDeparture(i) !== start || shard.callsIn(i) !== pattern.length) continue;
      if (shard.patternId(shard.patternOf(i)) !== pattern.id) continue;
      const exact = trip.ref !== undefined && shard.tripId(i) === trip.ref;
      if (!exact && !trip.originMatches) continue;
      const times = Array.from({ length: pattern.length }, (_, at) => shard.arrival(i, at));
      if (exact) return times;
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
      if (row.t[0] !== start || row.t.length !== pattern.length) return;
      const times = row.a ?? row.t;
      if (
        times.length !== pattern.length ||
        !times.every((seconds) => Number.isInteger(seconds) && Math.abs(seconds - start) < 86_400)
      )
        return;
      if (row.j === trip.ref) {
        result = times;
        return "stop";
      }
      if (trip.originMatches) remember(times);
    },
    { key },
  );
  return result ?? (ambiguous || scanned > MAX_SCAN_CHARS ? null : originMatch);
}
