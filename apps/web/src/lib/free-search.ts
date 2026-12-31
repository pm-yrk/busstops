import type {
  SearchResponse,
  JourneyPlanResponse,
  JourneyPlanOption,
  JourneyPlanLeg,
  ResponseMeta,
} from "@busstops/contracts";
import { json, board, clock, route, timetable } from "./free-data.js";
import { haversineMetresBrowser, type LatLon } from "./geo.js";

type Stop = [string, string, string, number, number];
let directory: Promise<Stop[]> | null = null;
function all() {
  if (!directory)
    directory = json<Stop[]>("/map-stops/directory.gz").catch((e) => {
      directory = null;
      throw e;
    });
  return directory;
}
function meta(): ResponseMeta {
  return {
    generatedAt: new Date().toISOString(),
    observedAt: null,
    coverage: 0,
    degradation: "scheduled_only",
    governorState: "green",
    sources: [],
    attribution: ["NaPTAN and Bus Open Data Service, OGL v3.0"],
  };
}
const point = (s: Stop) => ({ lat: s[3], lon: s[4] });
function closest(rows: Stop[], p: LatLon, radius: number) {
  const dy = radius / 110000,
    dx = dy / Math.cos((p.lat * Math.PI) / 180);
  return rows
    .filter((s) => Math.abs(p.lat - s[3]) <= dy && Math.abs(p.lon - s[4]) <= dx)
    .map((s) => ({ s, d: haversineMetresBrowser(p, point(s)) }))
    .filter((x) => x.d <= radius)
    .sort((a, b) => a.d - b.d);
}
export async function localSearch(
  query: string,
  near?: LatLon,
  radius = 800,
  signal?: AbortSignal,
): Promise<SearchResponse> {
  const rows = await all();
  signal?.throwIfAborted();
  const key = query.trim().toLowerCase(),
    tokens = key.split(/\s+/);
  const hits = key
    ? rows
        .filter((s) => {
          const label = s[1].toLowerCase();
          return s[0].toLowerCase().startsWith(key) || tokens.every((t) => label.includes(t));
        })
        .map((s) => ({ s, d: near ? haversineMetresBrowser(near, point(s)) : undefined }))
        .sort(
          (a, b) =>
            Number(b.s[1].toLowerCase() === key) - Number(a.s[1].toLowerCase() === key) ||
            (near ? a.d! - b.d! : a.s[1].length - b.s[1].length),
        )
    : near
      ? closest(rows, near, radius)
      : [];
  return {
    meta: meta(),
    data: {
      results: hits.slice(0, 30).map(({ s, d }) => ({
        kind: "stop",
        id: s[0],
        title: s[1],
        coordinate: point(s),
        subtitle: [s[2], s[0]].filter(Boolean).join(" · "),
        distanceMetres: d,
      })),
    },
  };
}
export async function direct(origin: LatLon, destination: LatLon): Promise<JourneyPlanResponse> {
  const [rows, index] = await Promise.all([all(), timetable()]);
  const start = closest(rows, origin, 650).slice(0, 12);
  const now = new Date(),
    times = clock(index, now),
    today = times.findIndex((t) => t >= 0 && t < 86400);
  const day = now.toISOString().slice(0, 10);
  const utc = (now.getTime() - Date.parse(day + "T00:00:00Z")) / 1000;
  const options: JourneyPlanOption[] = [];
  const sources = new Map<string, [string, string]>();
  const lists = await Promise.allSettled(start.map(({ s }) => board(s[0])));
  for (const x of lists)
    if (x.status === "fulfilled" && x.value)
      for (const pair of x.value[3]) sources.set(pair.join("/"), pair);
  const instant = (sec: number) =>
    new Date(Date.parse(day + "T00:00:00Z") + 1000 * sec).toISOString();
  if (today >= 0)
    await Promise.allSettled(
      Array.from(sources.values())
        .slice(0, 18)
        .map(async ([area, line]) => {
          const pack = await route(index, area, line);
          const loc = pack.stops.map(([code, name, lat, lon]) => ({
            code,
            name,
            c: { lat, lon },
            from: haversineMetresBrowser(origin, { lat, lon }),
            to: haversineMetresBrowser(destination, { lat, lon }),
          }));
          if (!loc.some((s) => s.to <= 650)) return;
          for (const [mask, head, seq] of pack.trips) {
            for (let n = 0; n < times.length; n++) {
              if (!(mask & (1 << n))) continue;
              const offset = utc - times[n]!;
              if (seq[0]![1] + offset > utc + 14400 || seq[seq.length - 1]![1] + offset < utc)
                continue;
              const i = seq.findIndex(
                ([id, at, leave]) =>
                  loc[id]!.from <= 650 &&
                  (leave ?? at) + offset >= utc + Math.ceil(loc[id]!.from) + 60,
              );
              if (i < 0) continue;
              const j = seq.findIndex(([id], k) => k > i && loc[id]!.to <= 650);
              if (j < 0) continue;
              const a = loc[seq[i]![0]]!,
                b = loc[seq[j]![0]]!,
                dep = (seq[i]![2] ?? seq[i]![1]) + offset,
                arr = seq[j]![1] + offset;
              if (
                arr <= dep ||
                dep > utc + 14400 ||
                a.from + b.to >= haversineMetresBrowser(origin, destination)
              )
                continue;
              const end = arr + Math.ceil(b.to);
              const leg = (
                mode: "walk" | "bus",
                from: typeof a,
                to: typeof b,
                d: number,
                t: number,
              ): JourneyPlanLeg => ({
                mode,
                fromName: from.name,
                toName: to.name,
                fromStopId: from.code || null,
                toStopId: to.code || null,
                fromCoordinate: from.c,
                toCoordinate: to.c,
                departureSeconds: d,
                arrivalSeconds: t,
                departAtExpected: instant(d),
                arriveAtExpected: instant(t),
                ...(mode === "bus" ? { routeName: line, headsign: head } : {}),
              });
              options.push({
                ranking: "fewest_changes",
                departureSeconds: dep - Math.ceil(a.from) - 60,
                arrivalSeconds: end,
                arrivalLowSeconds: end,
                arrivalHighSeconds: end,
                totalWalkSeconds: Math.ceil(a.from) + Math.ceil(b.to),
                changeCount: 0,
                boardingStopId: a.code,
                confidence: {
                  level: "low",
                  score: 0.3,
                  reasons: [
                    "Scheduled service only. Walking is estimated from straight-line distance.",
                  ],
                },
                legs: [
                  leg(
                    "walk",
                    { ...a, name: "Start", code: "", c: origin },
                    a,
                    dep - Math.ceil(a.from) - 60,
                    dep - 60,
                  ),
                  leg("bus", a, b, dep, arr),
                  leg("walk", b, { ...b, name: "Destination", code: "", c: destination }, arr, end),
                ],
              });
            }
          }
        }),
    );
  options.sort(
    (a, b) => a.arrivalSeconds - b.arrivalSeconds || a.totalWalkSeconds - b.totalWalkSeconds,
  );
  return {
    meta: meta(),
    data: {
      serviceDate: day,
      options: options.slice(0, 1),
      explanation:
        "Direct scheduled buses only. Estimated walking uses straight-line distance. Check the walking route before leaving.",
      unavailableReason: options.length
        ? null
        : "No direct service found in the next four hours among the nearby stops checked. Timetable coverage is partial.",
    },
  };
}
