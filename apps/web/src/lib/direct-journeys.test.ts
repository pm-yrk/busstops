import { afterEach, expect, it, vi } from "vitest";
import type { DirectJourneyCalls, SearchResponse } from "@busstops/contracts";
import { apiClient } from "./api.js";
import { planDirectJourney } from "./direct-journeys.js";

const from = { label: "Start", lat: 53.8, lon: -1.55 };
const to = { label: "Finish", lat: 53.82, lon: -1.56 };
const now = new Date("2026-12-10T12:00:00Z");
const start = now.getTime() / 1000;
const trip = { pattern: "pattern", trip: "2026-12-10:trip", route: "52", destination: "Centre" };

function nearby(point: typeof from, atcoCode: string): SearchResponse {
  return {
    meta: {} as SearchResponse["meta"],
    data: {
      results: [
        {
          kind: "stop",
          title: point.label,
          id: atcoCode,
          atcoCode,
          coordinate: point,
          distanceMetres: 80,
        },
      ],
    },
  };
}

function mockBoards(destination: DirectJourneyCalls) {
  vi.spyOn(apiClient, "nearby")
    .mockResolvedValueOnce(nearby(from, "3201START"))
    .mockResolvedValueOnce(nearby(to, "3201FINISH"));
  return vi
    .spyOn(apiClient, "directJourneyCalls")
    .mockResolvedValueOnce({ calls: [{ ...trip, time: start + 300 }], complete: true })
    .mockResolvedValueOnce(destination);
}

afterEach(() => vi.restoreAllMocks());

it("connects two ordered calls of the same dated trip with estimated walks", async () => {
  const calls = mockBoards({ calls: [{ ...trip, time: start + 900 }], complete: true });
  const result = await planDirectJourney(from, to, now);
  expect(result.data.options[0]?.legs.map((leg) => leg.mode)).toEqual(["walk", "bus", "walk"]);
  expect(result.data.options[0]?.legs[1]).toMatchObject({
    routeName: "52",
    departAtExpected: "2026-12-10T12:05:00.000Z",
    arriveAtExpected: "2026-12-10T12:15:00.000Z",
  });
  expect(calls).toHaveBeenCalledTimes(2);
});

it("does not join different trips or ambiguous repeat visits, and reports incomplete reads", async () => {
  mockBoards({
    calls: [
      { ...trip, trip: "2026-12-11:trip", time: start + 800 },
      { ...trip, time: start + 850 },
      { ...trip, time: start + 900 },
    ],
    complete: false,
  });
  const result = await planDirectJourney(from, to, now);
  expect(result.data.options).toEqual([]);
  expect(result.data.unavailableReason).toMatch(/Some timetables were unavailable/);
});
