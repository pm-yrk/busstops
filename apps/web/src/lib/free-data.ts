import {
  MapStopSummarySchema,
  DisruptionsResponseSchema,
  type MapResponse,
  type MapVehicleSummary,
  type MapStopSummary,
  type DisruptionsResponse,
} from "@busstops/contracts";
import { haversineMetresBrowser, type Bounds } from "./geo.js";

export const free = import.meta.env.VITE_FREE_DATA === "true";
export const conditions = "https://conditions.busstops.pages.dev/";
const base = "https://timetable.busstops.pages.dev/";
const recent = new Map<string, { bus: MapVehicleSummary; seen: number }>();
const savedStops = new Map<string, MapStopSummary>();
export const stopByCode = (code: string) => savedStops.get(code);
export function lastVehicle(id: string) {
  const hit = recent.get(id);
  if (!hit || Date.now() - hit.seen > 600000) return null;
  return { ...hit.bus, freshnessSeconds: Math.max(0, Math.round((Date.now() - hit.seen) / 1000)) };
}
export async function json<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal: signal ?? AbortSignal.timeout(18000) });
  if (!res.ok) throw Error("Data unavailable");
  if (!url.endsWith(".gz")) return res.json();
  const buf = await res.arrayBuffer();
  if (new Uint8Array(buf)[0] !== 31) return JSON.parse(new TextDecoder().decode(buf));
  return new Response(
    new globalThis.Blob([buf]).stream().pipeThrough(new globalThis.DecompressionStream("gzip")),
  ).json();
}
let tiles: Record<string, string> | undefined;
const loaded = new Map<string, MapStopSummary[]>();
async function readTile(key: string, hash: string, signal?: AbortSignal) {
  if (!/^[a-f0-9]{16}$/.test(hash)) throw Error("Tile revision missing");
  const cached = loaded.get(key);
  if (cached) return cached;
  const rows = MapStopSummarySchema.array().parse(
    await json("/map-stops/tiles/" + key + "-" + hash + ".json", signal),
  );
  if (loaded.size >= 28) loaded.clear();
  loaded.set(key, rows);
  return rows;
}
async function readStops(b: Bounds, signal?: AbortSignal) {
  tiles ??= (await json<{ tiles: Record<string, string> }>("/map-stops/index.json", signal)).tiles;
  const lon = (b.west + b.east) / 2,
    lat = (b.south + b.north) / 2;
  const tasks = [];
  for (
    let x = Math.floor(Math.max(b.west, lon - 0.375) * 4);
    x <= Math.floor(Math.min(b.east, lon + 0.375) * 4);
    x++
  )
    for (
      let y = Math.floor(Math.max(b.south, lat - 0.25) * 4);
      y <= Math.floor(Math.min(b.north, lat + 0.25) * 4);
      y++
    ) {
      const key = x + "_" + y,
        hash = tiles[key];
      if (hash) tasks.push(readTile(key, hash, signal));
    }
  const dist = (s: MapStopSummary) => haversineMetresBrowser({ lat, lon }, s.coordinate);
  return (await Promise.all(tasks))
    .flat()
    .filter(
      ({ coordinate: c }) =>
        c.lon >= b.west && c.lon <= b.east && c.lat >= b.south && c.lat <= b.north,
    )
    .sort((a, b) => dist(a) - dist(b));
}
export async function freeMap(
  b: Bounds,
  vehicles: Promise<MapResponse>,
  signal?: AbortSignal,
): Promise<MapResponse> {
  const [v, s] = await Promise.allSettled([vehicles, readStops(b, signal)]);
  if (signal?.aborted) throw signal.reason;
  if (v.status === "rejected" && s.status === "rejected") throw v.reason;
  const stops = s.status === "fulfilled" ? s.value : [];
  const response: MapResponse =
    v.status === "fulfilled"
      ? v.value
      : {
          meta: {
            generatedAt: new Date().toISOString(),
            observedAt: null,
            sources: [],
            coverage: 0,
            degradation: "partial_sources",
            governorState: "green",
            attribution: ["NaPTAN, OGL v3.0"],
          },
          data: {
            stops: [],
            vehicles: [],
            disruptions: [],
            incidents: [],
            truncated: { vehicles: false, stops: false, incidents: false },
            degraded: true,
            degradationReason: null,
          },
        };
  if (recent.size > 1800) recent.clear();
  for (const bus of response.data.vehicles)
    recent.set(bus.vehicleRef, {
      bus,
      seen: Date.parse(response.meta.generatedAt) - bus.freshnessSeconds * 1000,
    });
  response.data.stops = stops.slice(0, 400);
  if (savedStops.size > 2500) savedStops.clear();
  for (const stop of response.data.stops) savedStops.set(stop.atcoCode, stop);
  response.data.truncated.stops =
    stops.length > 400 || b.east - b.west > 0.75 || b.north - b.south > 0.5;
  if (s.status === "rejected") response.meta.degradation = "partial_sources";
  return response;
}
export async function notices(signal?: AbortSignal): Promise<DisruptionsResponse> {
  const { publishedAt, records } = await json<{ publishedAt: string; records: unknown[] }>(
    conditions + "disruptions/notices.json",
    signal,
  );
  return DisruptionsResponseSchema.parse({
    meta: {
      generatedAt: publishedAt,
      observedAt: publishedAt,
      sources: [],
      coverage: 0,
      degradation:
        Date.now() - Date.parse(publishedAt) > 14400000 ? "stale_data" : "partial_sources",
      governorState: "green",
      attribution: ["Bus Open Data Service and TfL"],
    },
    data: {
      official: records,
      sourcesQueried: [...new Set(records.map((r) => (r as { source: string }).source))].map(
        (source) => ({
          source,
          outcome: "ok",
          records: records.filter((r) => (r as { source: string }).source === source).length,
          queriedAt: publishedAt,
        }),
      ),
      officialCollectedAt: publishedAt,
      byDelayBurden: [],
      byAbnormality: [],
      uncoveredAreas: ["Live delay rankings are unavailable."],
    },
  });
}
export type Pack = {
  stops: [string, string, number, number][];
  trips: [number, string, [number, number, number?][]][];
};
type Index = { dates: string[]; regions: Record<string, Record<string, string>>; format?: number };
let cache: { stamp: number; index: Index } | undefined;
export async function timetable() {
  if (!cache || Date.now() - cache.stamp > 300000)
    cache = { stamp: Date.now(), index: await json<Index>(base + "routes.json") };
  return cache.index;
}
export async function route(index: Index, area: string, line: string) {
  const path = index.regions[area]?.[line];
  if (!path || !/^\w+\/[a-f0-9]+\.gz$/.test(path)) throw Error("No timetable");
  if (index.format === 2) return (await json<Record<string, Pack>>(base + path))[line]!;
  return json<Pack>(base + path);
}
export function board(code: string) {
  const key = Array.from(code).reduce((a, c) => a + c.codePointAt(0)!, 0) % 256;
  return json<Record<string, [string, number, number, [string, string][]]>>(
    base + "boards/" + key + ".gz",
  ).then((rows) => rows[code]);
}
export function clock(index: Index, now: Date) {
  const local = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const part = (key: string) => Number(local.find((x) => x.type === key)?.value);
  const t = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
  return index.dates.map((day) => (t - Date.parse(day + "T00:00:00Z")) / 1000);
}
export const hhmm = (time: number) => new Date(time * 1000).toISOString().slice(11, 16);
const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/\b(bus|station|stand|interchange|city|centre|stop|bay|stn)\b/g, " ")
    .match(/[a-z0-9]{2,}/g) ?? [];
