import { MAP_QUERY_LIMITS, MapStopSummarySchema, type MapResponse } from "@busstops/contracts";
import type { Bounds } from "./geo.js";

const ROOT = "/map-stops";
const CELLS_PER_DEGREE = 4;

export function stopTileKey(lon: number, lat: number): string {
  return `${Math.floor(lon * CELLS_PER_DEGREE)}_${Math.floor(lat * CELLS_PER_DEGREE)}`;
}

export function stopTileCoverage(view: Bounds) {
  const lon = (view.west + view.east) / 2;
  const lat = (view.south + view.north) / 2;
  const halfWidth = Math.min((view.east - view.west) / 2, 0.375);
  const halfHeight = Math.min((view.north - view.south) / 2, 0.25);
  const west = lon - halfWidth;
  const east = lon + halfWidth;
  const south = lat - halfHeight;
  const north = lat + halfHeight;
  const keys: string[] = [];
  for (let x = Math.floor(west * CELLS_PER_DEGREE); x <= Math.floor(east * CELLS_PER_DEGREE); x++) {
    for (
      let y = Math.floor(south * CELLS_PER_DEGREE);
      y <= Math.floor(north * CELLS_PER_DEGREE);
      y++
    ) {
      keys.push(`${x}_${y}`);
    }
  }
  return {
    keys,
    west,
    east,
    south,
    north,
    lon,
    lat,
    narrowed: view.east - view.west > 0.75 || view.north - view.south > 0.5,
  };
}

async function readJson(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(path, { signal });
  if (!response.ok) throw new Error("Stop locations are temporarily unavailable.");
  return response.json();
}

function isStopIndex(
  index: unknown,
): index is { generatedAt: string; tiles: Record<string, string> } {
  return (
    typeof index === "object" &&
    index !== null &&
    "generatedAt" in index &&
    typeof index.generatedAt === "string" &&
    Number.isFinite(Date.parse(index.generatedAt)) &&
    "tiles" in index &&
    typeof index.tiles === "object" &&
    index.tiles !== null
  );
}

export async function loadStaticMapStops(view: Bounds, signal: AbortSignal) {
  const coverage = stopTileCoverage(view);
  const index = await readJson(`${ROOT}/index.json`, signal);
  if (!isStopIndex(index)) throw new Error("Stop locations are temporarily unavailable.");
  const tiles = await Promise.all(
    coverage.keys.flatMap((key) => {
      const version = index.tiles[key];
      if (!version) return [];
      if (!/^[a-f0-9]{16}$/.test(version))
        throw new Error("Stop locations are temporarily unavailable.");
      return [readJson(`${ROOT}/tiles/${key}-${version}.json`, signal)];
    }),
  );
  const parseStops = MapStopSummarySchema.array();
  const stops = tiles
    .flatMap((tile) => parseStops.parse(tile))
    .filter(
      ({ coordinate: { lon, lat } }) =>
        lon >= coverage.west &&
        lon <= coverage.east &&
        lat >= coverage.south &&
        lat <= coverage.north,
    );
  const distanceSquared = ({ coordinate }: (typeof stops)[number]) =>
    ((coordinate.lon - coverage.lon) * Math.cos((coverage.lat * Math.PI) / 180)) ** 2 +
    (coordinate.lat - coverage.lat) ** 2;
  stops.sort((a, b) => distanceSquared(a) - distanceSquared(b));
  const response: MapResponse = {
    meta: {
      generatedAt: index.generatedAt,
      observedAt: null,
      coverage: 0,
      sources: [],
      degradation: "normal",
      governorState: "green",
      attribution: ["NaPTAN data from the Department for Transport, Open Government Licence v3.0"],
    },
    data: {
      stops: stops.slice(0, MAP_QUERY_LIMITS.maxStops),
      vehicles: [],
      incidents: [],
      disruptions: [],
      truncated: {
        stops: stops.length > MAP_QUERY_LIMITS.maxStops,
        vehicles: false,
        incidents: false,
      },
      degraded: false,
      degradationReason: null,
    },
  };
  return { response, narrowed: coverage.narrowed, attempts: 1 };
}
