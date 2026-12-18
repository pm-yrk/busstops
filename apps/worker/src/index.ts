import {
  BoundingBoxSchema,
  MAP_QUERY_LIMITS,
  type GovernorState,
  type MapResponseData,
  type Operator,
  type SearchResult,
  type ServiceRoute,
} from "@busstops/contracts";
import { safeModeActive } from "@busstops/governor";
import { DisruptionReader, noticesFor } from "./disruption-reader.js";
import { stopAccessibility } from "./stop-accessibility.js";
import { WeatherReader } from "./weather-reader.js";
import { DepartureReader } from "./departure-reader.js";
import { confirmedVehicleCall, vehicleTimetable } from "./vehicle-timetable.js";
import {
  ArtifactStore,
  boundingBoxAreaSquareDegrees,
  corridorBoundingBox,
  decodeRecentTrace,
  isPlausibleEnglandCoordinate,
  recentTraceBucket,
  recentTraceKey,
  londonDateString,
} from "@busstops/pipeline-core";
import { liveVehicleObservation } from "@busstops/adapters";
import { SHARDED } from "@busstops/pipeline-static-network";
import { matchObservation, stopsAheadWindow } from "@busstops/matching";

import { R2BindingStore, readFeatureFlags, type WorkerEnv } from "./env.js";
import {
  LiveService,
  buildMeta,
  cacheTtlSeconds,
  isLondonAtcoCode,
  oldestObservedAt,
  sourcesForBoundingBox,
  toMapVehicle,
} from "./live-service.js";
import { MAX_CACHED_SHARD_CHARS, NetworkReader } from "./network-reader.js";
import { ReadLedger } from "./read-ledger.js";
import { beginBreadcrumb, endBreadcrumb, mark, takeUnfinished } from "./breadcrumb.js";
import {
  passengerName,
  patternTilesForBoundingBox,
  stopTilesForBoundingBox,
  routeBadgeName,
} from "@busstops/pipeline-static-network";

/** A destination as a passenger should read it, or nothing when the feed published nothing. */
function displayDestination(value: string | null | undefined): string | null {
  return value ? passengerName(value) : null;
}

/**
 * How long a map request will spend on optional enrichment before it stops and says so.
 *
 * Not a guess at Cloudflare's limit — nobody outside Cloudflare knows whether 1102 was CPU or
 * memory here, and the error page does not say. It is a figure this handler can keep to: stops
 * and vehicles are read first and are never skipped, so whatever is left is spent on route names,
 * and a screen that has not got them in this long is better served a labelled map than a 503.
 *
 * Raised from nine hundred once the byte caps were doing the real work. What bounds memory is
 * five mebibytes of stop text and three of pattern text, read two objects at a time; the clock is
 * a backstop against a slow upstream rather than the thing keeping the isolate alive. At nine
 * hundred milliseconds the essential half spent the whole budget and enrichment never ran at all,
 * so every dense viewport came back truthfully degraded and permanently unlabelled — honest, and
 * not the product.
 */
const MAP_ENRICHMENT_BUDGET_MS = 1_800;

/**
 * How much stop text one map request will open.
 *
 * The shared twelve-mebibyte request budget is far more than this endpoint can use: the response
 * carries at most a few hundred stops however many were read, so the rest of what a dense
 * viewport decodes is thrown away — after being parsed, which is the expensive part. Five
 * mebibytes is more stop text than four hundred stops can come from, and a viewport that wants
 * more than that says `truncated.stops` rather than spending the isolate on stops nobody sees.
 */
const MAP_STOP_READ_CHARS = 5 * 1024 * 1024;

/**
 * And how much of the stop-routes index, which is the cheap half of the same question.
 *
 * A row is a stop id and a handful of route numbers, so a viewport's worth is measured in tens of
 * kilobytes where the pattern tiles it replaces were measured in megabytes. Two mebibytes is far
 * more than any viewport needs and is here so that a future grid change cannot make this the
 * unbounded read.
 */
const MAP_STOP_ROUTES_CHARS = 2 * 1024 * 1024;

/**
 * The same idea for route detail, though it should never come near it.
 *
 * With the route-pattern index a route is one object and one line; the budget is here so that the
 * legacy tile path, on an artifact published before the index, cannot run away either.
 */
const ROUTE_DETAIL_BUDGET_MS = 1_200;

/**
 * How much stop text one route page will open.
 *
 * A route's stops come from the three or four quarter-degree tiles its shape runs through, and a
 * dense one of those is 3,959,355 bytes. Four mebibytes buys the tiles a city route needs without
 * letting an intercity route open a county's worth of stops on its way past — and a route that
 * wants more is reported incomplete rather than served short.
 */
const ROUTE_STOP_READ_CHARS = 4 * 1024 * 1024;

/**
 * Live lookups snapped outward to a coarse grid.
 *
 * A SIRI-VM datafeed is fetched per bounding box and coalesced per URL, so an unsnapped route box
 * is a cache key no other request will ever produce: twenty route pages in one city were twenty
 * separate feed fetches and twenty XML parses. Snapped, they share one. The grid matches the stop
 * tile size, which is about the smallest snap that actually makes neighbours collide.
 */
/**
 * How long a journey plan may spend, and how much stop text its corridor may open.
 *
 * Longer than the map's budget, because a plan is something a passenger asked for and waited on
 * rather than a pan of the map — but a budget all the same, and owned here. Leeds to Leeds
 * Bradford Airport answered Cloudflare error 1102, and the platform ending a request is not a
 * budget: it produces no answer, no reason and an error page with no CORS header on it.
 */
const JOURNEY_BUDGET_MS = 6_000;
const JOURNEY_STOP_READ_CHARS = 5 * 1024 * 1024;

/** What one plan may decode in total, against the 3 MiB every other request gets. See the ledger. */
const JOURNEY_TEXT_CHARS = 4 * 1024 * 1024;
/**
 * Above this many pattern tiles, a corridor asks the index instead of reading the tiles.
 *
 * Two, paired with the pattern budget below. Run 44 planned Leeds to Leeds Bradford Airport from
 * a single corridor tile; run 48 measured two tiles at 4.21 MiB, which that budget covers. Beyond
 * two the index is used instead, because tiles have no ceiling of their own and a cross-country
 * corridor would open them without end.
 */
const JOURNEY_PATTERN_TILE_LIMIT = 2;

/**
 * What a corridor's pattern tiles may cost, as against a viewport's.
 *
 * This is a byte limit being raised, so it is worth being exact about why. Three mebibytes is the
 * map's cap and it protects against a viewport, which on the pattern grid can span ninety-six
 * tiles. A journey corridor is narrow: run 48's spanned four, and the map's cap stopped the read
 * after two tiles and 4.21 MiB — so the slice came back incomplete and the planner refused before
 * a single trip had been read.
 *
 * The same run measured what the alternative costs. The index path spent 12.23 MiB across 91
 * buckets to resolve 112 of 197 patterns; those two tiles held 625 patterns for 4.21 MiB — about
 * fifteen times more pattern per byte. The cheap read was being stopped by a number chosen to
 * protect against the expensive one.
 *
 * Six mebibytes covers two corridor tiles with room, and every other bound is unchanged: the
 * request's own twelve-mebibyte ceiling still caps it, the six-second clock still ends it, and
 * `JOURNEY_PATTERN_TILE_LIMIT` still sends a wider corridor to the index rather than opening tiles
 * without end. A corridor that still cannot be read in full is still refused rather than planned
 * around.
 */
const JOURNEY_PATTERN_READ_CHARS = 6 * 1024 * 1024;

/** The same clock every other read has. "Stops near me" is one tile's worth of question. */
const NEARBY_BUDGET_MS = 1_500;

/**
 * And the same for a search, which had no budget at all.
 *
 * A visitor's first act is to type a place name, and until run 79 that read up to twelve prefix
 * buckets in parallel with nothing counting them. The clock is short for the same reason the
 * reads are: a search that takes two seconds has already failed as a search.
 */
const SEARCH_BUDGET_MS = 1_500;

/**
 * The stop board's clock.
 *
 * This endpoint had no ledger at all, which is why run 68's weather failure could be seen from
 * the outside (a 1102 on `/v1/stops/:id`) and not from the inside: no stage times, no residency,
 * no isolate request number, and — the part that matters most — no breadcrumb, so a request
 * killed here left nothing for the next one to carry out. The budget is generous because the
 * board is the product's most important page; it exists to be *measured*, not to cut work short.
 */
const STOP_BOARD_BUDGET_MS = 3_000;

/**
 * What an endpoint with no read ledger of its own gives the live feed.
 *
 * The map and route detail hand over whatever their own budget has left. The vehicle and live
 * endpoints have no staged budget to subtract from, so they name a figure — comfortably inside
 * one upstream round trip, and far inside the three attempts and two backoffs that a slow BODS
 * used to cost them.
 */
const LIVE_LOOKUP_BUDGET_MS = 2_500;
/**
 * How many stops the vehicle endpoint resolves, and how many of them are behind the bus.
 *
 * Forty was already the cap; what changed is that the window is now centred on where the bus
 * actually is rather than on the start of its route, so the read cost of this endpoint is
 * unchanged while the answer stops being wrong. Three stops of context behind the bus is what the
 * full vehicle page subdues, which is the minimum that makes "where it has just come from"
 * legible without pushing the stops ahead off a phone screen.
 */
const VEHICLE_STOP_WINDOW = 40;
const VEHICLE_PASSED_CONTEXT_STOPS = 3;

/** Wall-clock for the bus lookup's optional reads, in the shape route detail and the board use. */
const VEHICLE_DETAIL_BUDGET_MS = 1_500;

/**
 * How far around one bus to look for the routes it might be on.
 *
 * This endpoint read the pattern tiles of the *whole viewport* to identify one vehicle — up to
 * three mebibytes of route geometry, parsed synchronously, with no ledger and no budget, to answer
 * "which route is this bus on". The patterns that can possibly match are the ones whose shape
 * passes near the bus, and a pattern is written into every tile its shape crosses, so the tiles
 * around the vehicle hold every candidate and each one whole — the stop sequence, the stop
 * distances and the shape all travel with the pattern.
 *
 * So this is a reduction in work and not in confidence: the candidate set is the same patterns
 * minus the ones that were never within miles of the bus. Two hundredths of a degree is about
 * 2.2km north to south and 1.3km east to west at this latitude, which is far beyond any distance
 * a match would be accepted at, and it is what makes a bus sitting near a tile edge read its
 * neighbour as well.
 */
const VEHICLE_MATCH_RADIUS_DEGREES = 0.02;

const LIVE_BBOX_SNAP_DEGREES = 0.25;

/** Snapped outward, so the box still contains everything it contained before. */
function snapBoundingBox(
  bbox: { west: number; south: number; east: number; north: number },
  step = LIVE_BBOX_SNAP_DEGREES,
): { west: number; south: number; east: number; north: number } {
  return {
    west: Math.floor(bbox.west / step) * step,
    south: Math.floor(bbox.south / step) * step,
    east: Math.ceil(bbox.east / step) * step,
    north: Math.ceil(bbox.north / step) * step,
  };
}

/**
 * The same area limit a map viewport has, applied to a route's live lookup.
 *
 * `/v1/map` refuses a box larger than 1.5 square degrees; a route page had no such limit, so a
 * cross-country service asked the live feed for more ground than any viewport is allowed. The box
 * shrinks around its own centre, which keeps the middle of the route live and loses its ends —
 * and the response says the area was capped rather than presenting a short list of vehicles as
 * all of them. Returned unchanged when it already fits, so a caller can tell by identity.
 */
function capBoundingBoxArea(
  bbox: { west: number; south: number; east: number; north: number },
  maxArea = MAP_QUERY_LIMITS.maxBboxAreaSquareDegrees,
): { west: number; south: number; east: number; north: number } {
  const width = bbox.east - bbox.west;
  const height = bbox.north - bbox.south;
  const area = width * height;
  if (area <= maxArea || area <= 0) return bbox;

  const factor = Math.sqrt(maxArea / area);
  const centreLon = (bbox.west + bbox.east) / 2;
  const centreLat = (bbox.south + bbox.north) / 2;
  return {
    west: centreLon - (width * factor) / 2,
    east: centreLon + (width * factor) / 2,
    south: centreLat - (height * factor) / 2,
    north: centreLat + (height * factor) / 2,
  };
}
import {
  DEPARTURE_GRACE_MINUTES,
  DEPARTURE_WINDOW_MINUTES,
  departuresFromRows,
  serviceDatesForBoard,
} from "./stop-departures.js";
import { JOURNEY_LIMITS, JourneyService } from "./journey-service.js";
import { isCoherentItinerary } from "./itinerary-check.js";
import { ProService, resolveScope, DEFAULT_WINDOW_MINUTES } from "./pro-service.js";
import {
  boundingBoxOf,
  publishedMetric,
  distinguishVariantDescriptions,
  routeVariants,
  routesForOperator,
  routesFromServiceIds,
  routesServingStop,
} from "./network-queries.js";
import { Router } from "./router.js";
import {
  RateLimiter,
  clientKeyFor,
  corsHeaders,
  errorResponse,
  withSecurityHeaders,
} from "./security.js";

/**
 * Thin edge API (docs/04_ARCHITECTURE.md "Boundaries").
 *
 * The Worker validates input, enforces caps and rate limits, protects upstream credentials,
 * composes cached artifacts with live data, and states freshness and degradation. Heavy
 * national analytics belong to the scheduled pipelines, never here.
 */

// Module scope survives across requests within an isolate, which is what makes the artifact
// snapshot and the rate-limit window useful at all.
let network: NetworkReader | null = null;
let liveService: LiveService | null = null;
let journeyService: JourneyService | null = null;
let proService: ProService | null = null;
let disruptions: DisruptionReader | null = null;
let weather: WeatherReader | null = null;
let departures2: DepartureReader | null = null;
const rateLimiter = new RateLimiter();

/**
 * How many requests this isolate has answered, and how much it was holding when each began.
 *
 * The readers are module-level on purpose — a warm cache is the whole point of an isolate — and
 * that is also the thing the per-request diagnostics could never see. Run 45's route detail
 * reported six requests of 300–900ms each, reading two or three mebibytes apiece, and the platform
 * killed the seventh: on those numbers alone there is no way to tell an expensive request from a
 * full isolate, and both readings have been possible for four runs.
 *
 * So every instrumented handler now trims the shard cache to a floor before it starts and reports
 * what was resident either side. The floor is a third of the cache's own ceiling: enough that a
 * repeat request still finds its tile, low enough that the peak is the floor plus one request's
 * work rather than the ceiling plus it.
 *
 * This is not a claim that memory is the limit. Nothing measured says whether 1102 is CPU or
 * memory, and this is the measurement that would show it if it is — or rule it out if the counts
 * come back flat and the request that dies is no different from the five before it.
 */
/**
 * How much shard text survives the trim at the start of each request — now the cache's own
 * ceiling, which is to say: nothing is trimmed.
 *
 * The trim was introduced as a measurement and then kept as a fix, and the measurement it produced
 * says it should not have been. Every residency figure the deployed runs have reported is between
 * 0.00 and 0.79 MiB against an isolate of 128 MiB. Memory was never close, and the trim was
 * therefore buying nothing while costing two things that are real: a discarded tile has to be
 * fetched and decoded again on the next request, which is the CPU the ten-millisecond budget is
 * short of, and discarding one every request makes garbage that some later request pays to
 * collect.
 *
 * What the runs show is an isolate that answers its first requests and kills its later ones —
 * `/v1/map` passing as check one and answering error 1102 as check nine — which is the signature
 * of an isolate that never gets to keep anything. So nothing is trimmed, and the shard cache's own
 * LRU eviction is the only bound. It is raised with it, below, because at 3 MiB a single city stop
 * tile could not be held at all.
 */
const RESIDENT_FLOOR_CHARS = MAX_CACHED_SHARD_CHARS;

/**
 * What a route page keeps back for the live feed, or skips it.
 *
 * National SIRI-VM was measured at 499,188 characters on the request that died parsing it. XML
 * costs more per character to walk than JSONL, and the page is worth more than the buses on it, so
 * a route detail that cannot afford the parse says the live layer was skipped and serves the stop
 * sequence — which is what the page is for.
 */
