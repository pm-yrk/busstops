import type {
  Coordinate,
  DirectJourneyCalls,
  JourneyPlanLeg,
  JourneyPlanResponse,
  SearchResult,
} from "@busstops/contracts";
import { apiClient } from "./api.js";

type Point = Coordinate & { label: string };
type Stop = SearchResult & { coordinate: Coordinate; atcoCode: string };

const MAX_STOPS_PER_END = 4;
const WALK_RADIUS_METRES = 650;

function nearbyStops(results: SearchResult[]): Stop[] {
  return results
    .filter((stop): stop is Stop => Boolean(stop.coordinate && stop.atcoCode))
    .slice(0, MAX_STOPS_PER_END);
}

export async function planDirectJourney(
  from: Point,
  to: Point,
  now = new Date(),
): Promise<JourneyPlanResponse> {
  const [origin, destination] = await Promise.all([
    apiClient.nearby(from, WALK_RADIUS_METRES),
    apiClient.nearby(to, WALK_RADIUS_METRES),
  ]);
  const origins = nearbyStops(origin.data.results);
  const destinations = nearbyStops(destination.data.results);
  const distinct = [...new Map([...origins, ...destinations].map((s) => [s.atcoCode, s])).values()];
  const boards = new Map<string, DirectJourneyCalls["calls"]>();
  const deadline = AbortSignal.timeout(8_000);
  let incomplete = false;
  // Limit requests for a user action and leave the map's Worker capacity available.
  for (let at = 0; at < distinct.length && !deadline.aborted; at += 2) {
    await Promise.all(
      distinct.slice(at, at + 2).map(async (stop) => {
        try {
          const { calls, complete } = await apiClient.directJourneyCalls(stop.atcoCode, deadline);
          boards.set(stop.atcoCode, calls);
          incomplete ||= !complete;
        } catch {
          incomplete = true;
        }
      }),
    );
  }

  incomplete ||= deadline.aborted;

  const serviceDate = now.toISOString().slice(0, 10);
  const midnight = Date.parse(`${serviceDate}T00:00:00Z`) / 1000;
  const start = Math.ceil(now.getTime() / 1000);
  const walking = (stop: Stop) => Math.ceil(((stop.distanceMetres ?? 0) * 1.35) / 1.1);
  let best: {
    legs: JourneyPlanLeg[];
    end: number;
    walkSeconds: number;
    boardingStopId: string;
  } | null = null;
  const id = (call: DirectJourneyCalls["calls"][number]) =>
    JSON.stringify([call.pattern, call.trip]);
  const leg = (
    mode: JourneyPlanLeg["mode"],
    a: Coordinate,
    b: Coordinate,
    fromName: string,
    toName: string,
    depart: number,
    arrive: number,
    fromStopId: string | null,
    toStopId: string | null,
  ): JourneyPlanLeg => ({
    mode,
    fromCoordinate: a,
    toCoordinate: b,
    fromName,
    toName,
    fromStopId,
    toStopId,
    departureSeconds: depart - midnight,
    arrivalSeconds: arrive - midnight,
    departAtExpected: new Date(depart * 1000).toISOString(),
    arriveAtExpected: new Date(arrive * 1000).toISOString(),
  });

  for (const alight of destinations) {
    const byTrip = new Map<string, number>();
    const allowed = boards.get(alight.atcoCode) ?? [];
    for (const call of allowed) {
      const key = id(call);
      // A repeated stop can be a loop. Exclude ambiguous visits in the search window.
      byTrip.set(key, byTrip.has(key) && byTrip.get(key) !== call.time ? 0 : call.time);
    }
    for (const board of origins) {
      if (alight.atcoCode === board.atcoCode) continue;
      const access = walking(board);
      const egress = walking(alight);
      for (const call of boards.get(board.atcoCode) ?? []) {
        const arrival = byTrip.get(id(call)) ?? 0;
        if (call.time < start + access + 60 || arrival <= call.time) continue;
        const end = arrival + egress;
        if (best && end >= best.end) continue;
        best = {
          end,
          walkSeconds: access + egress,
          boardingStopId: board.id,
          legs: [
            leg(
              "walk",
              from,
              board.coordinate,
              from.label,
              board.title,
              call.time - access - 60,
              call.time - 60,
              null,
              board.id,
            ),
            {
              ...leg(
                "bus",
                board.coordinate,
                alight.coordinate,
                board.title,
                alight.title,
                call.time,
                arrival,
                board.id,
                alight.id,
              ),
              routeName: call.route,
              routePatternId: call.pattern,
              headsign: call.destination,
            },
            leg(
              "walk",
              alight.coordinate,
              to,
              alight.title,
              to.label,
              arrival,
              end,
              alight.id,
              null,
            ),
          ],
        };
      }
    }
  }

  return {
    meta: origin.meta,
    data: {
      serviceDate,
      options: best
        ? [
            {
              ranking: "fastest",
              legs: best.legs,
              departureSeconds: best.legs[0]!.departureSeconds,
              arrivalSeconds: best.end - midnight,
              arrivalLowSeconds: best.end - midnight,
              arrivalHighSeconds: best.end - midnight,
              totalWalkSeconds: best.walkSeconds,
              changeCount: 0,
              boardingStopId: best.boardingStopId,
              confidence: {
                level: "medium",
                score: 0.6,
                reasons: ["Published timetable and approximate walking time"],
              },
            },
          ]
        : [],
      explanation: best
        ? "The bus times are scheduled. Walking time is an estimate based on distance."
        : null,
      unavailableReason: best
        ? null
        : incomplete
          ? "Some timetables were unavailable. Try again shortly or look up nearby stops."
          : "No direct bus was found between the nearby stops in the next three hours.",
    },
  };
}
