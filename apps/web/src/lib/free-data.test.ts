import { distinctVisits } from "../components/FreeBoards.js";
import { it, expect } from "vitest";
import { type MapVehicleSummary } from "@busstops/contracts";
import { match, clock, hhmm, type Pack } from "./free-data.js";

const pack: Pack = {
  stops: [
    ["1", "Leeds", 53.8, -1.54],
    ["2", "Headrow", 53.8, -1.55],
    ["3", "Bradford Interchange", 53.8, -1.56],
  ],
  trips: [
    [
      1,
      "Bradford",
      [
        [0, 36000],
        [1, 36300],
        [2, 36900],
      ],
    ],
  ],
};
const bus: MapVehicleSummary = {
  routePublicName: "X6",
  destinationName: "Bradford Interchange",
  vehicleRef: "demo",
  routeId: null,
  routePatternId: null,
  delaySeconds: null,
  motionState: "unknown",
  bearingDegrees: null,
  coordinate: { lat: 53.8, lon: -1.542 },
  freshnessSeconds: 10,
};
it("only reports scheduled times when the calendar and route agree", () => {
  expect(match(bus, pack, [36060])?.rows[0]).toEqual({ code: "2", name: "Headrow", time: "10:05" });
  expect(match(bus, pack, [-50340, 36060])?.rows[0]?.time).toBe("");
  expect(match({ ...bus, destinationName: "Rotherham" }, pack, [36060])).toBeNull();
  expect(match({ ...bus, coordinate: { lat: 51, lon: 0 } }, pack, [36060])).toBeNull();
});
it("resolves overnight services in UK local time", () => {
  expect(
    clock({ dates: ["2026-06-30", "2026-07-01"], regions: {} }, new Date("2026-06-30T23:10:00Z")),
  ).toEqual([87000, 600]);
  expect(hhmm(87000)).toBe("00:10");
});

it("collapses duplicate timetable rows without merging destinations", () => {
  const visit = { line: "UK075", when: 1200, time: "10:40", dest: "Nelson Street" };
  const other = { ...visit, dest: "Victoria" };
  expect(distinctVisits([visit, visit, other, { ...visit }])).toEqual([visit, other]);
});