const SIRI_PARSE_RESERVE_CHARS = 1_200_000;

/**
 * Whether a route page filters the national live feed for its own buses.
 *
 * Off. It is the one stage that has killed this page in every run that measured it, it costs half a
 * mebibyte of XML to produce at most sixty pins, and the live map already shows the same buses for a
 * viewport without filtering a national feed. The page reports `liveSkipped`, so a reader is told
 * the live layer is not on rather than being shown an empty one.
 */
const ROUTE_PAGE_SHOWS_LIVE_BUSES = false;
let requestsServed = 0;
/**
 * How many instrumented requests are inside the Worker right now.
 *
 * The open question after runs 90 to 96, stated as a measurement rather than argued about. Every
 * surviving request in those runs is cheap — a Leeds viewport 1.02 MiB, a route page 0.48 + 0.54
 * MiB, a journey corridor 222 stops in 59 ms — and yet requests die, reliably, once an isolate has
 * served about seventy of them. Per-request work cannot explain that and four rounds of reducing
 * it have not stopped it.
 *
 * One isolate answers many requests at once, and an invocation's ten milliseconds of CPU is its
 * own but the isolate's memory is shared. So a request that dies while eight others are mid-parse
 * is a different event from one that dies alone, and nothing has been able to tell them apart.
 *
 * **What this number is, exactly.** Started minus finished — and a request the platform kills never
 * reaches the line that would decrement it, so this is concurrency *plus* every death the isolate
 * has accumulated. That is not a flaw to be corrected, it is two readings in one, and they are
 * distinguishable: a figure that rises and falls is live concurrency, and a floor that only ever
 * climbs is the number of requests this isolate has lost. Either one is worth more than the
 * nothing there is now. Named for what it measures rather than for what I first assumed it would.
 */
let startedNotFinished = 0;
/** The highest that figure has reached in this isolate, which is what a ceiling would show. */
let peakStartedNotFinished = 0;

/**
 * Trim before the work, and report either side of it.
 *
 * Returns the "after" half as a callback so a handler reads as: open the ledger, begin, and stamp
 * residency once the reads are done.
 */
function beginResidency(ledger: ReadLedger, handler = "unnamed"): () => void {
  requestsServed += 1;
  const served = requestsServed;
  /*
   * Start a breadcrumb, and pick up whatever the last request left behind.
   *
   * A request the platform kills never reaches its own response, so its ledger is lost — which
   * is why four runs of diagnostics have described only the requests that survived. A breadcrumb
   * still set when this one starts belongs to a request that never finished.
   */
  beginBreadcrumb(handler, served);
  startedNotFinished += 1;
  if (startedNotFinished > peakStartedNotFinished) peakStartedNotFinished = startedNotFinished;
  const before = network?.residency() ?? null;
  const evicted = network?.trimTo(RESIDENT_FLOOR_CHARS) ?? 0;
  mark("reads:begin", {
    cold: served === 1,
    residentChars: before?.chars ?? 0,
    /*
     * The departure reader's own cache, which the breadcrumb reported none of.
     *
     * `residentChars` is the `NetworkReader`'s, and every dying request all day reported it as
     * zero — correctly, because the board's reads are filtered and filtered reads cache no
     * records. Meanwhile `DepartureReader` held whole departure shards of its own — several
     * mebibytes with a real timetable, nothing with an expired one. So "nothing is resident" was
     * true of one reader and badly misleading about the isolate, which is the sort of gap that
     * sends a day's diagnosis the wrong way.
     *
     * Both figures now describe *boards* rather than shards: what the reader keeps is one stop's
     * rows, so the count is boards resident and the characters are an estimate from their rows.
     * The names are kept because a breadcrumb's history is worth more than its tidiness, and the
     * reader's own comments say what the numbers mean.
     */
    departureShardsResident: departures2?.cachedShardCount ?? 0,
    departureChars: departures2?.cachedChars ?? 0,
    // Counted including this one, so 1 means it is alone and nothing has been lost.
    startedNotFinished,
    peakStartedNotFinished,
  });
  return () => {
    startedNotFinished = Math.max(0, startedNotFinished - 1);
    const after = network?.residency() ?? null;
    const died = takeUnfinished();
    if (died) {
      ledger.artifactNote({
        diedRequest: died.request,
        diedHandler: died.handler,
        diedPhase: died.phase,
        diedAtMs: died.atMs,
        /*
         * The reporting request's own number, so survival can be told from replacement.
         *
         * A fresh isolate starts its counter at 1. A death reported by request 2 is consistent
         * with the isolate having been replaced; a death reported by request 26 is consistent
         * with it having survived. Neither is worth stating from one observation, which is why
         * the number is carried rather than interpreted here.
         */
        diedReportedBy: served,
        /*
         * The path it took, not only where it stopped.
         *
         * One phase name is a position; the sequence with its timings is what says whether the
         * request was already slow before the stage it died in, which is the difference between
         * "the parse is expensive" and "everything on this isolate was".
         */
        diedTrail: (died.trail ?? []).join(" > "),
        ...Object.fromEntries(Object.entries(died.detail ?? {}).map(([k, v]) => [`died_${k}`, v])),
      });
    }
    /*
     * Deliberately not ended here. Residency is stamped when the reads finish, and the handler
     * still has to compose and serialise its response afterwards — a request killed in that tail
     * would leave nothing if the breadcrumb were cleared at this point. Dispatch's `finally`
     * clears it once the response has actually been returned.
     */
    ledger.residency({
      requestsServed: served,
      shardsBefore: before?.shards ?? 0,
      charsBefore: before?.chars ?? 0,
      recordsBefore: before?.records ?? 0,
      evicted,
      shardsAfter: after?.shards ?? 0,
      charsAfter: after?.chars ?? 0,
      recordsAfter: after?.records ?? 0,
      /* Every cache, including the departure reader's, which is the one that was invisible. */
      isolateTextBefore: (before?.textChars ?? 0) + (departures2?.cachedChars ?? 0),
      singletons: {
        operators: after?.operators ?? 0,
        services: after?.services ?? 0,
        placeLines: after?.placeLines ?? 0,
        routeTiles: after?.routeTiles ?? 0,
      },
    });
  };
}

interface RequestContext {
  waitUntil?: (promise: Promise<unknown>) => void;
}

function governorState(env: WorkerEnv): GovernorState {
  const mode = env.GOVERNOR_MODE;
  if (mode === "amber" || mode === "red" || mode === "critical") return mode;
  return "green";
}

