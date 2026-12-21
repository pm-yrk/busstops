import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { csvRecords } from "../packages/adapters/src/csv.js";
import {
  isBusRelatedStopType,
  NaptanCsvRowSchema,
  normalizeNaptanRow,
  parseStatus,
} from "../packages/adapters/src/naptan.js";
import { NAPTAN_CSV_URL } from "../pipelines/static-network/src/sources.js";
import { stopTileKey } from "../apps/web/src/lib/static-map-stops.js";
import type { MapStopSummary } from "@busstops/contracts";

const out = process.argv[2];
if (!out) throw new Error("Specify the Pages build directory.");

async function downloadNaptan() {
  const response = await fetch(NAPTAN_CSV_URL, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`NaPTAN returned HTTP ${response.status}.`);
  return response.text();
}

async function main() {
  const localCsv = process.argv[3];
  const csv = localCsv ? await readFile(localCsv, "utf8") : await downloadNaptan();
  const generatedAt = new Date().toISOString();
  const tiles = new Map<string, MapStopSummary[]>();
  const seen = new Set<string>();
  for (const raw of csvRecords(csv)) {
    if (!raw.StopType || !isBusRelatedStopType(raw.StopType)) continue;
    const parsed = NaptanCsvRowSchema.safeParse(raw);
    if (!parsed.success || parseStatus(parsed.data.Status) !== "active") continue;
    if (seen.has(parsed.data.ATCOCode)) continue;
    const stop = normalizeNaptanRow(parsed.data, { retrievedAt: generatedAt });
    if (!stop) continue;
    seen.add(stop.atcoCode);
    const { lon, lat } = stop.locationCoordinate;
    const key = stopTileKey(lon, lat);
    let tile = tiles.get(key);
    if (!tile) {
      tile = [];
      tiles.set(key, tile);
    }
    tile.push({
      id: stop.id,
      atcoCode: stop.atcoCode,
      name: stop.name,
      ...(stop.indicator ? { indicator: stop.indicator } : {}),
      coordinate: stop.locationCoordinate,
      routePublicNames: [],
      hasLiveCoverage: false,
    });
  }

  if (seen.size < 100_000 || tiles.size > 2_000)
    throw new Error("Unexpected national NaPTAN coverage.");
  const root = join(out, "map-stops");
  await mkdir(join(root, "tiles"), { recursive: true });
  const index: Record<string, string> = {};
  let bytes = 0;
  for (const [key, stops] of tiles) {
    const json = JSON.stringify(stops);
    bytes += Buffer.byteLength(json);
    const version = createHash("sha256").update(json).digest("hex").slice(0, 16);
    index[key] = version;
    await writeFile(join(root, "tiles", `${key}-${version}.json`), json);
  }
  await writeFile(join(root, "index.json"), JSON.stringify({ generatedAt, tiles: index }));
  await appendFile(
    join(out, "_headers"),
    "\n/map-stops/index.json\n  Cache-Control: public, max-age=300\n\n/map-stops/tiles/*\n  Cache-Control: public, max-age=3600, immutable\n",
  );
  console.log(
    `Published ${seen.size.toLocaleString("en-GB")} stops in ${tiles.size} tiles (${bytes.toLocaleString("en-GB")} bytes).`,
  );
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
