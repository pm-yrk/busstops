import { useEffect, useState } from "react";
import type { MapStopSummary, MapVehicleSummary } from "@busstops/contracts";
import type { StyleSpecification } from "maplibre-gl";
import { MapView } from "../components/MapView.js";
import "../components/SelectedVehicleBoard.css";
import "./LiveMapPage.css";

const BOUNDS = { west: -1.551, south: 53.792, east: -1.532, north: 53.802 };
const STOP_LOCATIONS: ReadonlyArray<readonly [number, number, string]> = [
  [-1.5478, 53.7955, "Leeds Rail Station"],
  [-1.5447, 53.7952, "City Square"],
  [-1.5419, 53.7946, "Boar Lane"],
  [-1.5379, 53.7965, "Leeds City Bus Station"],
];
const STOPS: MapStopSummary[] = STOP_LOCATIONS.map(([lon, lat, name], index) => ({
  id: `00000000-0000-4000-8000-00000000000${index}`,
  atcoCode: `demo-${index}`,
  name,
  coordinate: { lon, lat },
  routePublicNames: ["D1"],
  hasLiveCoverage: false,
}));

const SECONDS_BETWEEN_STOPS = 12;
const JOURNEY_SECONDS = (STOPS.length - 1) * SECONDS_BETWEEN_STOPS;
const LOOP_SECONDS = JOURNEY_SECONDS * 2;

const STYLE: StyleSpecification = {
  version: 8,
  sources: {
    route: {
      type: "geojson",
      data: {
        type: "Feature",
        properties: {},
        geometry: {
          type: "LineString",
          coordinates: STOPS.map(({ coordinate }) => [coordinate.lon, coordinate.lat]),
        },
      },
    },
  },
  layers: [
    { id: "background", type: "background", paint: { "background-color": "#eae8e0" } },
    {
      id: "route",
      source: "route",
      type: "line",
      layout: { "line-join": "round" },
      paint: { "line-color": "#5b6277", "line-width": 5 },
    },
  ],
};

function busAt(second: number, offset: number, vehicleRef: string) {
  const progress = (second + offset) % LOOP_SECONDS;
  const ordered = progress < JOURNEY_SECONDS ? STOPS : [...STOPS].reverse();
  const elapsed = progress % JOURNEY_SECONDS;
  const index = Math.floor(elapsed / SECONDS_BETWEEN_STOPS);
  const fraction = (elapsed % SECONDS_BETWEEN_STOPS) / SECONDS_BETWEEN_STOPS;
  // The clock is modulo the journey duration, so both stops of this segment exist.
  const { coordinate: start } = ordered[index]!;
  const { coordinate: end } = ordered[index + 1]!;
  const vehicle: MapVehicleSummary = {
    vehicleRef,
    coordinate: {
      lon: start.lon + (end.lon - start.lon) * fraction,
      lat: start.lat + (end.lat - start.lat) * fraction,
    },
    bearingDegrees: null,
    routePublicName: "D1",
    routeId: null,
    routePatternId: null,
    destinationName: ordered[ordered.length - 1]!.name,
    delaySeconds: 0,
    freshnessSeconds: 0,
    motionState: "moving",
  };
  return {
    vehicle,
    nextStops: ordered.slice(index + 1).map((stop, next) => ({
      ...stop,
      seconds: (index + next + 1) * SECONDS_BETWEEN_STOPS - elapsed,
    })),
  };
}

export function MapDemoPage() {
  const [second, setSecond] = useState(0);
  const [playing, setPlaying] = useState(
    () => !globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
  );
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      if (!document.hidden) setSecond((value) => (value + 1) % LOOP_SECONDS);
    }, 1000);
    return () => clearInterval(timer);
  }, [playing]);

  const buses = [busAt(second, 4, "Bus A"), busAt(second, 48, "Bus B")];
  const selection = buses.find(({ vehicle }) => vehicle.vehicleRef === selected);

  return (
    <div className="live-map">
      <div className="live-map__controls">
        <h1 className="live-map__title">Interactive map demo</h1>
        <p>
          Simulated buses on a schematic Leeds route. Positions and arrival times are illustrative.
        </p>
        <p>Choose a bus to see its direction and next stops as it moves along the route.</p>
        <div className="live-map__control-row">
          <button type="button" className="button-quiet" onClick={() => setPlaying(!playing)}>
            {playing ? "Pause demo" : "Play demo"}
          </button>
          <a href="https://preview.busstops.pages.dev/live">Open live map</a>
        </div>
        <h2>Buses on route D1</h2>
        <ul className="live-map__list">
          {buses.map(({ vehicle }) => (
            <li key={vehicle.vehicleRef}>
              <button
                type="button"
                className="button-quiet"
                aria-pressed={selected === vehicle.vehicleRef}
                onClick={() => setSelected(vehicle.vehicleRef)}
              >
                {vehicle.vehicleRef} · {vehicle.destinationName}
              </button>
            </li>
          ))}
        </ul>
        {selection && (
          <section aria-label={`Details for ${selected}`}>
            <h2>Towards {selection.vehicle.destinationName}</h2>
            <h3>Next stops</h3>
            <ol className="selected-vehicle__stops">
              {selection.nextStops.map((stop) => (
                <li key={stop.id}>
                  {stop.name} · {stop.seconds} demo sec
                </li>
              ))}
            </ol>
          </section>
        )}
      </div>
      <div className="live-map__body">
        <div className="live-map__canvas">
          <MapView
            bounds={BOUNDS}
            style={STYLE}
            stops={STOPS}
            vehicles={buses.map(({ vehicle }) => vehicle)}
            selectedVehicleRef={selected}
            onSelectVehicle={setSelected}
            showStops
            showVehicles
          />
        </div>
      </div>
    </div>
  );
}