export function match(bus: MapVehicleSummary, pack: Pack, times: number[]) {
  const dest = words(bus.destinationName ?? "");
  if (!dest.length) return null;
  const xy = pack.stops.map(([, , lat, lon]) => ({
    x: (lon - bus.coordinate.lon) * 111320 * Math.cos((bus.coordinate.lat * Math.PI) / 180),
    y: (lat - bus.coordinate.lat) * 111320,
  }));
  let score = Infinity,
    result: null | { code: string; name: string; time: string }[] = null;
  for (const [mask, head, seq] of pack.trips) {
    const end = pack.stops[seq[seq.length - 1]![0]]!;
    const names = [words(head), words(end[1])];
    if (!names.some((items) => dest.every((w) => items.some((item) => item === w)))) continue;
    for (let i = 0; i < seq.length - 1; i++) {
      const [id, at] = seq[i]!,
        [to, nextAt] = seq[i + 1]!;
      const a = xy[id]!,
        b = xy[to]!,
        dx = b.x - a.x,
        dy = b.y - a.y;
      const fraction = Math.min(1, Math.max(0, -(a.x * dx + a.y * dy) / (dx * dx + dy * dy || 1)));
      const metres = Math.hypot(a.x + fraction * dx, a.y + fraction * dy);
      if (metres > 400 || Math.hypot(a.x, a.y) > 4500) continue;
      const atPosition = at + fraction * (nextAt - at);
      // A published route can exist without a valid trip for a holiday.
      // Keep this as an untimed reference only, below every date-valid match.
      if (10000 + metres < score) {
        score = 10000 + metres;
        result = seq
          .slice(i + 1, i + 13)
          .map(([id]) => ({ code: pack.stops[id]![0], name: pack.stops[id]![1], time: "" }));
      }
      for (let n = 0; n < times.length; n++) {
        if (!(mask & (1 << n))) continue;
        const delta = times[n]! - atPosition;
        if (delta > 1800 || delta < -600) continue;
        const cost = metres + Math.abs(delta) * 0.45;
        if (cost >= score) continue;
        score = cost;
        result = seq.slice(i + 1, i + 13).map(([id, at]) => ({
          code: pack.stops[id]![0],
          name: pack.stops[id]![1],
          time: hhmm(at),
        }));
      }
    }
  }
  return result ? { score, rows: result } : null;
}
