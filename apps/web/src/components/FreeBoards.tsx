import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { type MapVehicleSummary, type StopWeather } from "@busstops/contracts";
import { apiClient } from "../lib/api.js";
import { type Bounds, vehicleHref } from "../lib/geo.js";
import {
  board,
  clock,
  conditions,
  hhmm,
  json,
  lastVehicle,
  match,
  route,
  stopByCode,
  timetable,
} from "../lib/free-data.js";
import { WeatherVignette } from "./WeatherVignette.js";
import { freshnessLabel } from "../lib/format.js";

type Match = ReturnType<typeof match>;
async function lookup(bus: MapVehicleSummary) {
  const index = await timetable(),
    line = bus.routePublicName?.trim().toUpperCase();
  if (!line) return null;
  const times = clock(index, new Date(Date.now() - 1000 * bus.freshnessSeconds));
  const areas = Object.keys(index.regions).filter((a) => index.regions[a]?.[line]);
  // Most urban route numbers recur in multiple regions. Do not choose on line number alone.
  const results = await Promise.allSettled(
    areas.map(async (a) => match(bus, await route(index, a, line), times)),
  );
  const found = results
    .flatMap((x) => (x.status === "fulfilled" && x.value ? [x.value] : []))
    .sort((a, b) => a.score - b.score);
  return found[0] ?? null;
}
export function FreeVehicle({
  id,
  bounds,
  compact = false,
}: {
  id: string;
  bounds: Bounds;
  compact?: boolean;
}) {
  const [state, set] = useState<{ bus: MapVehicleSummary | null; answer?: Match }>(() => ({
    bus: lastVehicle(id),
  }));
  const [done, finish] = useState(false);
  const { west, south, east, north } = bounds;
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    async function refresh() {
      let bus = lastVehicle(id);
      if (!bus || bus.freshnessSeconds > 90) {
        try {
          await apiClient.map({ west, south, east, north }, 15, controller.signal);
          bus = lastVehicle(id);
        } catch {
          /* retain the last dated position */
        }
      }
      if (!active) return;
      if (!bus) set({ bus });
      const answer = bus ? await lookup(bus).catch(() => null) : null;
      if (active) {
        set({ bus, answer });
        finish(true);
      }
    }
    void refresh();
    const interval = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 60000);
    return () => {
      clearInterval(interval);
      active = false;
      controller.abort();
    };
  }, [id, west, south, east, north]);
  const { bus, answer } = state;
  if (!bus)
    return (
      <p role="status">
        {done ? "This bus is no longer reporting in this area." : "Looking for this bus…"}
      </p>
    );
  return (
    <section>
      <span className="route-badge route-badge--inline">{bus.routePublicName}</span>
      <h2>{bus.destinationName ?? "Destination unavailable"}</h2>
      <p>
        {freshnessLabel(bus.freshnessSeconds)} · {bus.coordinate.lat.toFixed(4)},{" "}
        {bus.coordinate.lon.toFixed(4)}
      </p>
      {answer ? (
        <>
          <h3>Likely next stops</h3>
          <p className="small">
            {answer.score >= 10000
              ? "Typical route from the nearest stop. Today's journey and times are unconfirmed."
              : "Closest timetable match. Times follow the UK schedule. Live predictions are unavailable."}
          </p>
          <ol className="selected-vehicle__stops">
            {answer.rows.slice(0, compact ? 5 : 12).map((row, i) => (
              <li key={i}>
                <strong>{row.time}</strong>{" "}
                <Link to={"/stops/" + encodeURIComponent(row.code)}>{row.name}</Link>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p role="status">
          {done
            ? "No reliable timetable match for this position and destination."
            : "Checking the timetable…"}
        </p>
      )}
      <Link
        to={
          compact
            ? vehicleHref(id, { bounds })
            : "/live?bbox=" + [west, south, east, north].join(",")
        }
      >
        {compact ? "More about this bus" : "Back to the live map"}
      </Link>
    </section>
  );
}

type Visit = { when: number; line: string; time: string; dest: string };
export function distinctVisits(visits: Visit[]) {
  return [...new Map(visits.map((v) => [JSON.stringify([v.when, v.line, v.dest]), v])).values()]
    .sort((a, b) => a.when - b.when || a.line.localeCompare(b.line) || a.dest.localeCompare(b.dest))
    .slice(0, 12);
}
async function stopInfo(code: string) {
  const [entry, index] = await Promise.all([board(code), timetable()]);
  if (!entry) throw Error("Stop not covered");
  const [name, lat, lon, services] = entry,
    times = clock(index, new Date());
  const visits: Visit[] = [];
  // Cross-region routes can appear in several extracts. Check each line
  // before spending the remaining requests on alternate regions.
  const lines = new Map(services.map(([area, line]) => [line, area]));
  const ordered = [...services].sort(
    ([a, x], [b, y]) => Number(b === lines.get(y)) - Number(a === lines.get(x)),
  );
  const tasks = ordered.slice(0, 12).map(async ([area, line]) => {
    const data = await route(index, area, line);
    const id = data.stops.findIndex((s) => s[0] === code);
    for (const [mask, head, seq] of data.trips) {
      const ix = seq.findIndex((p) => p[0] === id);
      if (ix < 0 || ix === seq.length - 1) continue;
      const at = seq[ix]![2] ?? seq[ix]![1];
      for (let i = 0; i < times.length; i++) {
        const when = at - times[i]!;
        if (mask & (1 << i) && when >= 0 && when <= 14400)
          visits.push({
            when,
            line,
            time: hhmm(at),
            dest: data.stops[seq[seq.length - 1]![0]]![1] || head,
          });
      }
    }
  });
  const result = await Promise.allSettled(tasks);
  return {
    name,
    lat,
    lon,
    visits: distinctVisits(visits),
    partial: services.length > 12 || result.some((r) => r.status === "rejected"),
  };
}
export function FreeStop({ code, compact = false }: { code: string; compact?: boolean }) {
  const [info, set] = useState<Awaited<ReturnType<typeof stopInfo>> | null>();
  const [weather, update] = useState<StopWeather | null>(null);
  useEffect(() => {
    let active = true;
    async function refresh() {
      const result = await stopInfo(code).catch(() => null);
      if (!active) return;
      set(result);
      if (!result || compact) return;
      const { lat, lon } = result;
      const tile = Math.floor(lat) + "_" + Math.floor(lon);
      const cell = Math.floor(lat / 0.1) + "_" + Math.floor(lon / 0.1);
      const data = await json<{ records: StopWeather[] }>(
        conditions + "weather/cells/" + tile + ".json",
      ).catch(() => null);
      const w = data?.records.find((r) => r.cell === cell);
      if (active && w && Date.now() - Date.parse(w.retrievedAt) < 14400000) {
        const current = [w.current, ...w.next].find(
          (r) => Date.parse(r.time) <= Date.now() && Date.now() - Date.parse(r.time) < 3600000,
        );
        if (current)
          update({ ...w, current, next: w.next.filter((r) => Date.parse(r.time) > Date.now()) });
      }
    }
    void refresh();
    const interval = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 60000);
    return () => {
      clearInterval(interval);
      active = false;
    };
  }, [code, compact]);
  return (
    <section>
      <h2>{info?.name ?? stopByCode(code)?.name ?? code}</h2>
      {info === undefined ? (
        <p>Checking scheduled calls…</p>
      ) : !info ? (
        <p>No timetable available for this stop.</p>
      ) : (
        <>
          <p>Scheduled departures · UK time{info.partial ? " · Partial route coverage" : ""}</p>
          {info.visits.length ? (
            <ol className="selected-vehicle__stops">
              {info.visits.slice(0, compact ? 5 : 12).map((v, i) => (
                <li key={i}>
                  <strong>
                    {v.time} · {v.line}
                  </strong>{" "}
                  {v.dest}
                </li>
              ))}
            </ol>
          ) : (
            <p>No scheduled departures found in the next four hours.</p>
          )}
          {!compact && weather && <WeatherVignette weather={weather} atcoCode={code} />}
        </>
      )}
      <Link to={compact ? "/stops/" + encodeURIComponent(code) : "/live"}>
        {compact ? "Everything about this stop" : "Back to the live map"}
      </Link>
    </section>
  );
}
