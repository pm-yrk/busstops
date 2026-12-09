import { expect, it, vi } from "vitest";
import { objectKeyForBytes, tileIdFor } from "@busstops/pipeline-core";
import {
  encodePatternTripShard,
  patternTripsDataset,
  TRIP_TILE_DEGREES,
  tripWindowFor,
} from "@busstops/pipeline-static-network";
import { vehicleTimetable } from "./vehicle-timetable.js";

it("reads the published binary timetable and uses the exact pattern, trip and origin time", async () => {
  const pattern = { id: "pattern-A", firstStop: { lat: 53.8, lon: -1.55 }, length: 2 };
  const trip = { ref: "trip-A", serviceDate: "2026-12-09", originAimedAt: "2026-12-09T09:00:00Z" };
  const start = Date.parse(trip.originAimedAt) / 1000;
  const dataset = patternTripsDataset(
    trip.serviceDate,
    tileIdFor(pattern.firstStop, TRIP_TILE_DEGREES),
    tripWindowFor(start, trip.serviceDate),
  );
  const { bytes } = encodePatternTripShard([
    { p: pattern.id, j: "another-trip", t: [start, start + 600] },
    { p: "another-pattern", j: trip.ref, t: [start, start + 900] },
    { p: pattern.id, j: trip.ref, t: [start, start + 500], a: [start, start + 480] },
  ]);
  const data = Uint8Array.from(bytes).buffer;
  const bucket = {
    get: vi.fn(async () => ({ arrayBuffer: async () => data, text: async () => "" })),
    list: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  };
  await expect(vehicleTimetable(bucket, "v1", trip, pattern)).resolves.toEqual([
    start,
    start + 480,
  ]);
  expect(bucket.get.mock.calls).toEqual([
    [objectKeyForBytes(dataset, "v1"), { range: { offset: 0, length: 2 * 1024 * 1024 + 1 } }],
  ]);
  await expect(
    vehicleTimetable(bucket, "v1", { ...trip, ref: "missing-trip" }, pattern),
  ).resolves.toBeNull();
  // Different IDs with different timings at the same origin and start are ambiguous.
  await expect(
    vehicleTimetable(bucket, "v1", { ...trip, ref: "missing-trip", originMatches: true }, pattern),
  ).resolves.toBeNull();

  const unique = encodePatternTripShard([
    { p: pattern.id, j: "published-other-id", t: [start, start + 500] },
  ]).bytes;
  bucket.get.mockResolvedValue({
    arrayBuffer: async () => Uint8Array.from(unique).buffer,
    text: async () => "",
  });
  await expect(
    vehicleTimetable(bucket, "v1", { ...trip, ref: "missing-trip", originMatches: true }, pattern),
  ).resolves.toEqual([start, start + 500]);
});