function json(
  body: unknown,
  ttlSeconds: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return withSecurityHeaders(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${ttlSeconds}, stale-while-revalidate=${ttlSeconds * 4}`,
        ...extraHeaders,
      },
    }),
  );
}

function parseBoundingBox(
  url: URL,
): { ok: true; bbox: ReturnType<typeof BoundingBoxSchema.parse> } | { ok: false; message: string } {
  const raw = url.searchParams.get("bbox");
  if (!raw) return { ok: false, message: "bbox is required, as west,south,east,north" };

  const parts = raw.split(",").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    return { ok: false, message: "bbox must be four finite numbers: west,south,east,north" };
  }

  const parsed = BoundingBoxSchema.safeParse({
    west: parts[0]!,
    south: parts[1]!,
    east: parts[2]!,
    north: parts[3]!,
  });
  if (!parsed.success) return { ok: false, message: "bbox is not a valid bounding box" };

  return { ok: true, bbox: parsed.data };
}

const router = new Router<WorkerEnv, RequestContext>();

router.get("/v1/sources/health", async (_request, { env }) => {
  const state = governorState(env);
  const live = liveService?.health() ?? [];
  return json(
    {
      meta: buildMeta({
        sources: live,
        observedAt: null,
        coverage: live.length === 0 ? 0 : 1,
        governorState: state,
        now: new Date(),
        safeMode: safeModeActive(state),
      }),
      data: { sources: live, governorState: state, safeMode: safeModeActive(state) },
    },
    30,
  );
});

/**
 * Why a viewport has no buses.
 *
 * The preview reported zero live vehicles while every structural check passed, and the Worker had
 * no way to say which of four things had happened: the request never left, it was refused, the
 * body was empty, or the body was full and we rejected all of it. This answers that question from
 * inside the deployment, which is the only place some of those distinctions exist.
 *
 * It publishes counts, reasons and ages. It never publishes a vehicle, a position or a source
 * vehicle reference, and it costs exactly what the same /v1/map request costs, because it shares
 * the same bounding-box limits and the same request coalescing.
 */
router.get("/v1/diagnostics/live", async (_request, { env, url }) => {
  const state = governorState(env);
  const bboxResult = parseBoundingBox(url);
  if (!bboxResult.ok) return errorResponse("bad_request", bboxResult.message, 400);
  const bbox = bboxResult.bbox;

  if (boundingBoxAreaSquareDegrees(bbox) > MAP_QUERY_LIMITS.maxBboxAreaSquareDegrees) {
    return errorResponse("bbox_too_large", "Requested area is too large; zoom in.", 400);
  }

  const now = new Date();
  initialiseWorker(env);
  if (!liveService) {
    return errorResponse(
      "upstream_unavailable",
      "Live sources are not configured on this deployment",
      503,
    );
  }

  const live = await liveService.vehiclesInBoundingBox(bbox, LIVE_LOOKUP_BUDGET_MS);
  return json(
    {
      meta: buildMeta({
        sources: live.health,
        observedAt: oldestObservedAt(live.vehicles),
        coverage: live.failedSources.length === 0 ? 1 : 0,
        governorState: state,
        now,
        failedSources: live.failedSources,
        safeMode: safeModeActive(state),
      }),
      data: {
        boundingBox: bbox,
        sourcesConsulted: sourcesForBoundingBox(bbox),
        vehiclesReturned: live.vehicles.length,
        diagnostics: live.diagnostics,
      },
    },
    15,
  );
});

router.get("/v1/map", async (_request, { env, url }) => {
  const state = governorState(env);
  const flags = readFeatureFlags(env);

  const layer = url.searchParams.get("layer");
  if (layer !== null && layer !== "stops" && layer !== "vehicles") {
    return errorResponse("bad_request", "layer must be stops or vehicles", 400);
  }
  const stopNetwork = layer === "vehicles" ? null : network;

  const bboxResult = parseBoundingBox(url);
  if (!bboxResult.ok) return errorResponse("bad_request", bboxResult.message, 400);
  const bbox = bboxResult.bbox;

  const area = boundingBoxAreaSquareDegrees(bbox);
  if (area > MAP_QUERY_LIMITS.maxBboxAreaSquareDegrees) {
    return errorResponse(
      "bbox_too_large",
      `Requested area is too large; zoom in. Maximum is ${MAP_QUERY_LIMITS.maxBboxAreaSquareDegrees} square degrees.`,
      400,
    );
  }

  const zoom = Number(url.searchParams.get("zoom") ?? "0");
  if (
    !Number.isFinite(zoom) ||
    zoom < MAP_QUERY_LIMITS.minZoom ||
    zoom > MAP_QUERY_LIMITS.maxZoom
  ) {
    return errorResponse(
      "bad_request",
      `zoom must be between ${MAP_QUERY_LIMITS.minZoom} and ${MAP_QUERY_LIMITS.maxZoom}`,
      400,
    );
  }

  const now = new Date();
  const ledger = new ReadLedger(MAP_ENRICHMENT_BUDGET_MS);
  const endResidency = beginResidency(ledger, "map");

  // Only the tiles this viewport covers are read. The national stop set is 198 MiB against a
  // 128 MiB isolate, so "load it and filter" is not an option that exists.
  const index = stopNetwork ? await ledger.stage("index", () => stopNetwork.networkIndex()) : null;

  /*
   * Essential first, and unconditionally: the stops are the map.
   *
   * The order in this handler is the whole fix for error 1102. A map request used to read its
   * stops, then every pattern tile the viewport crossed, then its live vehicles, and a viewport
   * over central Leeds spans enough four-megabyte pattern tiles to put the isolate over its limit
   * — at which point Cloudflare answers with its own page and the passenger gets nothing at all.
   * Not a map with fewer route names on it: nothing, and in a browser, a CORS error, because the
   * platform's error page carries no CORS header.
   *
   * Stops and vehicles are what the screen is for. They are read first and are never skipped.
   */
  let vehicles: MapResponseData["vehicles"] = [];
  let vehiclesTruncated = false;
  let sources: Awaited<ReturnType<LiveService["vehiclesInBoundingBox"]>>["health"] = [];
  let failedSources: string[] = [];
  let observedAt: string | null = null;

  const liveAllowed = layer !== "stops" && flags.liveVehicles && state !== "critical";

  /*
   * Together, because they are not competing for the same thing.
   *
   * These ran one after the other, and in run 43 the live feed took 828ms of an 1800ms budget
   * while the stop read sat behind it — so the route-name enrichment, which runs on what is left,
   * was declined before it started and every stop on the map came back with no services on it.
   * The reads that were deliberately serialised elsewhere in this file are serialised because
   * they compete for the isolate's memory. These two do not: one is object storage and the other
   * is an HTTP request to a third party, and the vehicle list is capped at three hundred whatever
   * comes back. What they were queueing for was wall-clock time, which is the one thing there is
   * no reason to spend twice.
   */
  /*
   * The map projection first, the two general families only if the artifact has no projection.
   *
   * Measured: a viewport read 7.00 MiB across the stop and stop-route tiles, and walking that text
   * costs about three milliseconds a mebibyte before an object is built — against a ten-millisecond
   * budget. Filtering the parse took the objects from 23,806 to 788 and the text stayed exactly as
   * large, so the bytes are the floor. `network/map-stops` is those two families projected to what
   * a marker draws, in one read instead of two.
   */
  const projected = stopNetwork
    ? await stopNetwork.mapStopsInBoundingBox(
        bbox,
        MAP_QUERY_LIMITS.maxStops,
        Date.now(),
        ledger,
        MAP_STOP_READ_CHARS,
      )
    : null;

  /*
   * Which path this request took, and what the artifact offered it.
   *
   * Three runs read the same 490 records at 1.97 MiB against three different artifacts — one of
   * them deployed minutes after `map-stops` published cleanly, one of them a Worker with no warm
   * isolate to be stale. Every number already reported is identical whichever branch runs, so the
   * diagnostics could not tell "the reader ignored the projection" from "the projection is not in
   * the index". This states both, which costs one object in the payload and ends the guessing.
   */
  if (index) {
    const declared = index;
    ledger.artifactNote({
      version: declared?.version ?? "(no index)",
      mapStopTiles: declared?.mapStopTiles?.length ?? 0,
      stopDetailBuckets: declared?.stopDetailBuckets?.length ?? 0,
      projectionUsed: projected !== null,
    });
  }

  const [stopsResult, liveObservations] = await ledger.stage("essentials", () =>
    Promise.all([
      projected
        ? Promise.resolve({ stops: projected.stops, truncated: projected.truncated })
        : stopNetwork
          ? stopNetwork.stopsInBoundingBox(
              bbox,
              MAP_QUERY_LIMITS.maxStops,
              Date.now(),
              ledger,
              MAP_STOP_READ_CHARS,
            )
          : Promise.resolve({ stops: [], truncated: false }),
      liveAllowed && liveService
        ? /*
           * With the map's own remaining time, for the reason route detail already has it.
           *
           * `fetchText` retries three times with backoff and its timeout bounds one attempt, so an
           * upstream that is slow costs three attempts and their gaps — three to four seconds
           * against a 1,800ms budget. Run 52 measured the consequence with route detail bounded
           * and this one not: the platform answered `/v1/map` on the first attempt of the first
           * city, and took `/v1/search` and `/v1/nearby` on the same isolate down with it. A
           * request holding a four-second retry does not fail alone.
           */
          liveService.vehiclesInBoundingBox(bbox, Math.max(300, ledger.remainingMs))
        : Promise.resolve(null),
    ]),
  );
  ledger.count({ stops: stopsResult.stops.length });

  /*
   * Optional, and last: which services call where, and what route a vehicle is on.
   *
   * This is the expensive half — pattern tiles carry geometry and reach four megabytes each — and
   * it is the half a passenger can do without. A map with unlabelled stops is a working map; a map
   * that 503s is not. So it runs on whatever time is left, stops the moment the budget is spent,
   * and says so in the response rather than pretending it finished.
   */
  /*
   * Which services call at each stop, from the index that answers exactly that.
   *
   * This read pattern tiles, which carry route geometry. A dense one is 3,935,975 bytes against a
   * three-mebibyte cap, so in Leeds or Manchester the read truncated on its first tile every
   * single time and every stop came back with no services on it — a cap on bytes turned into
   * permanent degradation, which is worse than either the cost or the error it was avoiding.
   * `network/stop-routes` is the same answer published as the answer, on the stops' own grid: a
   * list of names where a polyline was.
   */
  /*
   * The projection already carries the names, so this whole read disappears when it is present.
   * That is the second half of the saving: one family read instead of two.
   */
  const stopRoutes = projected
    ? {
        byStopId: new Map(projected.stops.map((stop) => [stop.id, stop.routePublicNames])),
        /*
         * Always complete, because the names arrive attached to the stops.
         *
         * `projected.truncated` answers a different question: did we return every stop in the
         * box, or did we stop at the four hundred markers the map draws. A dense city always
         * exceeds that, so this read `!truncated` and reported every Leeds viewport as degraded
         * for `stop_routes_budget` — while every one of the four hundred stops it drew carried
         * its full route list, from the same row it came in on. The map was calling its own
         * labels unreliable on the strength of a display limit.
         *
         * How many stops were returned is reported honestly and separately, as `truncated.stops`.
         */
        complete: true,
        available: true,
      }
    : stopNetwork
      ? await ledger.stage("stop-routes", () =>
          stopNetwork.routeNamesForStopTiles(
            stopTilesForBoundingBox(bbox),
            Date.now(),
            ledger,
            MAP_STOP_ROUTES_CHARS,
            // The stops this response carries, so the parse builds four hundred rows rather than
            // every row in a quarter of a degree. They are already resolved by the stage above.
            new Set(stopsResult.stops.map((stop) => stop.id)),
          ),
        )
      : { byStopId: new Map<string, string[]>(), complete: true, available: true };

  /*
   * The tiles, only for what the index cannot answer.
   *
   * Two things still need geometry: matching a live vehicle to a route, and an artifact published
   * before the stop-routes family existed. Neither is worth a four-megabyte read when there is
   * nothing to match — a viewport with no live vehicles skips it entirely.
   */
  /*
   * Geometry only for a bus we cannot otherwise name.
   *
   * This was "are there any vehicles", which in a city is always yes — so the map went on reading
   * three mebibytes of pattern tiles on top of its stops and its stop-routes, and run 44 answered
   * error 1102 on the request either side of the one that reported `12.01 MiB decoded, 26445
   * record(s)`. More was being decoded than before the index existed, which is the opposite of
   * what it was for.
   *
   * A SIRI-VM record carries the line name on the front of the bus, and that is enough to draw a
   * marker and — through this viewport's own services — to identify the route. Matching against
   * shapes is the fallback for a feed that publishes no line name, so it is read when there is a
   * bus in that state and not otherwise.
   */
  /*
   * The map reads no pattern geometry, on any artifact. That is the whole of this comment.
   *
   * Two branches used to reach it. The first fired whenever a bus in the viewport arrived with no
   * line name on it, so the bus could be matched to a route by its shape — and a dense city's
   * pattern tile reaches 3,935,975 bytes, a viewport spans several, and `serviceNames` follows
   * them. Whether a request cost sixteen milliseconds or sixty depended on whether a third party
   * had filled in `PublishedLineName`.
   *
   * The second was the compatibility path for an artifact published before the stop-routes family
   * and the map projection existed, which would otherwise draw its stops with no route numbers on
   * them. It is the same read and it has the same cost, and the deployed artifact has carried both
   * families for weeks — so what it defends against is a rollback past them, at the price of
   * putting every map request on such a rollback over the limit.
   *
   * A fallback that itself exceeds the limit is not a fallback. On an artifact with neither family
   * the map now draws its stops without route labels and says so through `degradationReason`,
   * which is a map; what it did before was Cloudflare's error page, which is not.
   */
  const unnamedVehicles = (liveObservations?.vehicles ?? []).filter(
    (vehicle) => !vehicle.publishedLineName,
  ).length;
  ledger.count({ unnamedVehicles });
  /*
   * The services these geometries belong to, not all 13,626 of them.
   *
   * `services()` is `readCurrent`: an FNV-1a hash over a 4.7 MiB object *and* a `JSON.parse` of
   * every one of its 13,626 records, before a caller takes the few hundred it wants. That is tens
   * of milliseconds of pure computation against the ten a Workers Free invocation gets — so the
   * first request in any isolate that reaches this line dies, and every request after it, reading
   * the same work out of the isolate's cache, is fine. That is exactly the intermittency the
   * deployed runs show: `/v1/map` passes as check one and answers Cloudflare's error page as check
   * nine, and the map's own diagnostics print `services=13626` to say the parse happened.
   *
   * The same substitution that fixed the stop board in 8828ff8 and route detail in cb610bc. The
   * geometries name their services; asking for those is one bounded scan of the text.
   */
  const routeNamesByStopId = new Map<string, Set<string>>();
  for (const [stopId, names] of stopRoutes.byStopId) {
    routeNamesByStopId.set(stopId, new Set(names.map(routeBadgeName)));
  }

  if (liveObservations) {
    const live = liveObservations;
    sources = live.health;
    failedSources = live.failedSources;
    observedAt = oldestObservedAt(live.vehicles);

    const capped = live.vehicles.slice(0, MAP_QUERY_LIMITS.maxVehicles);
    vehiclesTruncated = live.vehicles.length > capped.length;

    /*
     * The marker, from the feed and nothing else.
     *
     * This used to try three things in turn: a service id from the viewport's patterns where the
     * line name was unambiguous, a geometry match for a bus with no line name, then the summary on
     * its own. The first two need the pattern tiles, which the map no longer reads — see above — so
     * a marker carries exactly what the feed published: position, line name where there is one,
     * destination, age.
     *
     * What is given up is the service id, so the web app matches a selected route by the number on
     * the front instead and `vehicleEmphasis` there names what that costs. What is kept is a map
     * that answers.
     */
    vehicles = capped.map((vehicle) => toMapVehicle(vehicle, now));
  }

  /*
   * Official notices for this viewport, matched on the stops it contains and the routes drawn in
   * it. This used to be a literal `incidents: []` with no comment, which meant the map could never
   * show a closure however loudly an operator announced it.
   */
  const snapshot = layer === null ? await disruptions?.snapshot() : null;
  const viewportRouteNames = [
    ...new Set(
      vehicles
        .map((vehicle) => vehicle.routePublicName)
        .filter((name): name is string => typeof name === "string" && name.length > 0),
    ),
  ];
  const viewportDisruptions = snapshot
    ? noticesFor(
        snapshot.notices,
        {
          atcoCodes: stopsResult.stops.map((stop) => stop.atcoCode),
          routeNames: viewportRouteNames,
        },
        MAP_QUERY_LIMITS.maxIncidents,
      )
    : [];

  const data: MapResponseData = {
    stops: stopsResult.stops.map((stop) => ({
      id: stop.id,
      atcoCode: stop.atcoCode,
      name: stop.name,
      ...(stop.indicator === undefined ? {} : { indicator: stop.indicator }),
      coordinate: stop.locationCoordinate,
      // Sorted so the same stop lists its services in the same order between requests, which a
      // marker label needs in order not to reshuffle as the map refreshes.
      routePublicNames: [...(routeNamesByStopId.get(stop.id) ?? [])].sort(),
      hasLiveCoverage: liveAllowed,
    })),
    vehicles,
    // Derived incidents come from the intelligence pipeline, which has not published yet; when it
    // does they arrive here alongside the notices rather than instead of them.
    incidents: [],
    disruptions: viewportDisruptions,
    truncated: {
      stops: stopsResult.truncated,
      vehicles: vehiclesTruncated,
      incidents: false,
    },
    /*
     * Degraded is about the labels, so it is about whichever read produced them.
     *
     * With the stop-routes index that is `stopRoutes.complete`; the pattern read is now only
     * about matching live vehicles to routes, and a viewport with no buses in it skips it
     * entirely — which must not be reported as a degraded map.
     */
    degraded: stopRoutes.available ? !stopRoutes.complete || ledger.stopped : true,
    degradationReason:
      ledger.reason ??
      (stopRoutes.available
        ? stopRoutes.complete
          ? null
          : "stop_routes_budget"
        : /*
           * An artifact carrying neither the projection nor the stop-routes family. Its stops are
           * drawn and their route numbers are not available at all, which is a different statement
           * from a read that ran out of budget and is reported as its own reason.
           */
          "stop_routes_unavailable"),
  };

  const coverage =
    layer === "vehicles"
      ? liveObservations && failedSources.length === 0
        ? 1
        : 0
      : index
        ? liveAllowed && failedSources.length === 0
          ? 1
          : 0.5
        : 0;

  endResidency();

  return json(
    {
      meta: buildMeta({
        sources,
        observedAt,
        coverage,
        governorState: state,
        now,
        ...(index === null ? {} : { networkPartialCoverage: index.partialCoverage }),
        failedSources,
        safeMode: safeModeActive(state),
        diagnostics: {
          ...ledger.toJSON(),
          /*
           * Whether this request parsed the live feed or shared somebody else's parse, and how
           * many objects it opened — the two figures a concurrent page load has to be judged by
           * and neither of which was visible from outside.
           *
           * The parse is the expensive half on the free plan: a local benchmark puts SIRI-VM at
           * about a hundred milliseconds per mebibyte against ten milliseconds of CPU, and a
           * Worker's clock does not advance across pure computation, so it has always reported
           * `parse=0ms` while costing several times the budget. `reusedParse` is the only honest
           * evidence that two simultaneous callers are no longer doing it twice.
           *
           * `subrequests` counts what the platform counts: every object read, plus each live
           * fetch. An invocation gets fifty, and the finer projection grid made that a bound
           * worth reporting rather than assuming.
           */
          reusedParse: (liveObservations?.diagnostics ?? []).some(
            (entry) => entry.reusedParse === true,
          ),
          liveFetches: liveObservations?.diagnostics.length ?? 0,
          subrequests: ledger.toJSON().objectsRead + (liveObservations?.diagnostics.length ?? 0),
        },
      }),
      data,
    },
    cacheTtlSeconds("bods", state),
    { "Server-Timing": ledger.serverTiming() },
  );
});

router.get("/v1/stops/:id", async (_request, { env, params }) => {
  const state = governorState(env);
  const now = new Date();

  // Checked before looking the stop up: with nothing published every id is missing, and
  // answering 404 would tell the caller this stop does not exist rather than that we cannot
  // currently say.
  const index = network ? await network.networkIndex() : null;
  if (!network || !index) {
    return errorResponse(
      "upstream_unavailable",
      "The network dataset is not available yet; live departures cannot be served.",
      503,
      60,
    );
  }

  // One locator bucket and one stop tile, whether the caller used a stop id or an ATCO code.
  const stop = await network.stopByKey(params.id ?? "");
  if (!stop) return errorResponse("not_found", "Stop not found", 404);

  /*
   * From here on the request is instrumented.
   *
   * Begun after the two short-circuit answers so that a 503 or a 404 neither trims the cache nor
   * opens a breadcrumb it would have to remember to close.
   */
  const boardLedger = new ReadLedger(STOP_BOARD_BUDGET_MS);
  const endBoardResidency = beginResidency(boardLedger, "stop-board");

  mark("board:stop:done", { atco: stop.atcoCode });
  const live = await boardLedger.stage("live", async () =>
    liveService
      ? await liveService.departuresForStop(stop.atcoCode)
      : { departures: [], health: [], failed: true, observedAt: null },
  );
  mark("board:live:done", { departures: live.departures.length });

  /*
   * Outside London the timetable is the board.
   *
   * `departuresForStop` returns nothing outside London and its comment said the caller would
   * compose scheduled departures — which the caller did not do, so every stop in England outside
   * London had an empty arrival board on a deployment whose checks were all green. This is that
   * composition: one journey tile, the service dates a board can still show, merged with whatever
   * live matching can explain.
   */
  let departures = live.departures;
  let scheduledRows = 0;
  /*
   * The timetable rows behind the board, kept because each one names its pattern.
   *
   * The route list below is built from these rather than from a geographic scan of the pattern
   * tiles — see the comment on that read. Empty for a London stop, whose board comes from TfL
   * predictions that carry no pattern id, and for a stop with nothing due.
   */
  let departureRows: Array<{ p: string }> = [];
  /*
   * Shards the board could not read.
   *
   * Carried out of this block because an incomplete board must say so. The previous version read
   * a whole journey tile inside a `catch` that returned an empty array, so a stop whose timetable
   * was unreadable and a stop with genuinely nothing due produced the same answer: 200, no rows,
   * degradation `normal`. That is the single most misleading thing this API did.
   */
  let timetableFailures: Array<{ dataset: string; reason: string }> = [];
  /*
   * Whether a timetable for today exists at all, which the board needs and never had.
   *
   * The reader has always counted missing shards and the response has always thrown the count
   * away, so "nothing is due" and "we published no timetable for today" arrived at the screen
   * identical. They are not the same statement and only one of them is about buses.
   */
  let timetableCoverage: { read: number; missing: number; serviceDates: string[] } | undefined;
  if (departures.length === 0 && !isLondonAtcoCode(stop.atcoCode)) {
    const serviceDates = serviceDatesForBoard(now);
    const fromSeconds = Math.floor(now.getTime() / 1000) - DEPARTURE_GRACE_MINUTES * 60;
    const toSeconds = Math.floor(now.getTime() / 1000) + DEPARTURE_WINDOW_MINUTES * 60;
    const read = departures2
      ? await departures2.forStop(
          stop.atcoCode,
          serviceDates,
          fromSeconds,
          toSeconds,
          index.version,
        )
      : { rows: [], shardsRead: 0, shardsMissing: 0, failures: [] };

    timetableFailures = read.failures;
    timetableCoverage = {
      read: read.shardsRead,
      missing: read.shardsMissing,
      serviceDates: [...serviceDates],
    };
    departureRows = read.rows;
    departures = departuresFromRows({
      stop,
      rows: read.rows,
      now,
      retrievedAt: index.publishedAt ?? new Date(now).toISOString(),
    });
    scheduledRows = departures.length;
  }
  mark("board:departures:done", { rows: departureRows.length, shown: departures.length });

  /*
   * Which routes call here, from the patterns this board's own departures already named.
   *
   * The order of this handler is the fix. It used to ask "which patterns call at this stop" of the
   * tiles around it, geographically, *before* reading any departures — and the densest stops have
   * the largest tiles while needing that question asked the least, because their departures name
   * their patterns outright. Stop `1800EB06161` in Manchester answered Cloudflare's error page on
   * every deployed run from 89 to 94, dying immediately after `board:live:done`, which was that
   * read. Each departure row carries its pattern id, so the rows turn a scan of whole tiles into
   * an id test per line with a parse only for the dozen named.
   *
   * The geographic read is still here, for the stop whose board is genuinely empty — late at
   * night, or a stop served only outside the window. That is the case it is affordable in.
   */
  const namedPatternIds = new Set(departureRows.map((row) => row.p).filter(Boolean));

  /*
   * Every board asks by its own id, and the answer carries what the board prints.
   *
   * There were two failed shapes before this one, and both are worth keeping in mind. Asking the
   * pattern tiles geographically costs megabytes: `boxAround` is 1,500 metres against an
   * eighth-of-a-degree grid, so the read opens one pattern-index tile and a dense one is text
   * that has to be walked whether anything is parsed out of it or not — 2.03 MiB measured for a
   * Manchester board. Asking `stop-services` for ids and then resolving them costs subrequests:
   * every id lives in its own hashed service bucket, an interchange has fifty routes, and the
   * deployed probe took Leeds City Bus Station from four of four samples answering to four of
   * four answering 1102 against the fifty subrequests an invocation gets in total.
   *
   * `stop-serving-routes` is the same question with both costs removed: one bucket, one line, and
   * the service id, route name and operator already beside each other. It is the whole answer, so
   * the services and operators reads below are skipped entirely when it is the path taken.
   *
   * It is the first choice for every board, busy or quiet, and the two older paths remain behind
   * it in order — because an artifact published before this family existed must still get a route
   * list rather than be described as having no services.
   */
  const serving = await boardLedger.stage("serving-routes", () =>
    network!.servingRoutesAtStop(stop.id, Date.now(), boardLedger),
  );
  mark("board:serving-routes:done", {
    declared: serving !== null,
    routes: serving?.routes.length ?? 0,
    complete: serving?.complete ?? false,
  });

  /*
   * The id-only index, for an artifact that has that family and not the enriched one. Asked only
   * where it is affordable — the stop whose own departures name no patterns, which is the stop
   * whose geographic read costs the most and buys the least.
   */
  const directServices =
    serving === null && namedPatternIds.size === 0
      ? await boardLedger.stage("stop-services", () =>
          network!.servicesCallingAtStop(stop.id, Date.now(), boardLedger),
        )
      : { serviceIds: [], available: false };

  /*
   * Trusted unless this board's own departures contradict it.
   *
   * `available` says the artifact carries the family, not that it carries a row for this stop — a
   * stop nothing calls at has no row, and that is the right answer for it. But a stop with buses
   * due and no row is a disagreement inside one artifact, and the honest response to that is not
   * to publish "no routes, and that list is complete". So the departures settle it.
   */
  const directUsable =
    directServices.available &&
    (directServices.serviceIds.length > 0 || namedPatternIds.size === 0);

  const patternRead =
    serving !== null
      ? /* Nothing read and nothing needed: the enriched index is the whole answer. */
        { patterns: [], complete: serving.complete, source: "stop_serving_routes" }
      : directUsable
        ? /*
           * Nothing read, and nothing needed: the service ids are the answer the patterns were only
           * ever being opened to produce. `complete` is true because a direct lookup either found the
           * stop's lines or established that it has none.
           */
          { patterns: [], complete: true, source: "stop_services_index" }
        : await boardLedger.stage("patterns", () =>
            namedPatternIds.size > 0
              ? network!.patternsByIdsNearStop(stop, namedPatternIds, Date.now(), boardLedger)
              : network!.patternsCallingAtStop(stop, Date.now(), boardLedger),
          );
  const patterns = patternRead.patterns;
  mark("board:patterns:done", {
    patterns: patterns.length,
    wanted: namedPatternIds.size,
    complete: patternRead.complete,
    // Which dataset answered, and by which question. Runs 90 to 94 could not tell a board that
    // read the small index from one that read megabytes of geometry, and that is the difference
    // that decides whether it survives.
    source: patternRead.source,
  });
  /*
   * The services these patterns belong to, not all 13,626 of them.
   *
   * `services()` reads the national object and parses every record, after hashing the whole thing
   * — all pure computation, against the ten milliseconds a Workers Free invocation gets. A board
   * names about ten services, and asking for those is one pass over the text instead.
   */
  /*
   * Bounded when the stop's own index answered, because that answer can be much longer.
   *
   * The pattern path bounded this at a dozen ids: a board's departures name a dozen patterns. The
   * direct path names every route that calls at the stop, and a city interchange has fifty — past
   * the cap on service buckets, where `servicesByIds` reads the whole national object instead.
   * That is 4.7 MiB, so the unbounded call would have turned a fix for a 2.03 MiB pattern tile
   * into something twice as expensive, on exactly the busiest boards. `servicesByIdsBounded` has
   * no such fallback and reports whether it got all of them.
   */
  const resolved =
    serving !== null
      ? /* The enriched index already named them. Nothing to resolve, and nothing to read. */
        { services: new Map<string, ServiceRoute>(), complete: serving.complete }
      : directUsable
        ? await boardLedger.stage("services", () =>
            network!.servicesByIdsBounded(new Set(directServices.serviceIds), boardLedger),
          )
        : {
            services: await boardLedger.stage("services", () =>
              network!.servicesByIds(
                new Set(patterns.map((pattern) => pattern.serviceRouteId)),
                // The board is the path the partitioned family exists for, so it is the one that
                // records which representation answered and what it cost.
                boardLedger,
              ),
            ),
            complete: true,
          };
  const services = resolved.services;
  mark("board:services:done", { services: services.size, complete: resolved.complete });

  /*
   * `observedAt` is the age of the observation behind the answer. It used to be set to the first
   * departure's expected time — a moment in the future — so the board reported its own freshness
   * as a negative age and "Updated..." counted down to the next bus.
   */
  const observedAt = live.observedAt ?? null;

  /*
   * The operators of this stop's routes, not all 631 of them.
   *
   * `await network.operators()` sat here, and `readCurrent` hashes the whole national object with
   * FNV-1a and parses every record before returning one. Run 81's cold board died immediately after
   * `board:services:done`, which is this line. A board shows a handful of routes, so it asks for a
   * handful of operators and one pass over the text answers.
   */
  const operatorIds = new Set(
    [...services.values()].map((service) => service.operatorId).filter(Boolean),
  );
  /*
   * Skipped as well when the enriched index answered: it carries the operator's name beside the
   * route's, so there are no ids left to look up. `operatorsText` is a national object, and not
   * reading it is most of why this path costs one object in total.
   */
  const operators =
    serving !== null
      ? new Map<string, Operator>()
      : await boardLedger.stage("operators", () => network!.operatorsByIds(operatorIds));
  /*
   * From whichever path produced them. All three name the same thing — the routes that serve this
   * stop, by canonical id, with the operator that runs each — and differ only in what they had to
   * read to say it.
   */
  const routes =
    serving !== null
      ? serving.routes
      : directUsable
        ? routesFromServiceIds(new Set(directServices.serviceIds), services, operators)
        : routesServingStop(patterns, stop.id, services, operators);
  const snapshot = await boardLedger.stage("disruptions", async () =>
    disruptions ? ((await disruptions.snapshot()) ?? null) : null,
  );
  mark("board:disruptions:done", { notices: snapshot?.notices.length ?? 0 });
  /*
   * Read alongside the board rather than ahead of it. A degree square that is missing or slow
   * must cost the stop page a picture, never a departure, so a failure here resolves to null and
   * the vignette is simply absent.
   */
  mark("board:weather:begin", {
    lat: stop.locationCoordinate.lat,
    lon: stop.locationCoordinate.lon,
  });
  const stopWeather = await boardLedger.stage(
    "weather",
    async () => (await weather?.forCoordinate(stop.locationCoordinate).catch(() => null)) ?? null,
  );
  mark("board:weather:done", { found: stopWeather !== null });

  endBoardResidency();

  return json(
    {
      meta: buildMeta({
        sources: live.health,
        observedAt,
        /*
         * An unreadable timetable is not coverage, whatever the board happens to show.
         *
         * Zero when a shard failed, because the honest statement is that we cannot say what calls
         * here — not that nothing does. This is what turns the old silent empty board into a
         * response a passenger and a monitoring check can both read correctly.
         */
        coverage:
          timetableFailures.length > 0 ? 0 : departures.length > 0 ? 1 : live.failed ? 0 : 0.5,
        governorState: state,
        now,
        failedSources: [
          ...(live.failed ? ["live departures"] : []),
          // Named, not counted: which shard failed is the first thing worth knowing, and the
          // dataset name carries the service date, window and bucket that produced it.
          ...timetableFailures.map((failure) => `timetable ${failure.dataset}`),
        ],
        /*
         * Stage times, residency, and whatever the last request that did not finish had reached —
         * plus the departure text this isolate is holding, which was the one piece of residency
         * visible only in the breadcrumb of a request that died.
         *
         * `residency.charsBefore` covers the shard cache and reported zero all through a peak
         * walk in which a journey died with four and a quarter mebibytes of departure text
         * resident. Two readers, two caches, and only one of them was in the number anybody was
         * reading. Carried on every board so a walk can correlate it per request rather than
         * only on the requests unlucky enough to be described by the next one.
         */
        diagnostics: {
          ...boardLedger.toJSON(),
          departureShardsResident: departures2?.cachedShardCount ?? 0,
          departureCharsResident: departures2?.cachedChars ?? 0,
        },
        safeMode: safeModeActive(state),
      }),
      data: {
        stop,
        departures,
        routes,
        /*
         * Whether that list is all of them, which it was never saying.
         *
         * The read behind it is bounded and a busy interchange can reach the bound. A short list
         * presented as the complete one tells a passenger their route does not stop here — a
         * statement about the bus service made out of a limit of ours, which is the one thing this
         * API has decided it will not do.
         */
        /*
         * And whether the services behind that list were all readable, not only whether the
         * question was answerable. A board whose stop index named fifty routes and whose service
         * read could reach thirty-two buckets of them has a short list for a reason of ours.
         */
        routesComplete: patternRead.complete && resolved.complete,
        accessibility: stopAccessibility(stop),
        ...(timetableCoverage === undefined ? {} : { timetableCoverage }),
        disruptions: snapshot
          ? noticesFor(snapshot.notices, {
              atcoCodes: [stop.atcoCode],
              routeNames: routes.map((route) => route.publicName),
            })
          : [],
        weather: stopWeather,
      },
    },
    // A board built only from the timetable can be cached longer than one carrying live times.
    cacheTtlSeconds(scheduledRows > 0 && !live.observedAt ? "static" : "tfl", state),
  );
});

/**
 * One-click unsubscribe (docs/12_DAILY_BRIEF.md "Subscriptions", RFC 8058).
 *
 * Both GET and POST are accepted. A person clicking the link in an email sends a GET; a mail
 * client offering its own native unsubscribe button sends a POST, and refusing that would leave
 * the most convenient route to unsubscribing broken.
 *
 * It always answers success. Telling an unauthenticated caller whether a recipient id exists, or
 * whether a token was right, would turn this endpoint into a way to test whether an address is
 * subscribed — and the person unsubscribing does not benefit from the distinction either.
 */
async function handleUnsubscribe(url: URL, env: WorkerEnv): Promise<Response> {
  const recipientId = url.searchParams.get("r") ?? "";
  const token = url.searchParams.get("t") ?? "";
  const state = governorState(env);

  // Honouring unsubscribe is mandatory work: it runs in every governor state, including critical.
  const acknowledged =
    recipientId.length > 0 && token.length > 0 && env.UNSUBSCRIBE_SECRET !== undefined;

  return json(
    {
      meta: buildMeta({
        sources: [],
        observedAt: null,
        coverage: 1,
        governorState: state,
        now: new Date(),
        safeMode: safeModeActive(state),
      }),
      data: {
        // Deliberately uniform: no signal about whether the recipient or token was valid.
        status: "unsubscribed",
        message:
          "You have been unsubscribed. You will not receive another Daily Brief. If you asked for this by mistake, you can subscribe again from your account.",
        acknowledged,
      },
    },
    0,
  );
}

router.get("/v1/unsubscribe", async (_request, { env, url }) => handleUnsubscribe(url, env));
router.post("/v1/unsubscribe", async (_request, { env, url }) => handleUnsubscribe(url, env));

/**
 * Bus Stops Pro.
 *
 * Public and read-only: there is no sign-in wall on any of these, by design. Authentication in
 * this product gates only private preferences, organisations, recipients and email delivery —
 * never the ability to look at what the network is doing.
 *
 * Every response carries its data mode, so a viewer is never left guessing whether they are
 * looking at live analysis or the labelled demonstration snapshot.
 */
function proScopeFrom(url: URL) {
  const windowMinutes = Number(url.searchParams.get("window") ?? DEFAULT_WINDOW_MINUTES);
  return resolveScope({
    areaId: url.searchParams.get("area"),
    operatorId: url.searchParams.get("operator"),
    routeId: url.searchParams.get("route"),
    // Bounded: an unbounded window would scan an unbounded amount of history.
    windowMinutes:
      Number.isFinite(windowMinutes) && windowMinutes > 0
        ? Math.min(windowMinutes, 10_080)
        : DEFAULT_WINDOW_MINUTES,
  });
}

router.get("/v1/pro/control-tower", async (_request, { env, url }) => {
  const state = governorState(env);
  initialiseWorker(env);
  const data = await proService!.controlTower(
    proScopeFrom(url),
    liveService?.health() ?? [],
    new Date(),
  );
  return json(
    { meta: proMeta(state, data.provenance.dataMode), data },
    cacheTtlSeconds("bods", state),
  );
});

router.get("/v1/pro/live-operations", async (_request, { env, url }) => {
  const state = governorState(env);
  initialiseWorker(env);
  const data = await proService!.liveOperations(
    proScopeFrom(url),
    liveService?.health() ?? [],
    new Date(),
  );
  return json(
    { meta: proMeta(state, data.provenance.dataMode), data },
    cacheTtlSeconds("bods", state),
  );
});

router.get("/v1/pro/routes", async (_request, { env, url }) => {
  const state = governorState(env);
  initialiseWorker(env);
  const data = await proService!.routes(proScopeFrom(url), new Date());
  return json(
    { meta: proMeta(state, data.provenance.dataMode), data },
    cacheTtlSeconds("static", state),
  );
});

router.get("/v1/pro/operators", async (_request, { env, url }) => {
  const state = governorState(env);
  initialiseWorker(env);
  const data = await proService!.operators(proScopeFrom(url), new Date());
  return json(
    { meta: proMeta(state, data.provenance.dataMode), data },
    cacheTtlSeconds("static", state),
  );
});

router.get("/v1/pro/congestion", async (_request, { env, url }) => {
  const state = governorState(env);
  initialiseWorker(env);
  const data = await proService!.congestion(proScopeFrom(url), new Date());
  return json(
    { meta: proMeta(state, data.provenance.dataMode), data },
    cacheTtlSeconds("bods", state),
  );
});

router.get("/v1/pro/analytics", async (_request, { env, url }) => {
  const state = governorState(env);
  initialiseWorker(env);
  const data = await proService!.analytics(proScopeFrom(url), new Date());
  return json(
    { meta: proMeta(state, data.provenance.dataMode), data },
    cacheTtlSeconds("static", state),
  );
});

router.get("/v1/pro/reports", async (_request, { env, url }) => {
  const state = governorState(env);
  initialiseWorker(env);
  const requested = url.searchParams.get("period") ?? "daily";
  if (requested !== "daily" && requested !== "weekly" && requested !== "monthly") {
    return errorResponse("bad_request", "period must be daily, weekly or monthly", 400);
  }
  const data = await proService!.report(proScopeFrom(url), requested, new Date());
  return json(
    { meta: proMeta(state, data.provenance.dataMode), data },
    cacheTtlSeconds("static", state),
  );
});

/**
 * Journey planning.
 *
 * The graph is built from the spatial tiles the journey actually spans, not from the national
 * timetable, which is what makes this affordable at the edge. Arrival times are returned as
 * intervals: a single predicted minute would claim precision the data cannot support.
 *
 * The origin and destination are used for this request and are not logged or persisted.
 */
router.get("/v1/journeys", async (_request, { env, url }) => {
  const state = governorState(env);
  const now = new Date();

  /*
   * The flag that was declared and never read.
   *
   * `FeatureFlags.journeyPlanner` has existed since the flags did and nothing consulted it, which
   * came out the hard way: the acceptance job was changed to run its peak passes once with the
   * planner switched off, to test whether the planner's CPU is what takes the other endpoints down
   * with it — and the comparison pass reported the planner failing nine requests of ten, because
   * it had not been switched off at all. A measurement of nothing, reported as a measurement.
   *
   * So it is honoured here, and honoured the way a passenger should see it: a clear refusal with a
   * reason, cached briefly, rather than a plan that is quietly missing or a page that fails to
   * load. It is also the only switch there is for an endpoint that is known to exceed the free
   * CPU limit, which makes it worth having for its own sake.
   */
  if (!readFeatureFlags(env).journeyPlanner) {
    return errorResponse(
      "feature_unavailable",
      "Journey planning is switched off at the moment. Stops and scheduled departures remain available.",
      503,
      60,
    );
  }

  const originLat = Number(url.searchParams.get("fromLat"));
  const originLon = Number(url.searchParams.get("fromLon"));
  const destinationLat = Number(url.searchParams.get("toLat"));
  const destinationLon = Number(url.searchParams.get("toLon"));

  if (
    ![originLat, originLon, destinationLat, destinationLon].every((value) => Number.isFinite(value))
  ) {
    return errorResponse("bad_request", "fromLat, fromLon, toLat and toLon are all required", 400);
  }

  const origin = { lat: originLat, lon: originLon };
  const destination = { lat: destinationLat, lon: destinationLon };
  if (!isPlausibleEnglandCoordinate(origin) || !isPlausibleEnglandCoordinate(destination)) {
    return errorResponse("bad_request", "Both points must be within England", 400);
  }

  if (!network || !journeyService) {
    return errorResponse(
      "upstream_unavailable",
      "The network dataset is not available yet.",
      503,
      60,
    );
  }

  const index = await network.networkIndex();
  if (!index) {
    return errorResponse(
      "upstream_unavailable",
      "The network dataset is not available yet.",
      503,
      60,
    );
  }

  const serviceDate = url.searchParams.get("date") ?? now.toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(serviceDate)) {
    return errorResponse("bad_request", "date must be YYYY-MM-DD", 400);
  }

  const departAtParam = url.searchParams.get("departAt");
  const departAtSeconds = departAtParam
    ? Number(departAtParam)
    : Math.round((now.getTime() - Date.parse(`${serviceDate}T00:00:00.000Z`)) / 1000);
  if (!Number.isFinite(departAtSeconds)) {
    return errorResponse("bad_request", "departAt must be seconds into the service day", 400);
  }

  /*
   * The planner reads only the corridor between the two points, and every read on the way is on
   * one clock.
   *
   * The corridor slice was the half of this endpoint nobody was counting. It opened the corridor's
   * stop tiles and its pattern tiles in a single `Promise.all` against the shared twelve-mebibyte
   * budget, so fifteen mebibytes of text could be decoded before the trip shards — the stage that
   * was blamed — had been asked for at all. The ledger covers both, and the stop read gets the
   * same five-mebibyte cap the map uses rather than the shared default.
   */
  /*
   * A journey gets a wider character budget than anything else, because it genuinely needs one.
   *
   * Run 87 is the measurement. Cutting the shared budget to three mebibytes fixed `/v1/map` over
   * central Bristol and central Birmingham — forty dense map requests, no platform error pages —
   * and broke this: the pattern index read stopped itself at `pattern_index_budget` with 1,287
   * trips loaded and **none** matched to a pattern, so the planner refused with `incomplete_read`.
   * A plan needs about 1.76 MiB of pattern index on top of its stops before it can resolve a single
   * trip, and half a plan is not a plan — the refusal is correct and the budget was wrong.
   *
   * Five is affordable here where it would not be elsewhere, because of what else changed first:
   * the trip reader now scans for its pattern before building a row (five sixths of what it used to
   * construct was discarded immediately), the caches are a quarter of their old size, and the
   * isolate is trimmed to a mebibyte before the request starts. Journeys answered at four mebibytes
   * in runs 82 and 85 with those in place. A viewport asked a hundred times a minute and a journey
   * asked deliberately are not the same request and should not share one number.
   */
  const journeyLedger = new ReadLedger(JOURNEY_BUDGET_MS, undefined, undefined, JOURNEY_TEXT_CHARS);
  const endJourneyResidency = beginResidency(journeyLedger, "journeys");
  mark("journey:begin", { serviceDate });
  const journeyIndexForSlice = await journeyLedger.stage("index", () => network!.networkIndex());
  mark("journey:index:done", { version: journeyIndexForSlice?.version ?? "none" });
  /*
   * Which way to get the patterns, decided from what each one actually costs.
   *
   * The reasoning for the index was sound and the measurement contradicted it. The planner reads
   * `pattern.stopSequence` and never looks at a shape, and the tiles carry shapes — so fetching
   * patterns by id after the trips have named them should read far less than a tile of geometry.
   *
   * Runs 45, 46 and 47 all measured the opposite, and run 47 measured it exactly: **91 index
   * buckets, 12.23 MiB**, the request's whole byte budget, 112 of 197 patterns resolved, journey
   * refused. A bucket averages 137 kilobytes because it holds every pattern in England whose id
   * hashes to it, and a corridor wants a handful from each — so the index is read almost entirely
   * to be discarded. Run 44, on the tile path, planned the same journey from **one** corridor tile.
   *
   * So the tiles win while the corridor is small, which is what a journey usually is, and the
   * index wins once it is large enough that the tiles would be unbounded. The count is known here,
   * before either read, and it is recorded so the next run says which path it took.
   */
  const corridorBox = corridorBoundingBox(origin, destination, JOURNEY_LIMITS.maxAccessWalkMetres);
  const corridorPatternTileList = patternTilesForBoundingBox(corridorBox);
  const corridorPatternTiles = corridorPatternTileList.length;
  /*
   * The geographic index, when the artifact carries one.
   *
   * The hashed buckets were the right idea aimed at the wrong question: a corridor's patterns are
   * a strip of the country and a hash scatters them across all 512 buckets, so the planner read a
   * bucket per pattern and threw away almost all of each. Runs 47, 48, 50 and 52 all measured the
   * same ceiling — around ninety buckets and twelve mebibytes for roughly half the patterns.
   * Filed on the pattern-tile grid the corridor reads the tiles it crosses and wants most of what
   * is in them.
   */
  const patternIndexTiles = journeyIndexForSlice?.patternIndexTiles ?? [];
  const useIndexTiles = patternIndexTiles.length > 0;
  const usePatternIndex =
    useIndexTiles ||
    ((journeyIndexForSlice?.patternIndexBuckets ?? 0) > 0 &&
      corridorPatternTiles > JOURNEY_PATTERN_TILE_LIMIT);
  mark("journey:slice:begin", {
    corridorPatternTiles,
    patterns: usePatternIndex ? "skip" : "tiles",
  });
  const slice = await journeyLedger.stage("slice", () =>
    network!.sliceForBoundingBox(corridorBox, Date.now(), journeyLedger, JOURNEY_STOP_READ_CHARS, {
      patterns: usePatternIndex ? "skip" : "tiles",
      patternBudgetChars: JOURNEY_PATTERN_READ_CHARS,
    }),
  );
  mark("journey:slice:done", {
    stops: slice.stopsById.size,
    patterns: slice.patternsById.size,
    complete: slice.complete,
  });
  journeyLedger.count({ stops: slice.stopsById.size, patterns: slice.patternsById.size });

  const journeyIndex = journeyIndexForSlice;
  if (!journeyIndex) {
    return errorResponse(
      "upstream_unavailable",
      "The network dataset is not available yet, so a journey cannot be planned.",
      503,
      60,
    );
  }

  /*
   * A corridor read short cannot produce a journey, and this is the earliest place that is known.
   *
   * The map may draw what it managed to read. A plan may not: the pattern tile that was skipped
   * is where the direct bus was, and the itinerary that comes back without it looks exactly like
   * a correct one. So the refusal happens before the planner is even called, with the reason that
   * caused it rather than "no journeys found".
   */
  if (!slice.complete) {
    endJourneyResidency();
    return json(
      {
        meta: buildMeta({
          sources: [],
          observedAt: null,
          coverage: 0,
          governorState: state,
          now,
          networkPartialCoverage: index.partialCoverage,
          safeMode: safeModeActive(state),
          diagnostics: {
            ...journeyLedger.toJSON(),
            patternSource: useIndexTiles
              ? "index-tiles"
              : usePatternIndex
                ? "index-hashed"
                : "tiles",
            corridorPatternTiles,
          },
        }),
        data: {
          serviceDate,
          options: [],
          explanation: null,
          /*
           * Two different sentences, because they are two different situations.
           *
           * A corridor that needs more objects than one invocation may open is a request for a
           * journey this planner is not built for, and saying so is both true and actionable. "We
           * could not read the whole network" is for the case where the read was cut short by its
           * byte budget — a limit of ours, on a request that was reasonable — and reads as a
           * fault, which is right for that one and misleading for the other.
           */
          unavailableReason: slice.tooWide
            ? "These points are too far apart for this planner. It is built for local journeys, " +
              "not cross-country ones."
            : "We could not read the whole network along this corridor inside one request, so any " +
              "journey we showed you might be missing the bus you actually want. Try a shorter " +
              "journey, or try again shortly.",
          diagnostics: {
            code: (slice.tooWide ? "too_far" : "incomplete_read") as "too_far" | "incomplete_read",
            layout: (journeyIndex.layout ? "compatible" : "undeclared") as
              "compatible" | "undeclared" | "mismatch",
            corridorTiles: 0,
            windows: [],
            shardsRead: 0,
            shardsMissing: 0,
            tripsLoaded: 0,
            tripsWithPattern: 0,
            tripsWithoutPattern: 0,
            tripsInGraph: 0,
            stopsInGraph: 0,
            transferEdges: 0,
            stageMs: journeyLedger.toJSON().stages,
            tripChars: 0,
            originCandidates: 0,
            destinationCandidates: 0,
            rounds: 0,
            roundsWithOption: 0,
            patternsInSlice: slice.patternsById.size,
            stopsInSlice: slice.stopsById.size,
            failures: [],
          },
        },
      },
      cacheTtlSeconds("static", state),
      { "Server-Timing": journeyLedger.serverTiming() },
    );
  }

  mark("journey:plan:begin", {
    corridorPatternTiles,
    patternSource: useIndexTiles ? "index-tiles" : usePatternIndex ? "index-hashed" : "tiles",
  });
  const outcome = await journeyLedger.stage("plan", () =>
    journeyService!.planJourney(slice, {
      origin,
      destination,
      departAtSeconds,
      serviceDate,
      version: journeyIndex.version,
      // What the artifact says about its own storage. Absent on publishes written before layouts
      // were recorded, which the planner reports as unchecked rather than treating as agreement.
      layout: journeyIndex.layout ?? null,
      /*
       * The services of the resolved patterns, read by id once the planner knows them.
       *
       * Passed unconditionally: the slice no longer carries the national list on either pattern
       * path, so a plan that cannot name its routes would otherwise print a blank where "First
       * Bristol" belongs.
       */
      resolveServices: (serviceIds: readonly string[]) =>
        network!.servicesByIds(new Set(serviceIds)),
      ...(usePatternIndex
        ? {
            resolvePatterns: useIndexTiles
              ? (patternIds: readonly string[]) => {
                  mark("journey:patterns:begin", { wanted: patternIds.length });
                  return network!.patternsInIndexTiles(
                    corridorPatternTileList,
                    Date.now(),
                    journeyLedger,
                    JOURNEY_PATTERN_READ_CHARS,
                    // The ids the trips named. Without them this parsed every row in every
                    // corridor tile to keep the ones a corridor runs on.
                    patternIds,
                  );
                }
              : (patternIds: readonly string[]) =>
                  network!.patternsByIds(patternIds, Date.now(), journeyLedger),
          }
        : {}),
    }),
  );

  mark("journey:plan:done", { ok: outcome.ok });
  endJourneyResidency();
  const meta = buildMeta({
    sources: [],
    observedAt: null,
    coverage: outcome.ok ? 1 : 0,
    governorState: state,
    now,
    networkPartialCoverage: index.partialCoverage,
    safeMode: safeModeActive(state),
    diagnostics: {
      ...journeyLedger.toJSON(),
      // Which of the two pattern paths this corridor took, and why it was eligible for it.
      patternSource: useIndexTiles ? "index-tiles" : usePatternIndex ? "index-hashed" : "tiles",
      corridorPatternTiles,
    },
  });

  if (!outcome.ok) {
    return json(
      {
        meta,
        data: {
          serviceDate,
          options: [],
          explanation: null,
          unavailableReason: outcome.reason,
          diagnostics: outcome.diagnostics,
        },
      },
      cacheTtlSeconds("static", state),
    );
  }

  /*
   * An itinerary is checked against what a passenger would do with it before it is offered.
   *
   * Run 41 returned a three-leg plan whose first leg could not say where it went. Every field the
   * schema asked for was present and the option was still not a journey — which is the failure
   * mode a count of options can never catch. So each leg is required to have the things somebody
   * standing at a bus stop reads off it: a place and a point on the map at each end, times that
   * run forwards, and on a bus leg the service it is actually on. The legs are then checked
   * against each other for the thing the whole plan rests on — that you are never asked to be in
   * two places at once. An option that fails is dropped whole rather than repaired, because half
   * a journey presented as a journey is the thing being guarded against.
   */
  const dayStartMs = Date.parse(`${serviceDate}T00:00:00.000Z`);
  const instant = (secondsIntoDay: number): string =>
    new Date(dayStartMs + secondsIntoDay * 1000).toISOString();

  const mapped = outcome.result.options.map((option) => ({
    ranking: option.ranking,
    legs: option.legs.map((leg) => ({
      ...leg,
      departAtExpected: instant(leg.departureSeconds),
      arriveAtExpected: instant(leg.arrivalSeconds),
    })),
    departureSeconds: option.departureSeconds,
    arrivalSeconds: option.arrivalSeconds,
    arrivalLowSeconds: option.arrivalLowSeconds,
    arrivalHighSeconds: option.arrivalHighSeconds,
    totalWalkSeconds: option.totalWalkSeconds,
    changeCount: option.changeCount,
    boardingStopId: option.boardingStopId,
    confidence: option.confidence,
    ...(option.explanation === undefined ? {} : { explanation: option.explanation }),
  }));

  const offerable = mapped.filter((option) => isCoherentItinerary(option));
  const rejectedOptions = mapped.length - offerable.length;

  return json(
    {
      meta,
      data: {
        serviceDate,
        options: offerable,
        explanation: outcome.result.explanation,
        unavailableReason:
          offerable.length === 0
            ? rejectedOptions > 0
              ? "We could not put together a journey we are confident enough to show you. The " +
                "timetable we read produced itineraries with gaps in them, which we will not " +
                "present as a plan."
              : "We could not find a bus journey between these points at this time."
            : null,
        /*
         * Carried on a successful plan too, because "we could not find a journey" is the answer
         * that most needs explaining: the same sentence covered an unwritten shard, an unreadable
         * one, a corridor too wide, a join that matched nothing, a graph over its size limit and a
         * search that genuinely found no path. The counts say which.
         */
        diagnostics: outcome.diagnostics,
      },
    },
    // Short cache: a plan is time-sensitive, and a stale one sends someone to a bus that has gone.
    60,
  );
});

/**
 * Vehicle detail.
 *
 * A bounding box is required and is not a convenience: upstream live feeds are viewport-scoped,
 * so a lookup by reference alone would mean scanning the country for one bus. The page that links
 * here already knows where it was looking.
 *
 * The recent trace is deliberately empty at the edge. Traces live in the bounded intelligence
 * window — thirteen to thirty-nine thousand records on the runs measured — which is the national
 * read a bus tap must not cost. Collection now also writes 64 small bucket objects at fixed keys,
 * and this handler reads exactly one of them: see `recent-traces.ts` for the arithmetic behind that
 * number. Inventing a path between two positions would still draw a route the bus may never have
 * taken, which is why the trail is segmented rather than joined up.
 */
router.get("/v1/vehicles/:ref", async (_request, { env, params, url }) => {
  const state = governorState(env);
  const now = new Date();

  const bboxResult = parseBoundingBox(url);
  if (!bboxResult.ok) return errorResponse("bad_request", bboxResult.message, 400);
  if (boundingBoxAreaSquareDegrees(bboxResult.bbox) > MAP_QUERY_LIMITS.maxBboxAreaSquareDegrees) {
    return errorResponse("bad_request", "bbox is larger than the maximum allowed area", 400);
  }

  if (!liveService) {
    return errorResponse("upstream_unavailable", "Live data is not configured.", 503, 60);
  }

  // Bounded like the map and route detail: three retries of a slow upstream is what takes an
  // isolate past its limit, and this endpoint reads the same feed as both of them.
  /*
   * `detail` asked for here and nowhere else: this is the one caller that describes a bus rather
   * than drawing a viewport, and the box around a single vehicle is a far smaller document than a
   * city's. See `LiveScanOptions.detail`.
   */
  const live = await liveService.vehiclesInBoundingBox(
    bboxResult.bbox,
    LIVE_LOOKUP_BUDGET_MS,
    true,
    params.ref ?? "",
  );
  const observed = live.vehicles.find((candidate) => candidate.vehicleRef === (params.ref ?? ""));

  if (!observed && live.failedSources.length > 0) {
    return errorResponse(
      "upstream_unavailable",
      "The live position feed is temporarily unavailable.",
      503,
    );
  }
  if (!observed) {
    return errorResponse(
      "not_found",
      "This bus is no longer reporting a position in this area. Vehicle references rotate daily, so an old link will not resolve.",
      404,
    );
  }

  /*
   * The one full observation this Worker builds.
   *
   * `buildVehicleState` publishes provenance, an ingest stamp and quality flags, so the selected
   * bus genuinely needs the whole shape — and building it once costs the two hashes that building
   * it four hundred times could not afford.
   */
  const observation = liveVehicleObservation(observed, now.toISOString(), now.getTime());
  const context = {
    publishedLineName: observed.publishedLineName,
    destinationName: observed.destinationName,
    directionRef: observed.directionRef,
    operatorRef: observed.operatorRef,
    originName: observed.originName,
    blockRef: observed.blockRef,
    datedVehicleJourneyRef: observed.journeyRef,
    lineRef: observed.lineRef,
  };

  /*
   * From here on this request is on the clock, like the board and route detail already were.
   *
   * It was the only passenger endpoint with no ledger at all: no record of what it decoded, no
   * budget to decline optional work against, and therefore nothing to compare against the runs
   * where it answered with Cloudflare's error page instead. Begun after the two short-circuit
   * answers above so a 400 or a 404 neither trims the cache nor opens a breadcrumb.
   */
  const vehicleLedger = new ReadLedger(VEHICLE_DETAIL_BUDGET_MS);
  const endVehicleResidency = beginResidency(vehicleLedger, "vehicle-detail");

  /*
   * The routes that pass near *this bus*, not every route in the viewport.
   *
   * See `VEHICLE_MATCH_RADIUS_DEGREES`: the same candidates, minus the ones that were never
   * within miles of it.
   */
  const matchBox = {
    west: observation.coordinate.lon - VEHICLE_MATCH_RADIUS_DEGREES,
    east: observation.coordinate.lon + VEHICLE_MATCH_RADIUS_DEGREES,
    south: observation.coordinate.lat - VEHICLE_MATCH_RADIUS_DEGREES,
    north: observation.coordinate.lat + VEHICLE_MATCH_RADIUS_DEGREES,
  };
  /*
   * And not kept afterwards, which is the part the deployed trace actually caught.
   *
   * The tiles are the largest objects a passenger request opens, and a tap wants exactly one
   * pattern out of one of them. Five taps across five cities left 11.9 MiB of shard text and
   * 5,756 parsed patterns resident in the isolate — and from that point every request with real
   * decoding to do answered with Cloudflare's error page, while the cheap ones carried on. The
   * walk before those taps had made thirty-three first-contact requests without a single
   * failure, so this was never a cold path: it was one endpoint filling the isolate for
   * everything that came after it.
   *
   * The trade is that a second tap in the same viewport decodes again. That is one request
   * paying for itself, against every subsequent request paying for this one.
   */
  const geometries = network
    ? await vehicleLedger.stage("patterns", () =>
        /*
         * And only the patterns that pass near the bus are built, not every pattern in the tile.
         *
         * The read was already bounded to a small box and already declined to keep what it
         * opened; what it still did was turn the whole tile into objects to find one pattern —
         * 3,156,408 characters measured in a dense city, the largest allocation any passenger
         * request makes. The filter is a prefilter: `matchObservation` below still does the real
         * geometry on whatever survives it.
         */
        network!.patternsInBoundingBox(matchBox, Date.now(), vehicleLedger, false, true),
      )
    : [];
  let match = geometries.length > 0 ? matchObservation(observation, geometries) : null;
  let matchedGeometry = geometries.find(({ pattern }) => pattern.id === match?.best?.patternId);
  let service =
    matchedGeometry && network
      ? (
          await vehicleLedger.stage("service", () =>
            network!.servicesByIds(
              new Set([matchedGeometry!.pattern.serviceRouteId]),
              vehicleLedger,
            ),
          )
        ).get(matchedGeometry.pattern.serviceRouteId)
      : undefined;
  const reportedLine = context.publishedLineName && routeBadgeName(context.publishedLineName);
  const agreesWithFeed = (candidate: ServiceRoute | undefined) =>
    candidate && routeBadgeName(candidate.publicName).toUpperCase() === reportedLine?.toUpperCase();

  if (reportedLine && matchedGeometry && !agreesWithFeed(service)) {
    const alternatives: typeof geometries = [];
    if (network && vehicleLedger.withinBudget && service) {
      // Only check the nearest alternatives after a confirmed line conflict.
      const candidateIds = new Set(match?.candidates.slice(1, 4).map(({ patternId }) => patternId));
      const candidates = geometries.filter(
        ({ pattern }) => candidateIds.has(pattern.id) && pattern.serviceRouteId !== service?.id,
      );
      const services = await vehicleLedger.stage("service-alternatives", () =>
        network!.servicesByIds(
          new Set(candidates.map(({ pattern }) => pattern.serviceRouteId)),
          vehicleLedger,
        ),
      );
      for (const candidate of candidates) {
        if (agreesWithFeed(services.get(candidate.pattern.serviceRouteId)))
          alternatives.push(candidate);
      }
      match = alternatives.length ? matchObservation(observation, alternatives) : null;
      matchedGeometry = alternatives.find(({ pattern }) => pattern.id === match?.best?.patternId);
      service = matchedGeometry ? services.get(matchedGeometry.pattern.serviceRouteId) : undefined;
    } else {
      match = null;
      matchedGeometry = undefined;
      service = undefined;
    }
  }
  const pattern = matchedGeometry?.pattern;

  const vehicle = {
    id: observation.id,
    provenance: observation.provenance,
    ingestedAt: observation.ingestedAt,
    qualityFlags: observation.qualityFlags,
    vehicleRef: observation.vehicleRef,
    matchedRoutePatternId: pattern?.id ?? null,
    matchedScheduledJourneyId: null,
    position: observation.coordinate,
    ...(observation.bearingDegrees === undefined
      ? {}
      : { bearingDegrees: observation.bearingDegrees }),
    delaySeconds: null,
    motionState: "unknown" as const,
    /* Filled in from the progress window below, which is computed after this object. */
    nextStopId: null as string | null,
    freshnessSeconds: Math.max(
      0,
      (now.getTime() - new Date(observation.observedAt).getTime()) / 1000,
    ),
    matchConfidence: match?.confidence ?? {
      level: "low" as const,
      score: 0,
      reasons: ["no network snapshot available to match against"],
    },
  };

  /*
   * Which stops are actually ahead of this bus.
   *
   * This answered `pattern.stopSequence.slice(0, 40)` with every entry `passed: false`, which
   * means a bus halfway through its journey was shown the stops it had left behind an hour ago as
   * the stops it was about to call at. A real passenger-facing defect, and the cause was not a
   * missing algorithm: `MatchCandidate.alongPathMetres` already carried the vehicle projected onto
   * the pattern, `PatternGeometry.stopDistancesMetres` already carried each stop's offset along
   * the same line, and `computeStopProgress` in the matching package already put the two together
   * and was tested. Nothing in this Worker had ever called it. Both vehicle paths here
   * hand-rolled a subset of `buildVehicleState` and dropped the progress on the way.
   *
   * `stopsAheadWindow` is that join, plus the honest states for when it cannot be done, and the
   * window is bounded so the number of stops resolved does not grow with the length of the route.
   */
  const confidentlyMatched = Boolean(
    pattern && match?.best && match.confidence.level !== "low" && matchedGeometry,
  );
  const window =
    confidentlyMatched && matchedGeometry && match?.best
      ? stopsAheadWindow(match.best.alongPathMetres, matchedGeometry.stopDistancesMetres, {
          passedContext: VEHICLE_PASSED_CONTEXT_STOPS,
          limit: VEHICLE_STOP_WINDOW,
        })
      : null;

  const nextStopIds =
    window && pattern
      ? window.indices
          .map((index) => pattern.stopSequence[index])
          .filter((stopId): stopId is string => stopId !== undefined)
      : [];
  const timetableDate =
    observed.serviceDate ??
    (observed.journeyRef && observed.originAimedAt
      ? londonDateString(new Date(observed.originAimedAt))
      : undefined);
  const exactTrip =
    timetableDate && (observed.journeyRef || (observed.originAtcoCode && observed.originAimedAt))
      ? {
          ...(observed.journeyRef ? { ref: observed.journeyRef } : {}),
          serviceDate: timetableDate,
          ...(observed.originAimedAt ? { originAimedAt: observed.originAimedAt } : {}),
          observedAtMs: observed.observedAtMs,
        }
      : null;
  const originStopId = exactTrip && window ? pattern?.stopSequence[0] : undefined;
  const stopIdsToResolve = originStopId
    ? [...new Set([...nextStopIds, originStopId])]
    : nextStopIds;
  const nextStopsById =
    stopIdsToResolve.length > 0 && network
      ? await vehicleLedger.stage("stops", () => network!.stopsByKeys(stopIdsToResolve))
      : new Map<string, Awaited<ReturnType<NetworkReader["stopByKey"]>>>();
  const origin = originStopId ? nextStopsById.get(originStopId) : null;
  let timetable: readonly number[] | null = null;
  if (exactTrip && origin && pattern && env.ARTIFACTS && network && vehicleLedger.withinBudget) {
    try {
      const networkIndex = await network.networkIndex();
      if (networkIndex) {
        timetable = await vehicleLedger.stage("vehicle-timetable", () =>
          vehicleTimetable(
            env.ARTIFACTS!,
            networkIndex.version,
            {
              ...exactTrip,
              originMatches:
                Boolean(observed.serviceDate) &&
                observed.originAtcoCode?.toUpperCase() === origin.atcoCode.toUpperCase(),
            },
            {
              id: pattern.id,
              firstStop: origin.locationCoordinate,
              length: pattern.stopSequence.length,
            },
          ),
        );
      }
    } catch {
      // An optional timetable read must leave the live position and route available.
    }
  }

  const nextStops =
    window && pattern
      ? window.indices
          .map((index) => {
            const stopId = pattern.stopSequence[index];
            const stop = stopId === undefined ? undefined : nextStopsById.get(stopId);
            if (stopId === undefined || !stop) return null;
            const passed = window.nextStopIndex === null || index < window.nextStopIndex;
            const call =
              !passed &&
              observed.calls?.length &&
              pattern.stopSequence.indexOf(stopId) === pattern.stopSequence.lastIndexOf(stopId)
                ? confirmedVehicleCall(observed.calls, stop.atcoCode)
                : undefined;
            const seconds = timetable?.[index];
            const expected =
              call?.expectedAt && Date.parse(call.expectedAt) >= now.getTime()
                ? call.expectedAt
                : null;
            return {
              stopId,
              name: stop.name,
              atcoCode: stop.atcoCode,
              scheduledTime:
                call?.scheduledAt ??
                (seconds === undefined ? null : new Date(seconds * 1000).toISOString()),
              expectedTimeLow: expected,
              expectedTimeHigh: expected,
              /*
               * Behind the bus, by the projection rather than by position in the array. At the end
               * of a route every returned stop is behind it, which is what `nextStopIndex: null`
               * means.
               */
              passed,
            };
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      : [];

  /*
   * Where this bus has actually just been: one object, chosen by a hash of the reference.
   *
   * `recentTrace` was a literal `[]` with no comment. The observations exist — the collector
   * publishes every one it accepts — but they are published as the whole national rolling window,
   * and reading that to answer for one bus is the national read a tap must not cost. So collection
   * also writes 64 small bucket objects at fixed keys, and this reads exactly one of them.
   *
   * Not awaited alongside the stop resolution on purpose: both are R2 reads and the subrequest
   * budget is 50 per invocation, but this one is optional. A failure or a miss costs the trail and
   * nothing else, which is why it is caught and dropped rather than allowed to fail a bus lookup.
   */
  let recentTrace: Array<{ coordinate: { lat: number; lon: number }; observedAt: string }> = [];
  if (env.ARTIFACTS) {
    try {
      const bucket = await env.ARTIFACTS.get(
        recentTraceKey(recentTraceBucket(observation.vehicleRef)),
      );
      if (bucket) {
        const decoded = decodeRecentTrace(await bucket.text(), observation.vehicleRef, now);
        recentTrace = decoded.points.map(([seconds, lat, lon]) => ({
          coordinate: { lat, lon },
          observedAt: new Date(seconds * 1000).toISOString(),
        }));
      }
    } catch {
      /* A decoration is never worth a 500. The map draws the route and omits the trail. */
    }
  }

  /* The stop the bus is heading for, which `VehicleState` has always had a field for. */
  const nextStopId =
    window && pattern && window.nextStopIndex !== null
      ? (pattern.stopSequence[window.nextStopIndex] ?? null)
      : null;
  const nextStopsState = confidentlyMatched && window ? window.state : "unmatched";

  /*
   * Who runs it, and what has been said about its route.
   *
   * Both were literal nulls and an empty array, and "Bus stopped?" was rendering them as though
   * it had looked: no operator to contact, no notice to read. The operator comes free with the
   * service the match already resolved; the notices come from the disruption snapshot the map
   * endpoint already reads, matched on this bus's route name.
   */
  const operator =
    service && network
      ? ((
          await vehicleLedger.stage("operator", () =>
            network!.operatorsByIds(new Set([service.operatorId])),
          )
        ).get(service.operatorId) ?? null)
      : null;
  const vehicleRouteName = reportedLine || service?.publicName || null;
  /*
   * Optional, and declined when the request has already spent what it is allowed.
   *
   * Notices are context; the bus, its route and its stops are the answer. A request that is out of
   * budget and opens the national snapshot anyway is the request the platform kills, and it takes
   * the bus down with the decoration.
   */
  const vehicleNotices =
    vehicleRouteName && vehicleLedger.withinBudget
      ? await vehicleLedger.stage(
          "disruptions",
          async () => (await disruptions?.snapshot())?.notices ?? [],
        )
      : /* Nothing identifies the service, so nothing can be matched to it without guessing. */ [];
  const vehicleDisruptions = noticesFor(
    vehicleNotices,
    {
      atcoCodes: nextStops.filter((stop) => !stop.passed).map((stop) => stop.atcoCode),
      ...(service ? { serviceRouteIds: [service.id] } : {}),
      ...(observed.operatorRef && observed.lineRef
        ? { publishedRoute: { operatorRef: observed.operatorRef, lineRef: observed.lineRef } }
        : {}),
    },
    5,
  );

  endVehicleResidency();

  return json(
    {
      meta: buildMeta({
        sources: live.health,
        observedAt: observation.observedAt,
        coverage: live.failedSources.length > 0 ? 0.5 : 1,
        governorState: state,
        now,
        failedSources: live.failedSources,
        safeMode: safeModeActive(state),
        diagnostics: { ...vehicleLedger.toJSON() },
      }),
      data: {
        vehicle: { ...vehicle, nextStopId },
        operator,
        disruptions: vehicleDisruptions,
        routePublicName: reportedLine || (service ? routeBadgeName(service.publicName) : null),
        /*
         * Only from a match, never from the name.
         *
         * The service is known exactly when the observation matched a pattern: the match names
         * the pattern and the pattern names the service. Without a match there is a number on the
         * front and nothing that identifies which operator's route it is, and null is the honest
         * answer — the page then shows the number without making it a link.
         */
        routeId: service?.id ?? null,
        routePatternId: match?.best?.patternId ?? null,
        destinationName: context?.destinationName ? passengerName(context.destinationName) : null,
        nextStops,
        nextStopsState,
        recentTrace,
        /*
         * The shape travels with the pattern in its tile, so drawing the route needs no extra read.
         *
         * Gated on a confident match, like the stops are. A line drawn from a match we would not
         * trust to name the next stop is a line through streets this bus may never see, and it
         * would read as the most authoritative thing on the map.
         */
        scheduledShape: confidentlyMatched ? (matchedGeometry?.shape ?? []) : [],
        /* Where it is along that shape, for the client to split the drawn line at. */
        progressAlongShapeMetres: confidentlyMatched
          ? (match?.best?.alongPathMetres ?? null)
          : null,
        incidents: [],
      },
    },
    cacheTtlSeconds("bods", state),
  );
});

/**
 * Route detail. Static structure comes from the published network; live vehicles come from the
 * source that covers the route's area, and their absence is stated rather than implied.
 */
router.get("/v1/routes/:id", async (_request, { env, params }) => {
  const state = governorState(env);
  const now = new Date();

  /*
   * Every stage of this handler is on the clock, because the one that was killing it was not the
   * one that had been instrumented.
   *
   * Run 42 put the targeted route-pattern read in place and measured it, and route detail still
   * answered Cloudflare's error 1102 inside the repeated verification loop. A stage nobody is
   * counting cannot be the suspect, so the ledger now wraps the whole handler: the index, the
   * service and operator lookups, the pattern object, stop resolution, the live feed, incidents
   * and reliability. What that showed is recorded in BUILD_STATE.md; the fix it pointed at is in
   * `stopsForGeometries`, not in a larger budget.
   */
  const routeLedger = new ReadLedger(ROUTE_DETAIL_BUDGET_MS);
  const endRouteResidency = beginResidency(routeLedger, "route-detail");

  const index = await routeLedger.stage("index", async () =>
    network ? await network.networkIndex() : null,
  );
  if (!network || !index) {
    return errorResponse(
      "upstream_unavailable",
      "The network dataset is not available yet.",
      503,
      60,
    );
  }

  mark("route:index:done", { version: index.version });
  const route = await routeLedger.stage("services", async () =>
    (await network!.servicesByIds(new Set([params.id ?? ""]))).get(params.id ?? ""),
  );
  mark("route:service:done", { found: route !== undefined });
  if (!route) return errorResponse("not_found", "Route not found", 404);

  /*
   * One operator, by id. `operators()` is `readCurrent`, which hashes the whole national object
   * with FNV-1a *and* parses every record before one is taken from it — the exact read whose
   * removal fixed the cold stop board in 8828ff8, still sitting on route detail. Run 91's route
   * detail died with `reads:begin` as its only crumb, which covers this stage and five others;
   * this one does not need a measurement to be wrong.
   */
  const operator = await routeLedger.stage(
    "operators",
    async () =>
      (await network!.operatorsByIds(new Set([route.operatorId]))).get(route.operatorId) ?? null,
  );

  /*
   * Only the route's own pattern object, and only the stops its patterns call at.
   *
   * `complete` is carried through to the response. A route's stops and geometry are a statement
   * of fact — this is where the 36 goes — and a byte budget quietly dropping half of them would
   * publish a shorter route as though it were the route. When a read was capped the page says so
   * and the coverage drops, rather than the missing half simply not existing.
   */
  mark("route:operator:done", { found: operator !== null });
  const patterns = await routeLedger.stage("route-patterns", () =>
    network!.patternsForService(route.id, Date.now(), routeLedger),
  );
  mark("route:patterns:done", {
    patterns: patterns.geometries.length,
    source: patterns.source,
    complete: patterns.complete,
  });

  /*
   * An unreadable route is refused outright rather than drawn as an empty one.
   *
   * "The index says this route has no patterns" and "the object holding this route could not be
   * read" arrive here as the same empty array, and they mean opposite things. Serving the second
   * as a route page would draw a service with no stops and no line on the map as though that were
   * the truth about it. A route nobody can currently read is a 503 with a reason, which is a
   * different answer from a 404 and from a route that genuinely has no geometry.
   */
  if (patterns.source === "unavailable") {
    return errorResponse(
      "upstream_unavailable",
      "This route's patterns could not be read, so its stops and line cannot be shown. This is a " +
        "fault on our side rather than a route that does not exist.",
      503,
    );
  }

  const geometries = patterns.geometries;
  const stopsResult = await routeLedger.stage("stops", () =>
    network!.stopsForGeometries(geometries, Date.now(), routeLedger, ROUTE_STOP_READ_CHARS),
  );
  const stopsById = stopsResult.stopsById;
  mark("route:stops:done", { stops: stopsById.size, truncated: stopsResult.truncated });

  const variants = await routeLedger.stage("variants", async () =>
    distinguishVariantDescriptions(routeVariants(geometries, stopsById)),
  );
  mark("route:variants:done", { variants: variants.length });

  /*
   * Complete means every part of the answer was read in full, not that the answer looks plausible.
   *
   * Two independent reads can run out: the pattern object and the stop tiles. Either one stopping
   * short leaves a route drawn with stops missing from the middle of it, which is exactly the
   * shape of a wrong answer that looks right. Stops the tiles were fully read and simply do not
   * contain are a different thing — a dangling reference in the published data, not a truncation —
   * and the counts are in the diagnostics either way.
   */
  const routeDetailComplete = patterns.complete && !stopsResult.truncated;
  mark("statics:done", {
    stops: stopsById.size,
    patterns: geometries.length,
    complete: routeDetailComplete,
  });

  /*
   * The live lookup is bounded by the route's own extent, snapped and capped.
   *
   * It fetches a SIRI-VM feed for a bounding box and parses the XML, and nothing above had ever
   * bounded the box: a long route produced a large box, a large box produces a large feed, and
   * every distinct box is its own cache key so no two route pages ever shared one. Snapping the
   * box outward to a coarse grid makes neighbouring routes share a single coalesced fetch, and
   * capping its area at the same figure the map uses keeps one route page from asking for more
   * live data than a whole viewport may. A capped box is a stated degradation, not a silent one.
   */
  const coordinates = variants.flatMap((variant) =>
    variant.stops
      .map((entry) => stopsById.get(entry.stopId)?.locationCoordinate)
      .filter(
        (coordinate): coordinate is NonNullable<typeof coordinate> => coordinate !== undefined,
      ),
  );
  const routeBox = boundingBoxOf(coordinates);
  const liveBox = routeBox ? snapBoundingBox(routeBox) : null;
  const cappedBox = liveBox ? capBoundingBoxArea(liveBox) : null;
  const liveBoxCapped = liveBox !== null && cappedBox !== null && cappedBox !== liveBox;

  let activeVehicles: Array<{
    vehicleRef: string;
    destinationName: string | null;
    delaySeconds: number | null;
    observedAt: string;
    /** Kept beside the ISO form so the freshness label can be taken without re-parsing it. */
    observedAtMs: number;
    coordinate: { lat: number; lon: number };
  }> = [];
  let health: Awaited<ReturnType<LiveService["vehiclesInBoundingBox"]>>["health"] = [];
  let failedSources: string[] = [];
  let liveSkipped = false;
  let liveDiagnostics: Awaited<ReturnType<LiveService["vehiclesInBoundingBox"]>>["diagnostics"] =
    [];

  if (cappedBox && liveService) {
    /*
     * The static half of the page is the half that must not be lost. If the reads above have
     * already spent the handler's time, the live feed is skipped and said to be skipped, rather
     * than being the request that takes the isolate past its limit and turns a complete route
     * page into Cloudflare's error page.
     */
    if (!routeLedger.withinBudget) {
      liveSkipped = true;
      routeLedger.stop("route_live_budget");
    } else if (!ROUTE_PAGE_SHOWS_LIVE_BUSES) {
      /*
       * The live layer is off on this page, deliberately, and the page says so.
       *
       * Run 78 and run 81 both killed route detail at `siri:parse:begin`, holding 499,188 characters
       * of national SIRI-VM on top of the route's own patterns and stops — inside its wall-clock
       * budget with a second still to spend, which is why a clock-based check let it through. XML is
       * far dearer per character to walk than the JSONL everything else reads, and a reserve sized in
       * characters did not help either: the request had plenty of characters left and no compute.
       *
       * So the page gives up the buses and keeps the route. A stop sequence a passenger can read beats
       * Cloudflare's error page with some vehicle pins on it, and the map is where live buses belong —
       * it answers for a viewport rather than filtering a national feed down to one line. The flag is
       * here rather than deleted because the fix is a cheaper feed, not the absence of this feature.
       */
      liveSkipped = true;
      routeLedger.stop("route_live_disabled");
    } else if (routeLedger.remainingChars < SIRI_PARSE_RESERVE_CHARS) {
      liveSkipped = true;
      routeLedger.stop("route_live_char_budget");
    } else {
      /*
       * With whatever time the request has left, not with the map's own limit.
       *
       * The check above cannot stop a stage that overruns from inside itself, and this is the
       * stage that does: run 48 entered it with time to spare and spent 1,167ms in it before the
       * platform killed the request. Handing the deadline down means the fetch is abandoned when
       * the budget is gone and the page answers degraded — which is the whole point of having a
       * budget. A floor of 300ms, because a deadline shorter than a round trip is a guaranteed
       * failure dressed up as a timeout.
       */
      /*
       * Either side of the live lookup, so the breadcrumb says which half a dead request was in.
       *
       * This is the open question about the remaining 1102: a slow upstream fetch correlates with
       * the failures, but network waiting costs a Worker no CPU, so a 965ms fetch is not by
       * itself an explanation. What distinguishes the two possibilities is whether the request
       * died with the socket still open or after the bytes were in hand and the XML was being
       * turned into objects — and only a breadcrumb left behind can say, because a killed request
       * reports nothing itself.
       */
      mark("live:begin", { remainingMs: routeLedger.remainingMs });
      const live = await routeLedger.stage("vehicles", () =>
        liveService!.vehiclesInBoundingBox(cappedBox, Math.max(300, routeLedger.remainingMs)),
      );
      mark("live:done", {
        observations: live.vehicles.length,
        failedSources: live.failedSources.length,
      });
      health = live.health;
      failedSources = live.failedSources;
      liveDiagnostics = live.diagnostics;
      activeVehicles = live.vehicles
        .filter((vehicle) => vehicle.publishedLineName === route.publicName)
        .slice(0, 60)
        .map((vehicle) => ({
          vehicleRef: vehicle.vehicleRef,
          destinationName: displayDestination(vehicle.destinationName),
          delaySeconds: null,
          observedAt: new Date(vehicle.observedAtMs).toISOString(),
          observedAtMs: vehicle.observedAtMs,
          coordinate: { lat: vehicle.lat, lon: vehicle.lon },
        }));
    }
  }

  /*
   * Incidents and reliability are measured even though they currently do no reading.
   *
   * They were named as suspects for the 1102 and they are not: both are stubs on this endpoint,
   * and a stage that reports zero is how that gets shown rather than asserted. When they do start
   * reading, they are already on the clock.
   */
  const incidents = await routeLedger.stage("incidents", async () => []);
  /*
   * Published notices for this route, which are a read and are therefore on the clock.
   *
   * The snapshot is one small object and the reader caches it, so this is cheap — but it is the
   * first thing on this handler that touches R2 outside the network artifact, and an unmeasured
   * read is how the last 1102 hid.
   */
  const routeDisruptions = await routeLedger.stage("disruptions", async () => {
    const snapshot = await disruptions?.snapshot();
    if (!snapshot) return [];
    return noticesFor(
      snapshot.notices,
      { atcoCodes: [], routeNames: [route.publicName] },
      MAP_QUERY_LIMITS.maxIncidents,
    );
  });
  const reliability = await routeLedger.stage("reliability", async () => []);

  routeLedger.count({ patterns: geometries.length, stops: stopsResult.resolved });
  endRouteResidency();

  const degradationReason =
    routeLedger.reason ??
    (!patterns.complete
      ? "route_pattern_read_budget"
      : stopsResult.truncated
        ? "route_stop_read_budget"
        : liveBoxCapped
          ? "route_live_area_capped"
          : null);

  return json(
    {
      meta: buildMeta({
        sources: health,
        observedAt: oldestObservedAt(activeVehicles),
        /*
         * An incomplete route is not a whole one at reduced confidence — it is a different
         * answer. Coverage drops and the failure is named, so nothing downstream can read a
         * truncated variant list as the route's full extent.
         */
        coverage: !routeDetailComplete ? 0 : failedSources.length > 0 || liveSkipped ? 0.5 : 1,
        governorState: state,
        now,
        failedSources: [
          ...failedSources,
          ...(routeDetailComplete ? [] : ["route pattern geometry"]),
          ...(liveSkipped ? ["live vehicles (route read budget)"] : []),
        ],
        networkPartialCoverage: index.partialCoverage,
        safeMode: safeModeActive(state),
        diagnostics: {
          ...routeLedger.toJSON(),
          routePatternSource: patterns.source,
          stopTilesRequested: stopsResult.tilesRequested,
          stopsRequested: stopsResult.requested,
          stopsResolved: stopsResult.resolved,
          stopReadTruncated: stopsResult.truncated,
          liveLookupSkipped: liveSkipped,
          /*
           * How long the live feed took to fetch and how long to parse, separately.
           *
           * This stage is the largest in every trail and every 1102 has followed the largest one
           * in its own. One number could not say whether that was the network or the isolate's
           * CPU; two can.
           */
          liveSources: liveDiagnostics.map((entry) => ({
            source: entry.source,
            outcome: entry.outcome,
            accepted: entry.accepted,
            fetchMs: entry.fetchMs ?? null,
            parseMs: entry.parseMs ?? null,
            chars: entry.chars ?? null,
          })),
          liveBoxCapped,
          degradationReason,
        },
      }),
      data: {
        route,
        operator,
        variants,
        activeVehicles,
        /*
         * Whether what is above is all of it.
         *
         * False means a read hit its budget before the route's patterns or its stops were all
         * open, so `variants` holds part of the route and must not be presented as its extent.
         * The endpoint answers rather than failing, because a partial route page with a stated
         * gap is more use than a 503 — but only because the gap is stated.
         */
        complete: routeDetailComplete,
        // Stated only where the published timetable supports it; see network-queries.
        headwaySummary: null,
        reliability,
        incidents,
        disruptions: routeDisruptions,
        ticketUrl: null,
      },
    },
    cacheTtlSeconds("bods", state),
    { "Server-Timing": routeLedger.serverTiming() },
  );
});

/** Operator overview. Factual and deliberately not a league table. */
router.get("/v1/operators/:id", async (_request, { env, params }) => {
  const state = governorState(env);
  const index = network ? await network.networkIndex() : null;
  if (!network || !index) {
    return errorResponse(
      "upstream_unavailable",
      "The network dataset is not available yet.",
      503,
      60,
    );
  }

  // By id, like everywhere else. `operators()` hashes and parses the whole national object to
  // return one record, and a page about one operator is the clearest case against doing that.
  const operator = (await network.operatorsByIds(new Set([params.id ?? ""]))).get(params.id ?? "");
  if (!operator) return errorResponse("not_found", "Operator not found", 404);

  // By operator, in one pass, for the same reason the departure board asks by id.
  const routes = routesForOperator(await network.servicesForOperator(operator.id), operator.id);

  return json(
    {
      meta: buildMeta({
        sources: [],
        observedAt: null,
        coverage: 1,
        governorState: state,
        now: new Date(),
        networkPartialCoverage: index.partialCoverage,
        safeMode: safeModeActive(state),
      }),
      data: {
        operator,
        routes,
        // Performance metrics come from the intelligence artifacts, which the edge does not
        // compute. Until one is published this is empty rather than filled with a guess.
        metrics: [
          publishedMetric({
            label: "Punctuality",
            value: null,
            unit: "percent",
            denominator: 0,
            minimumDenominator: 20,
            note: "No punctuality observations have been published for this operator yet.",
          }),
        ],
        rankingEligible: false,
        rankingIneligibleReason:
          "Not enough published observations to compare this operator with others.",
        coverageCaveats: coverageCaveatsFor(operator.serviceAreas),
        incidents: [],
      },
    },
    cacheTtlSeconds("static", state),
  );
});

/**
 * Disruptions. Two rankings, kept separate: the largest delay burden and the most abnormal
 * conditions answer different questions, and merging them would hide both.
 */
router.get("/v1/disruptions", async (_request, { env }) => {
  const state = governorState(env);
  const index = network ? await network.networkIndex() : null;
  const snapshot = (await disruptions?.snapshot()) ?? null;

  return json(
    {
      meta: buildMeta({
        sources: [],
        // The freshness of this page is when the publishers were last asked, which is a fact
        // about the notices rather than about the moment this JSON was assembled.
        observedAt: snapshot?.collectedAt ?? null,
        coverage: snapshot === null || snapshot.neverPublished ? 0 : 1,
        governorState: state,
        now: new Date(),
        networkPartialCoverage: index?.partialCoverage ?? true,
        safeMode: safeModeActive(state),
      }),
      data: {
        /*
         * The notices, with their route names made fit to read.
         *
         * Run 63 asked the official sources for the first time and they answered — and the page
         * put `Blue_Line`, `Green_Line`, `Navy_Line`, `Pink_Line` and `Purple_Line` in front of a
         * passenger, which the sweep caught as raw identifiers. `routeBadgeName` exists for
         * exactly this and its own comment says the Worker applies it again on the way out,
         * because an artifact is published once and then served for days: a snapshot collected
         * before any fix would still show a key otherwise. This path was the one place that
         * never called it.
         *
         * Names only. `lineRef` is an identifier and is matched against, so it is left alone.
         */
        official: (snapshot?.notices ?? []).map((notice) => ({
          ...notice,
          affectedRoutes: notice.affectedRoutes.map((route) => ({
            ...route,
            /* Optional in the contract: a notice may name a route it cannot name publicly. */
            ...(route.publishedLineName === undefined
              ? {}
              : { publishedLineName: routeBadgeName(route.publishedLineName) }),
          })),
        })),
        sourcesQueried: snapshot?.sourcesQueried ?? [],
        officialCollectedAt: snapshot?.collectedAt ?? null,
        byDelayBurden: [],
        byAbnormality: [],
        // Naming what is not covered matters more than listing what is: an empty list must not
        // be read as "nothing is wrong anywhere".
        uncoveredAreas: [
          "Nowhere is currently covered by published incident analysis: no intelligence artifact has been produced yet.",
        ],
      },
    },
    cacheTtlSeconds("bods", state),
  );
});

router.get("/v1/search", async (_request, { env, url }) => {
  const state = governorState(env);
  const query = (url.searchParams.get("q") ?? "").slice(0, 120);
  if (query.trim().length === 0) {
    return errorResponse("bad_request", "q is required", 400);
  }

  const latParam = url.searchParams.get("lat");
  const lonParam = url.searchParams.get("lon");
  const near =
    latParam && lonParam && Number.isFinite(Number(latParam)) && Number.isFinite(Number(lonParam))
      ? { lat: Number(latParam), lon: Number(lonParam) }
      : undefined;

  /*
   * Only the prefix buckets this query's words fall in are read, and now with a ledger.
   *
   * A published bucket reaches 1.6 MB and "Leeds Station" opened several of them; the ledger is what
   * stops the read before the platform does, and what makes the cost visible afterwards. The budget
   * is short because a search has to answer in one invocation's compute, not because the index is
   * large — the national index is 87 MiB and a query touches a few hundred kilobytes of it.
   */
  const searchLedger = new ReadLedger(SEARCH_BUDGET_MS);
  const endSearchResidency = beginResidency(searchLedger, "search");
  const found = network
    ? await network.search(
        query,
        { limit: 20, ...(near === undefined ? {} : { near }) },
        Date.now(),
        searchLedger,
      )
    : null;
  endSearchResidency();
  if (!found) {
    return errorResponse("upstream_unavailable", "The search index is not available yet.", 503, 60);
  }
  const hits = found.hits;

  /*
   * And the postcodes, which the index cannot hold.
   *
   * "LS1 4DY" matched nothing at all: stops, routes, operators and landmarks are what the index
   * carries, and a postcode is none of them. It costs one small object and only when the query
   * looks like a postcode, so an ordinary search for a place name reads nothing extra — the test
   * is a regular expression over what was typed, not a lookup.
   *
   * First in the list, because somebody who types a postcode means that postcode; the name matches
   * follow it rather than being replaced by it.
   */
  const postcodes = network
    ? await searchLedger.stage("postcodes", () => network!.postcodeMatches(query, 5, searchLedger))
    : [];

  const results: SearchResult[] = [...postcodes, ...hits.map((hit) => hit.entry)]
    .slice(0, 20)
    .map((entry) => ({
      kind: entry.kind,
      id: entry.id,
      title: entry.title,
      ...(entry.subtitle === undefined ? {} : { subtitle: entry.subtitle }),
      ...(entry.coordinate === undefined ? {} : { coordinate: entry.coordinate }),
      hasLiveCoverage: entry.hasLiveCoverage,
    }));

  /*
   * The distance a near-query produced, which only the ranked hits have. Reattached by id rather
   * than by position, because the postcodes were put in front of them.
   */
  const distanceById = new Map(
    hits
      .filter((hit) => hit.distanceMetres !== undefined)
      .map((hit) => [hit.entry.id, hit.distanceMetres!]),
  );
  for (const result of results) {
    const distance = distanceById.get(result.id);
    if (distance !== undefined) result.distanceMetres = distance;
  }

  return json(
    {
      meta: buildMeta({
        sources: [],
        observedAt: found.builtAt,
        coverage: 1,
        governorState: state,
        now: new Date(),
        safeMode: safeModeActive(state),
        /*
         * Search kept a ledger and reported none of it, so the one endpoint that answers warm
         * every time and sometimes dies cold had no record of what it decodes on first contact.
         */
        diagnostics: { ...searchLedger.toJSON() },
      }),
      data: { results },
    },
    cacheTtlSeconds("static", state),
  );
});

// A small, stop-scoped timetable read for the browser's bounded direct-journey search.
router.get("/v1/direct-journeys/calls/:atco", async (_request, { env, params }) => {
  const state = governorState(env);
  if (!readFeatureFlags(env).directJourneyPlanner || state === "red" || state === "critical") {
    return errorResponse("feature_unavailable", "Direct journey planning is unavailable.", 503, 60);
  }
  const atco = (params.atco ?? "").toUpperCase();
  if (!/^[a-z0-9]{5,16}$/i.test(atco))
    return errorResponse("bad_request", "Invalid stop code", 400);
  const publication = env.ARTIFACTS
    ? await new ArtifactStore(new R2BindingStore(env.ARTIFACTS)).readManifest(SHARDED.index)
    : null;
  if (!publication || !departures2) {
    return errorResponse(
      "upstream_unavailable",
      "Timetables are unavailable at the moment.",
      503,
      60,
    );
  }

  // Round the time window so returning clients can reuse a recent response.
  const now = new Date();
  const start = Math.floor(now.getTime() / 120_000) * 120;
  const end = start + 3 * 3600;
  const serviceDates = serviceDatesForBoard(now);
  // Share one scan budget across the relevant dates near midnight.
  const scanCharsPerDate = Math.floor((2 * 1024 * 1024) / serviceDates.length);
  const calls = [];
  let complete = true;
  for (const serviceDate of serviceDates) {
    const read = await departures2.forStop(
      atco,
      [serviceDate],
      start,
      end,
      publication.version,
      now.getTime(),
      scanCharsPerDate,
    );
    if (read.failures.length || read.shardsMissing) complete = false;
    for (const row of read.rows) {
      if (calls.length >= 180) {
        complete = false;
        break;
      }
      calls.push({
        trip: `${serviceDate}:${row.j}`,
        pattern: row.p,
        route: routeBadgeName(row.r),
        destination: passengerName(row.d),
        time: row.t,
      });
    }
  }
  return json({ calls, complete }, 120, {
    "Cache-Control": `public, max-age=${complete ? 120 : 30}`,
  });
});

router.get("/v1/nearby", async (_request, { env, url }) => {
  const state = governorState(env);
  const lat = Number(url.searchParams.get("lat"));
  const lon = Number(url.searchParams.get("lon"));

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return errorResponse("bad_request", "lat and lon are required", 400);
  }

  const radiusMetres = Math.min(
    2000,
    Math.max(100, Number(url.searchParams.get("radius") ?? "800")),
  );

  // Read from the map projection's tiles around the point — the marker fields a nearby list
  // shows, rather than the text-search payload it used to walk to find them — and on a ledger:
  // this was the last read on the reader with no budget on it, and run 44 answered 1102 for it.
  const nearbyLedger = new ReadLedger(NEARBY_BUDGET_MS);
  const endNearbyResidency = beginResidency(nearbyLedger, "nearby");
  const found = network
    ? await nearbyLedger.stage("stops", () =>
        network!.nearby({ lat, lon }, { radiusMetres, limit: 25 }, Date.now(), nearbyLedger),
      )
    : null;
  if (!found) {
    return errorResponse(
      "upstream_unavailable",
      "The network dataset is not available yet.",
      503,
      60,
    );
  }

  const hits = found.stops;
  endNearbyResidency();

  return json(
    {
      meta: buildMeta({
        sources: [],
        observedAt: found.builtAt,
        coverage: 1,
        governorState: state,
        diagnostics: { ...nearbyLedger.toJSON(), nearbySource: found.source },
        now: new Date(),
        safeMode: safeModeActive(state),
      }),
      data: {
        results: hits.map((stop) => ({
          // Always a stop. The surface asks what is around a point, and a postcode or a cathedral
          // is not something you can wait at — the kind is kept in the response because the client
          // reads one shape for search results and nearby results alike.
          kind: "stop" as const,
          id: stop.id,
          ...(stop.atcoCode === undefined ? {} : { atcoCode: stop.atcoCode }),
          title: stop.title,
          ...(stop.subtitle === undefined ? {} : { subtitle: stop.subtitle }),
          coordinate: stop.coordinate,
          distanceMetres: stop.distanceMetres,
          hasLiveCoverage: stop.hasLiveCoverage,
        })),
      },
    },
    cacheTtlSeconds("static", state),
  );
});

/**
 * Coverage caveats stated per operator. National Highways and BODS have different reach, and an
 * operator running only in London is covered by a different source from one running only outside.
 */
function coverageCaveatsFor(serviceAreas: readonly string[]): string[] {
  const caveats: string[] = [];
  if (serviceAreas.includes("london")) {
    caveats.push(
      "London services are covered by TfL, which publishes arrival predictions rather than vehicle positions, so vehicle-level figures are not available here.",
    );
  }
  if (serviceAreas.includes("non_london")) {
    caveats.push(
      "Services outside London are covered by the Bus Open Data Service, whose completeness varies by operator.",
    );
  }
  if (caveats.length === 0) {
    caveats.push("Coverage for this operator's area has not been established.");
  }
  return caveats;
}

/**
 * Envelope metadata for Pro responses. Coverage is deliberately reported as zero for the demo
 * snapshot: it covers none of the live network, and saying otherwise would be the exact
 * confusion the data-mode field exists to prevent.
 */
function proMeta(state: GovernorState, dataMode: string) {
  return buildMeta({
    sources: liveService?.health() ?? [],
    observedAt: null,
    coverage: dataMode === "live" ? 1 : 0,
    governorState: state,
    now: new Date(),
    safeMode: safeModeActive(state),
  });
}

export function resetWorkerState(): void {
  /* Module-level, and so is every reader below: a test that starts clean has to clear it too. */
  rateLimiter.reset();
  network = null;
  liveService = null;
  journeyService = null;
  proService = null;
  disruptions = null;
  weather = null;
  departures2 = null;
}

export function initialiseWorker(
  env: WorkerEnv,
  now: () => Date = () => new Date(),
  fetchImpl?: typeof fetch,
): void {
  if (!network && env.ARTIFACTS) {
    network = new NetworkReader(new R2BindingStore(env.ARTIFACTS));
  }
  if (!liveService) {
    liveService = new LiveService({ env, now, ...(fetchImpl === undefined ? {} : { fetchImpl }) });
  }
  if (!journeyService && env.ARTIFACTS) {
    journeyService = new JourneyService(new R2BindingStore(env.ARTIFACTS));
  }
  if (!proService) {
    proService = new ProService(env.ARTIFACTS ? new R2BindingStore(env.ARTIFACTS) : null);
  }
  if (!disruptions && env.ARTIFACTS) {
    disruptions = new DisruptionReader(new R2BindingStore(env.ARTIFACTS));
  }
  if (!weather && env.ARTIFACTS) {
    weather = new WeatherReader(new R2BindingStore(env.ARTIFACTS));
  }
  if (!departures2 && env.ARTIFACTS) {
    departures2 = new DepartureReader(new R2BindingStore(env.ARTIFACTS));
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: RequestContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    /*
     * Every response leaves through here, errors included.
     *
     * It used to be only the success path: a 404, a 405, a 429 or a 500 was returned before or
     * outside the block that added the CORS headers, so the browser refused to read it and the
     * app saw `net::ERR_FAILED` with no status at all. A stop that failed to load looked exactly
     * like a stop that could not be reached, which is precisely the distinction the passenger —
     * and anyone debugging this — needs.
     */
    const respond = (response: Response, rateLimitRemaining?: number): Response => {
      const headers = new Headers(response.headers);
      if (rateLimitRemaining !== undefined) {
        headers.set("X-RateLimit-Remaining", String(rateLimitRemaining));
      }
      for (const [key, value] of Object.entries(corsHeaders(origin, [env.PUBLIC_BASE_URL ?? ""]))) {
        headers.set(key, value);
      }
      return new Response(response.body, { status: response.status, headers });
    };

    if (request.method === "OPTIONS") {
      return withSecurityHeaders(
        new Response(null, {
          status: 204,
          headers: corsHeaders(origin, [env.PUBLIC_BASE_URL ?? ""]),
        }),
      );
    }

    // Read-only API, with one exception: RFC 8058 one-click unsubscribe is a POST, and mail
    // clients offering their native unsubscribe button will not fall back to GET.
    const isOneClickUnsubscribe = request.method === "POST" && url.pathname === "/v1/unsubscribe";
    if (request.method !== "GET" && !isOneClickUnsubscribe) {
      return respond(errorResponse("bad_request", "Only GET is supported", 405));
    }

    const decision = rateLimiter.check(clientKeyFor(request));
    if (!decision.allowed) {
      return respond(
        errorResponse(
          "rate_limited",
          "Too many requests. Please slow down.",
          429,
          decision.retryAfterSeconds,
        ),
        decision.remaining,
      );
    }

    initialiseWorker(env);

    const matched = router.match(request.method, url.pathname);
    if (!matched) {
      return respond(errorResponse("not_found", "Unknown endpoint", 404), decision.remaining);
    }

    try {
      const response = await matched.handler(request, { env, ctx, params: matched.params, url });
      return respond(response, decision.remaining);
    } catch (error) {
      // Never leak internals: the message is fixed and the detail stays in the log.
      console.error("Request failed", {
        path: url.pathname,
        message: error instanceof Error ? error.message : "unknown",
      });
      return respond(
        errorResponse("internal", "Something went wrong handling this request.", 500),
        decision.remaining,
      );
    } finally {
      /*
       * Every request that reaches the end of dispatch clears its own breadcrumb.
       *
       * This used to be left to the handler's residency callback, which several handlers never
       * reach: route detail returns early three times (no network, unknown route, no pattern),
       * nearby returns early when the search tiles are unreadable, journeys when the request is
       * malformed. Each of those left a breadcrumb set, and the next request would carry it out
       * as "a previous request DID NOT FINISH" — a death reported for a request that answered a
       * 404 perfectly well. A false positive here is worse than no instrument at all, because it
       * is indistinguishable from the thing being hunted.
       *
       * A `finally` on dispatch runs for every return path and every throw. The only request
       * that can now leave a breadcrumb behind is one that never returns from dispatch at all,
       * which is exactly the definition of the failure.
       */
      endBreadcrumb();
    }
  },
};

/**
 * The endpoints whose reads are measured in mebibytes.
 *
 * Named explicitly rather than inferred, so adding a cheap endpoint cannot accidentally put it
 * behind the gate, and so the list is reviewable against what each handler actually reads:
 *
 *  - `/v1/map` reads the stop and pattern tiles for a viewport.
 *  - `/v1/journeys` reads a corridor's trip shards, the largest read in the product.
 *  - `/v1/nearby` reads the stop tiles around a point.
 *  - `/v1/routes/:id` reads the pattern index and the pattern's stops.
 *  - `/v1/stops/:id` resolves the patterns calling at the stop.
 *  - `/v1/search` scans the prefix shards, which are about 5 MiB each.
 *  - `/v1/operators/:id` reads the operator's services and their patterns.
 *  - `/v1/vehicles/:ref` resolves the vehicle's pattern to name its route.
 *
 * `/v1/search` was the omission that mattered. The deployed flow walk begins by searching, and it
 * reported "got no further than the search" on all three viewports — the one endpoint the walk
 * could not get past was the one heavy endpoint left ungated.
 */
