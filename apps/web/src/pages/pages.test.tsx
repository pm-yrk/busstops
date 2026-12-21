import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DisruptionsResponse,
  JourneyPlanResponse,
  OperatorDetailResponse,
  ResponseMeta,
  RouteDetailResponse,
} from "@busstops/contracts";
import { DisruptionsPage } from "./DisruptionsPage.js";
import { JourneyPage, clockLabel } from "./JourneyPage.js";
import { LiveMapPage } from "./LiveMapPage.js";
import { OperatorPage } from "./OperatorPage.js";
import { RoutePage } from "./RoutePage.js";
import { SearchPage } from "./SearchPage.js";
import { VehiclePage } from "./VehiclePage.js";
import { ApiError, apiClient } from "../lib/api.js";

const meta: ResponseMeta = {
  generatedAt: "2026-09-03T09:00:00.000Z",
  observedAt: "2026-09-03T08:59:30.000Z",
  sources: [],
  coverage: 1,
  degradation: "normal",
  governorState: "green",
  attribution: ["Contains public sector information"],
};

afterEach(() => {
  vi.restoreAllMocks();
});

function renderAt(path: string, pattern: string, element: ReactElement) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={pattern} element={element} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("RoutePage", () => {
  const response: RouteDetailResponse = {
    meta,
    data: {
      route: {
        id: "00000000-0000-5000-8000-000000000001",
        provenance: { source: "bods", retrievedAt: meta.generatedAt, externalIds: [] },
        ingestedAt: meta.generatedAt,
        qualityFlags: ["ok"],
        operatorId: "00000000-0000-5000-8000-0000000000aa",
        publicName: "72",
        mode: "bus",
        description: "Leeds to Bradford",
        coverageArea: "non_london",
        validFrom: "2026-01-01T00:00:00.000Z",
        validTo: null,
      },
      operator: {
        id: "00000000-0000-5000-8000-0000000000aa",
        provenance: { source: "bods", retrievedAt: meta.generatedAt, externalIds: [] },
        ingestedAt: meta.generatedAt,
        qualityFlags: ["ok"],
        name: "First West Yorkshire",
        licenceRegistryIds: [],
        ticketDomains: [],
        serviceAreas: ["non_london"],
        active: true,
      },
      variants: [
        {
          patternId: "00000000-0000-5000-8000-0000000000b1",
          direction: "outbound",
          description: "Leeds City Bus Station to Bradford Interchange",
          distanceMetres: 14200,
          stops: [
            {
              stopId: "00000000-0000-5000-8000-0000000000c1",
              atcoCode: "450010001",
              name: "Leeds City Bus Station",
              locality: "Leeds",
              sequence: 0,
            },
            {
              stopId: "00000000-0000-5000-8000-0000000000c2",
              atcoCode: "450010002",
              name: "Bradford Interchange",
              locality: "Bradford",
              sequence: 1,
            },
          ],
        },
      ],
      activeVehicles: [],
      headwaySummary: null,
      reliability: [],
      incidents: [],
      disruptions: [],
      ticketUrl: null,
    },
  };

  it("shows the stop sequence and the operator", async () => {
    vi.spyOn(apiClient, "route").mockResolvedValue(response);
    renderAt("/routes/r1", "/routes/:routeId", <RoutePage />);

    /*
     * The heading names the route by its number first and then by where it goes.
     *
     * It used to be the description alone — "Leeds to Bradford" — with the number only in the
     * badge beside it, so the page's heading, its document title and the first thing a screen
     * reader announced all identified the route by its destinations rather than by what is written
     * on the front of the bus. A passenger looking for the 36 is looking for "36".
     */
    const heading = await screen.findByRole("heading", { level: 1 });
    expect(heading.textContent).toContain(response.data.route.publicName);
    expect(heading.textContent).toContain("Leeds to Bradford");

    expect(screen.getByRole("link", { name: "First West Yorkshire" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Leeds City Bus Station" })).toBeTruthy();
  });

  /*
   * The page opens on the route, not on whichever pattern the API happened to list first.
   *
   * `variants` is sorted by direction before length, so a service whose inbound short working sorts
   * first opened on its shortest pattern while the real one sat behind a tab. A passenger means the
   * long one by "the route".
   */
  it("opens on the pattern with the most stops, whatever order they arrive in", async () => {
    const shortWorking = {
      patternId: "00000000-0000-5000-8000-0000000000b2",
      direction: "inbound" as const,
      description: "Leeds City Bus Station to Bradford Interchange",
      distanceMetres: 4200,
      stops: response.data.variants[0]!.stops.slice(0, 2),
    };
    const fullRoute = {
      ...response.data.variants[0]!,
      stops: [
        ...response.data.variants[0]!.stops,
        {
          stopId: "00000000-0000-5000-8000-0000000000c3",
          atcoCode: "450010003",
          name: "Pudsey Market",
          locality: "Pudsey",
          sequence: 2,
        },
      ],
    };
    // Inbound first, which is the order the API's own sort produces.
    vi.spyOn(apiClient, "route").mockResolvedValue({
      ...response,
      data: { ...response.data, variants: [shortWorking, fullRoute] },
    });
    renderAt("/routes/r1", "/routes/:routeId", <RoutePage />);

    // The third stop only exists on the full pattern, so finding it is the whole assertion.
    expect(await screen.findByRole("link", { name: "Pudsey Market" })).toBeTruthy();
    expect(screen.getAllByText(/3 stops/).length).toBeGreaterThan(0);
  });

  it("says so when the route was read short, instead of drawing it as whole", async () => {
    /*
     * The Worker has always sent `complete`, and the page destructured every field except that
     * one. A sequence cut off by a byte budget was drawn with the same line of dots as a whole
     * route, so a stop missing from the list read as a stop the bus does not call at.
     */
    vi.spyOn(apiClient, "route").mockResolvedValue({
      ...response,
      data: { ...response.data, complete: false },
    });
    renderAt("/routes/r1", "/routes/:routeId", <RoutePage />);

    expect(await screen.findByText(/may be missing stops/)).toBeTruthy();
    // And it says what the gap is not, because a missing stop reads as a skipped one.
    expect(screen.getByText(/not a statement that the bus skips them/)).toBeTruthy();
  });

  it("draws no such warning on a route that came back whole", async () => {
    vi.spyOn(apiClient, "route").mockResolvedValue({
      ...response,
      data: { ...response.data, complete: true },
    });
    renderAt("/routes/r1", "/routes/:routeId", <RoutePage />);

    await screen.findByRole("heading", { name: /Where it goes/i });
    expect(screen.queryByText(/may be missing stops/)).toBeNull();
  });

  it("says the frequency is ours to work out, not the timetable's to support", async () => {
    /*
     * The wording this asserts used to be "this route's timetable does not support a meaningful
     * frequency", which is a claim about the bus service — true of a route with three journeys a
     * day — and it appeared on every route, because the Worker sends `headwaySummary: null`
     * unconditionally. Our own missing figure must not be reported as a fact about the buses, so
     * the absent sentence is asserted as well as the present one.
     */
    vi.spyOn(apiClient, "route").mockResolvedValue(response);
    renderAt("/routes/r1", "/routes/:routeId", <RoutePage />);

    expect(await screen.findByText(/do not state a frequency for this route yet/)).toBeTruthy();
    expect(screen.queryByText(/does not support a meaningful frequency/)).toBeNull();
  });

  it("prints the frequency when there is one, instead of the explanation", async () => {
    vi.spyOn(apiClient, "route").mockResolvedValue({
      ...response,
      data: { ...response.data, headwaySummary: "About every 12 minutes" },
    });
    renderAt("/routes/r1", "/routes/:routeId", <RoutePage />);

    expect(await screen.findByText("About every 12 minutes")).toBeTruthy();
    expect(screen.queryByText(/do not state a frequency/)).toBeNull();
  });

  it("distinguishes a feed outage from there genuinely being no buses", async () => {
    vi.spyOn(apiClient, "route").mockResolvedValue({
      ...response,
      meta: { ...meta, degradation: "scheduled_only" },
    });
    renderAt("/routes/r1", "/routes/:routeId", <RoutePage />);

    expect(await screen.findByText(/Live vehicle data is not available/)).toBeTruthy();
    expect(screen.getByText(/timetable below is unaffected/)).toBeTruthy();
  });

  /*
   * One stop, one URL.
   *
   * This page linked to a stop by its internal UUID while everywhere else linked by ATCO code.
   * Both resolve, which is why it went unnoticed — and it meant a link shared from a route page
   * looked nothing like the same link shared from the map or from a departure board.
   */
  it("links to stops by the code on the pole, not by an internal identifier", async () => {
    vi.spyOn(apiClient, "route").mockResolvedValue(response);
    renderAt("/routes/r1", "/routes/:routeId", <RoutePage />);

    const link = await screen.findByRole("link", { name: "Leeds City Bus Station" });
    expect(link).toHaveAttribute("href", "/stops/450010001");

    for (const anchor of screen.getAllByRole("link")) {
      // No stop link may carry a UUID: that is the shape the bug had.
      expect(anchor.getAttribute("href") ?? "").not.toMatch(/^\/stops\/[0-9a-f]{8}-/);
    }
  });

  /*
   * A route page showed nothing about disruption unless the intelligence pipeline had derived an
   * incident — and it has derived none. So a route with a published closure on it was a page that
   * said nothing, on a site whose subject is saying what is known.
   */
  it("shows what the operator has announced about the route", async () => {
    vi.spyOn(apiClient, "route").mockResolvedValue({
      ...response,
      data: {
        ...response.data,
        disruptions: [
          {
            id: "bods-sx:72",
            source: "bods_situations",
            sourceRef: "72",
            publisher: "First West Yorkshire",
            officialStatus: "official",
            lifecycle: "open",
            severity: "severe",
            summary: "Road closed at Stanningley Bypass",
            reason: null,
            startsAt: meta.generatedAt,
            endsAt: null,
            updatedAt: meta.generatedAt,
            affectedRoutes: [],
            affectedStops: [],
            affectedAreas: [],
            infoLinks: [],
            attribution: "Bus Open Data Service",
            provenance: { source: "bods", retrievedAt: meta.generatedAt, externalIds: [] },
          },
        ],
      },
    } as never);
    renderAt("/routes/r1", "/routes/:routeId", <RoutePage />);

    expect(await screen.findByText("Road closed at Stanningley Bypass")).toBeTruthy();
  });
});

describe("OperatorPage", () => {
  const response: OperatorDetailResponse = {
    meta,
    data: {
      operator: {
        id: "00000000-0000-5000-8000-0000000000aa",
        provenance: { source: "bods", retrievedAt: meta.generatedAt, externalIds: [] },
        ingestedAt: meta.generatedAt,
        qualityFlags: ["ok"],
        name: "First West Yorkshire",
        licenceRegistryIds: [],
        ticketDomains: [],
        serviceAreas: ["non_london"],
        active: true,
      },
      routes: [
        {
          id: "00000000-0000-5000-8000-000000000001",
          publicName: "72",
          description: "Leeds to Bradford",
        },
      ],
      metrics: [
        {
          label: "Punctuality",
          value: null,
          unit: "percent",
          denominator: 3,
          suppressed: true,
          note: "Based on 3 observations; 20 are needed before a figure is published.",
          confidence: null,
        },
      ],
      rankingEligible: false,
      rankingIneligibleReason: "Not enough published observations to compare this operator.",
      coverageCaveats: ["Coverage outside London comes from the Bus Open Data Service."],
      incidents: [],
    },
  };

  /*
   * An operator with forty undescribed routes printed "No description published" forty times.
   * A wall of the same absence reads as a broken page rather than as a gap in the data, so the
   * absence is counted once and the badge carries the route on its own.
   */
  it("counts the missing descriptions once instead of repeating the absence", async () => {
    vi.spyOn(apiClient, "operator").mockResolvedValue({
      ...response,
      data: {
        ...response.data,
        routes: [
          { id: "00000000-0000-5000-8000-000000000001", publicName: "72", description: null },
          { id: "00000000-0000-5000-8000-000000000002", publicName: "16", description: null },
        ],
      },
    });
    renderAt("/operators/o1", "/operators/:operatorId", <OperatorPage />);

    expect(await screen.findByText("First West Yorkshire")).toBeTruthy();
    expect(screen.queryByText(/No description published/)).toBeNull();
    expect(screen.getByText(/None of these routes has a description/)).toBeTruthy();
    // The routes themselves are still there, named by their badge.
    expect(screen.getByText("72")).toBeTruthy();
    expect(screen.getByText("16")).toBeTruthy();
  });

  it("shows a dash and the reason instead of a suppressed figure", async () => {
    vi.spyOn(apiClient, "operator").mockResolvedValue(response);
    renderAt("/operators/o1", "/operators/:operatorId", <OperatorPage />);

    expect(await screen.findByText("First West Yorkshire")).toBeTruthy();
    expect(screen.getByText("—")).toBeTruthy();
    expect(screen.getByText(/20 are needed before a figure is published/)).toBeTruthy();
  });

  it("states that the operator cannot be ranked", async () => {
    vi.spyOn(apiClient, "operator").mockResolvedValue(response);
    renderAt("/operators/o1", "/operators/:operatorId", <OperatorPage />);
    expect(await screen.findByText(/Not enough published observations to compare/)).toBeTruthy();
  });

  it("lists what the data does and does not cover", async () => {
    vi.spyOn(apiClient, "operator").mockResolvedValue(response);
    renderAt("/operators/o1", "/operators/:operatorId", <OperatorPage />);
    expect(await screen.findByText(/Bus Open Data Service/)).toBeTruthy();
  });
});

describe("DisruptionsPage", () => {
  const response: DisruptionsResponse = {
    meta,
    data: {
      official: [],
      sourcesQueried: [],
      officialCollectedAt: null,
      byDelayBurden: [],
      byAbnormality: [],
      uncoveredAreas: ["No incident analysis has been published yet."],
    },
  };

  it("offers both rankings and explains how they differ", async () => {
    vi.spyOn(apiClient, "disruptions").mockResolvedValue(response);
    render(
      <MemoryRouter>
        <DisruptionsPage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole("tab", { name: /largest delay burden/i })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /most abnormal/i })).toBeTruthy();
    expect(screen.getByText(/total passenger time lost/i)).toBeTruthy();

    await userEvent.click(screen.getByRole("tab", { name: /most abnormal/i }));
    expect(screen.getByText(/how far conditions are from normal/i)).toBeTruthy();
  });

  it("never lets an empty list read as nothing being wrong", async () => {
    vi.spyOn(apiClient, "disruptions").mockResolvedValue(response);
    render(
      <MemoryRouter>
        <DisruptionsPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/No incident analysis has been published yet/)).toBeTruthy();
    expect(screen.getByText(/does not mean nothing is wrong where we cannot/i)).toBeTruthy();
  });
});

describe("JourneyPage", () => {
  const plan: JourneyPlanResponse = {
    meta,
    data: {
      serviceDate: "2026-09-03",
      options: [
        {
          ranking: "fastest",
          legs: [
            {
              mode: "walk",
              fromStopId: null,
              toStopId: "s1",
              fromName: "Where you are",
              toName: "Leeds City Bus Station",
              fromCoordinate: { lat: 53.7955, lon: -1.5478 },
              toCoordinate: { lat: 53.7971, lon: -1.5401 },
              departureSeconds: 32_400,
              arrivalSeconds: 32_700,
              departAtExpected: "2026-09-03T09:00:00.000Z",
              arriveAtExpected: "2026-09-03T09:05:00.000Z",
            },
            {
              mode: "bus",
              fromStopId: "s1",
              toStopId: "s2",
              fromName: "Leeds City Bus Station",
              toName: "Bradford Interchange",
              fromCoordinate: { lat: 53.7971, lon: -1.5401 },
              toCoordinate: { lat: 53.7929, lon: -1.7514 },
              routeId: "service-72",
              routePatternId: "pattern-72-outbound",
              routeName: "72",
              headsign: "Bradford",
              departureSeconds: 32_760,
              arrivalSeconds: 34_500,
              departAtExpected: "2026-09-03T09:06:00.000Z",
              arriveAtExpected: "2026-09-03T09:35:00.000Z",
            },
          ],
          departureSeconds: 32_400,
          arrivalSeconds: 34_500,
          arrivalLowSeconds: 34_200,
          arrivalHighSeconds: 35_400,
          totalWalkSeconds: 300,
          changeCount: 0,
          boardingStopId: "s1",
          confidence: { level: "medium", score: 0.6, reasons: ["scheduled data only"] },
        },
      ],
      explanation: null,
      unavailableReason: null,
    },
  };

  it("shows arrival as a range, never a single time", async () => {
    vi.spyOn(apiClient, "search").mockResolvedValue({
      meta,
      data: {
        results: [
          {
            kind: "stop",
            id: "s1",
            title: "Leeds City Bus Station",
            coordinate: { lat: 53.79, lon: -1.54 },
          },
        ],
      },
    });
    vi.spyOn(apiClient, "journey").mockResolvedValue(plan);

    render(
      <MemoryRouter>
        <JourneyPage />
      </MemoryRouter>,
    );

    await userEvent.type(screen.getByLabelText("From"), "leeds");
    await userEvent.click(await screen.findByRole("button", { name: /Leeds City Bus Station/ }));
    await userEvent.type(screen.getByLabelText("To"), "leeds");
    await userEvent.click(await screen.findByRole("button", { name: /Leeds City Bus Station/ }));
    await userEvent.click(screen.getByRole("button", { name: /plan journey/i }));

    const arrival = await screen.findByText(/Arrive between/);
    expect(arrival.textContent).toMatch(/Arrive between \d{2}:\d{2} and \d{2}:\d{2}/);
  });

  /*
   * The deployed sweep found this at all three widths: "Plan a journey", forty-eight words, and
   * no itinerary — while the same corridor planned fine through the API in under two seconds.
   * `/journey?fromLat=…&toLat=…` is how a destination tapped on the map arrives here, and the
   * page seeded both fields from the URL and then waited for somebody to press a button they had
   * effectively already pressed.
   */
  it("plans on arrival when both ends came from the link", async () => {
    const journey = vi.spyOn(apiClient, "journey").mockResolvedValue(plan);

    render(
      <MemoryRouter
        initialEntries={[
          "/journey?fromLat=53.7965&fromLon=-1.5478&fromLabel=Leeds" +
            "&toLat=53.8659&toLon=-1.6606&toLabel=Leeds%20Bradford%20Airport",
        ]}
      >
        <JourneyPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Arrive between/)).toBeTruthy();
    expect(journey).toHaveBeenCalledTimes(1);
    expect(journey.mock.calls[0]![0]).toEqual({ lat: 53.7965, lon: -1.5478 });
    expect(journey.mock.calls[0]![1]).toEqual({ lat: 53.8659, lon: -1.6606 });
  });

  /*
   * A journey asked for by a link is never silent, at any moment between the ask and the answer.
   *
   * The deployed sweep found the page showing "Plan a journey", ninety-one words and no
   * explanation, on two widths in the same run. The cause was a race: the plan was dispatched on
   * a `setTimeout` whose `clearTimeout` was the effect's cleanup, while the "already planned" ref
   * was set immediately — so a re-render inside that tick cancelled the request and the re-run
   * declined to send it again. The page then had no plan, no error and no loading state, and every
   * branch rendered `null`.
   *
   * This asserts the invariant rather than the mechanism: from the first paint until the answer
   * arrives, the page says it is working on it.
   */
  /*
   * Dispatched inside the effect, with no tick in between, which is the mechanism rather than the
   * symptom. The symptom test below cannot reproduce the race — jsdom renders nothing inside the
   * cancelled tick, so a restored `setTimeout` still passes it — and that is precisely why this
   * one asserts the call has already happened by the time `render` returns. Reintroduce a deferred
   * dispatch and this fails immediately.
   */
  it("asks for the plan synchronously, leaving no tick for a cleanup to cancel it", () => {
    const journey = vi.spyOn(apiClient, "journey").mockResolvedValue(plan);

    render(
      <MemoryRouter
        initialEntries={[
          "/journey?fromLat=53.7965&fromLon=-1.5478&fromLabel=Leeds" +
            "&toLat=53.8659&toLon=-1.6606&toLabel=Leeds%20Bradford%20Airport",
        ]}
      >
        <JourneyPage />
      </MemoryRouter>,
    );

    // No await: React has flushed the effect, and the request must already be out.
    expect(journey).toHaveBeenCalledTimes(1);
  });

  it("never shows a bare form when a link asked it to plan", async () => {
    let settle: ((value: typeof plan) => void) | null = null;
    vi.spyOn(apiClient, "journey").mockImplementation(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );

    render(
      <MemoryRouter
        initialEntries={[
          "/journey?fromLat=53.7965&fromLon=-1.5478&fromLabel=Leeds" +
            "&toLat=53.8659&toLon=-1.6606&toLabel=Leeds%20Bradford%20Airport",
        ]}
      >
        <JourneyPage />
      </MemoryRouter>,
    );

    // In flight: the page says so rather than showing the form it was handed. Named twice on
    // purpose — a visually-hidden live region and a visible caption — so this counts rather than
    // expecting one.
    expect((await screen.findAllByText(/Planning your journey/i)).length).toBeGreaterThan(0);

    settle!(plan);
    expect(await screen.findByText(/Arrive between/)).toBeTruthy();
    // And the working state goes when the answer arrives.
    expect(screen.queryAllByText(/Planning your journey/i)).toEqual([]);
  });

  it("says why when a link's journey comes back with nothing", async () => {
    vi.spyOn(apiClient, "journey").mockResolvedValue({
      ...plan,
      data: {
        ...plan.data,
        options: [],
        unavailableReason: "We could not read the whole network along this corridor.",
      },
    });

    render(
      <MemoryRouter
        initialEntries={[
          "/journey?fromLat=53.7965&fromLon=-1.5478&fromLabel=Leeds" +
            "&toLat=53.8659&toLon=-1.6606&toLabel=Leeds%20Bradford%20Airport",
        ]}
      >
        <JourneyPage />
      </MemoryRouter>,
    );

    expect(
      await screen.findByText(/could not read the whole network along this corridor/),
    ).toBeTruthy();
    expect(screen.queryAllByText(/Planning your journey/i)).toEqual([]);
  });

  /* Half a link is not a request: one endpoint seeded is a form to finish, not a plan to run. */
  it("does not plan when the link carries only one end", async () => {
    const journey = vi.spyOn(apiClient, "journey").mockResolvedValue(plan);

    render(
      <MemoryRouter initialEntries={["/journey?fromLat=53.7965&fromLon=-1.5478&fromLabel=Leeds"]}>
        <JourneyPage />
      </MemoryRouter>,
    );

    expect(await screen.findByLabelText("To")).toBeTruthy();
    expect(journey).not.toHaveBeenCalled();
  });

  it("says the journey could not be planned instead of showing an empty list", async () => {
    vi.spyOn(apiClient, "search").mockResolvedValue({
      meta,
      data: {
        results: [
          { kind: "stop", id: "s1", title: "Somewhere", coordinate: { lat: 53.79, lon: -1.54 } },
        ],
      },
    });
    vi.spyOn(apiClient, "journey").mockResolvedValue({
      ...plan,
      data: {
        ...plan.data,
        options: [],
        unavailableReason: "No timetable data is published for this area yet.",
      },
    });

    render(
      <MemoryRouter>
        <JourneyPage />
      </MemoryRouter>,
    );

    await userEvent.type(screen.getByLabelText("From"), "some");
    await userEvent.click(await screen.findByRole("button", { name: /Somewhere/ }));
    await userEvent.type(screen.getByLabelText("To"), "some");
    await userEvent.click(await screen.findByRole("button", { name: /Somewhere/ }));
    await userEvent.click(screen.getByRole("button", { name: /plan journey/i }));

    expect(
      await screen.findByText(/No timetable data is published for this area yet/),
    ).toBeTruthy();
  });

  it("accepts a destination handed over from the map or a stop page", async () => {
    vi.spyOn(apiClient, "journey").mockResolvedValue(plan);

    render(
      <MemoryRouter
        initialEntries={[
          "/journey?toLat=53.79650&toLon=-1.53790&toLabel=Leeds%20City%20Bus%20Station",
        ]}
      >
        <JourneyPage />
      </MemoryRouter>,
    );

    // Pre-filled, so the reader does not have to search for the place they just tapped.
    expect(screen.getByText("Leeds City Bus Station")).toBeTruthy();
    expect(screen.queryByLabelText("To")).toBeNull();
  });

  it("ignores a malformed handover rather than half-applying it", () => {
    render(
      <MemoryRouter initialEntries={["/journey?toLat=nonsense&toLabel=Somewhere"]}>
        <JourneyPage />
      </MemoryRouter>,
    );
    expect(screen.getByLabelText("To")).toBeTruthy();
  });

  it("tells the reader their location is not stored", () => {
    render(
      <MemoryRouter>
        <JourneyPage />
      </MemoryRouter>,
    );
    expect(screen.getByText(/are not stored/)).toBeTruthy();
  });

  /*
   * These two assertions used to read 01:10 and 09:00, which is what the arithmetic produced and
   * not what a passenger's clock says. The seconds are counted from `${serviceDate}T00:00:00Z`,
   * so dividing them up renders a UTC clock face — and for the seven months of British Summer
   * Time that is an hour behind the wall, which made every planned journey look like it had
   * already gone. The old numbers were the implementation written down rather than the
   * requirement, so they move.
   */
  it("renders a journey time on the passenger's clock, through British Summer Time", () => {
    // 3 September is BST (UTC+1): nine hours after UTC midnight is ten in the morning here.
    expect(clockLabel(32_400, "2026-09-03")).toBe("10:00");
    // And past midnight is the next day's clock rather than 25:10.
    expect(clockLabel(90_600, "2026-09-03")).toBe("02:10");
  });

  it("renders the same seconds an hour differently once the clocks go back", () => {
    // 3 January is GMT, so the offset is zero and the arithmetic and the clock agree.
    expect(clockLabel(32_400, "2026-01-03")).toBe("09:00");
    expect(clockLabel(90_600, "2026-01-03")).toBe("01:10");
  });
});

describe("the live map's deep link", () => {
  /**
   * The viewport the page asked the API for, which is the only observable that says where the
   * map actually opened.
   */
  function bboxFromFirstCall(): string {
    const call = vi.mocked(apiClient.mapLayer).mock.calls[0];
    const bounds = call?.[0] as { west: number; south: number; east: number; north: number };
    return [bounds.west, bounds.south, bounds.east, bounds.north].join(",");
  }

  function renderLive(path: string) {
    vi.spyOn(apiClient, "mapLayer").mockImplementation(
      () => new Promise(() => {}) as ReturnType<typeof apiClient.mapLayer>,
    );
    return renderAt(path, "/live", <LiveMapPage />);
  }

  it("opens on the viewport the URL names", () => {
    renderLive("/live?bbox=-1.12,53.94,-1.03,53.99");
    // York, not the Leeds default.
    expect(bboxFromFirstCall()).toBe("-1.12,53.94,-1.03,53.99");
  });

  it("opens on the default camera when no viewport is named", () => {
    renderLive("/live");
    expect(bboxFromFirstCall()).toBe("-1.6,53.775,-1.49,53.825");
  });

  /*
   * A half-understood bbox would frame somewhere nobody asked for. Every one of these falls back
   * to the default rather than being corrected into a viewport of its own.
   */
  it.each([
    ["too few numbers", "/live?bbox=-1.12,53.94,-1.03"],
    ["not numbers", "/live?bbox=york,please,now,thanks"],
    ["inverted west and east", "/live?bbox=-1.03,53.94,-1.12,53.99"],
    ["inverted south and north", "/live?bbox=-1.12,53.99,-1.03,53.94"],
    ["off the planet", "/live?bbox=-400,53.94,-1.03,53.99"],
  ])("ignores a bbox that is %s", (_why, path) => {
    renderLive(path);
    expect(bboxFromFirstCall()).toBe("-1.6,53.775,-1.49,53.825");
  });
});

/*
 * Where the live map opens, now that it opens around the passenger.
 *
 * The observable is the viewport the page asks `/v1/map` for: that is the only thing which says
 * where the camera actually went, and in jsdom there is no renderer to ask instead. jsdom also has
 * no `navigator.geolocation`, so each test installs the browser it wants to describe — including
 * the absent one, which is what keeps the Leeds fallback honest.
 */
describe("the live map opening around the passenger", () => {
  function requestedBoxes(): Array<{ west: number; south: number; east: number; north: number }> {
    return vi
      .mocked(apiClient.mapLayer)
      .mock.calls.map(
        (call) => call[0] as { west: number; south: number; east: number; north: number },
      );
  }

  function installGeolocation(
    behaviour: (
      ok: (p: globalThis.GeolocationPosition) => void,
      fail: (e: unknown) => void,
    ) => void,
  ) {
    const getCurrentPosition = vi.fn(behaviour);
    Object.defineProperty(globalThis.navigator, "geolocation", {
      configurable: true,
      value: { getCurrentPosition, watchPosition: vi.fn(() => 1), clearWatch: vi.fn() },
    });
    return getCurrentPosition;
  }

  /** Leeds: the camera a refusal, a timeout or an explicit link gets. */
  const FALLBACK = "-1.6,53.775,-1.49,53.825";

  function boxLabel(box: { west: number; south: number; east: number; north: number }): string {
    return [box.west, box.south, box.east, box.north].join(",");
  }

  function renderLive(path: string, pattern = "/live") {
    vi.spyOn(apiClient, "mapLayer").mockImplementation(
      () => new Promise(() => {}) as ReturnType<typeof apiClient.mapLayer>,
    );
    return renderAt(path, pattern, <LiveMapPage />);
  }

  afterEach(() => {
    Reflect.deleteProperty(globalThis.navigator, "geolocation");
  });

  it("asks the browser where we are when nothing else says where to look", () => {
    const ask = installGeolocation(() => {});
    renderLive("/live");
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("opens around the passenger once the browser answers", async () => {
    installGeolocation((ok) =>
      ok({
        coords: { latitude: 52.6277, longitude: 1.2985, accuracy: 30 },
      } as globalThis.GeolocationPosition),
    );
    renderLive("/live");

    // Norwich, which the Leeds fallback does not contain: the camera moved to the passenger.
    await waitFor(() => {
      const latest = requestedBoxes().at(-1)!;
      expect(latest.south).toBeLessThan(52.6277);
      expect(latest.north).toBeGreaterThan(52.6277);
      expect(latest.west).toBeLessThan(1.2985);
      expect(latest.east).toBeGreaterThan(1.2985);
    });
  });

  /*
   * An explicit intent wins, and it wins by never asking at all.
   *
   * That is what makes "a shared link must not briefly show the passenger's own street first" a
   * property of the code rather than a race it has to win: there is no fix to arrive late.
   */
  it("does not ask when the URL names a viewport", () => {
    const ask = installGeolocation((ok) =>
      ok({
        coords: { latitude: 52.6277, longitude: 1.2985, accuracy: 30 },
      } as globalThis.GeolocationPosition),
    );
    renderLive("/live?bbox=-1.12,53.94,-1.03,53.99");

    expect(ask).not.toHaveBeenCalled();
    expect(requestedBoxes().map(boxLabel)).toEqual([
      "-1.12,53.94,-1.03,53.99",
      "-1.12,53.94,-1.03,53.99",
    ]);
  });

  it("does not ask when the URL names a stop", () => {
    const ask = installGeolocation((ok) =>
      ok({
        coords: { latitude: 52.6277, longitude: 1.2985, accuracy: 30 },
      } as globalThis.GeolocationPosition),
    );
    vi.spyOn(apiClient, "stop").mockImplementation(
      () => new Promise(() => {}) as ReturnType<typeof apiClient.stop>,
    );
    renderLive("/live/stops/450012652", "/live/stops/:stopId");

    expect(ask).not.toHaveBeenCalled();
    // And it stays where the deep link put it rather than moving to the passenger.
    expect(requestedBoxes().every((box) => boxLabel(box) === FALLBACK)).toBe(true);
  });

  it("keeps the fallback camera and the search link when permission is refused", async () => {
    installGeolocation((_ok, fail) => fail({ code: 1, PERMISSION_DENIED: 1 }));
    renderLive("/live");

    await waitFor(() => {
      expect(screen.getByText(/location permission is not available/i)).toBeTruthy();
    });
    expect(requestedBoxes().map(boxLabel)).toEqual([FALLBACK, FALLBACK]);
    // The map and the way out of it both survive a refusal.
    expect(screen.getByRole("link", { name: /search instead/i })).toBeTruthy();
  });

  it("keeps the map usable when the device cannot say where it is", async () => {
    installGeolocation((_ok, fail) => fail({ code: 3, PERMISSION_DENIED: 1, TIMEOUT: 3 }));
    const { container } = renderLive("/live");

    await waitFor(() => {
      expect(screen.getByText(/could not work out where you are/i)).toBeTruthy();
    });
    expect(container.querySelector(".live-map__canvas")).not.toBeNull();
    expect(requestedBoxes().map(boxLabel)).toEqual([FALLBACK, FALLBACK]);
  });

  it("says so, without a broken map, when the browser has no geolocation at all", async () => {
    const { container } = renderLive("/live");

    await waitFor(() => {
      expect(screen.getByText(/cannot share your location/i)).toBeTruthy();
    });
    expect(container.querySelector(".live-map__canvas")).not.toBeNull();
    expect(requestedBoxes().map(boxLabel)).toEqual([FALLBACK, FALLBACK]);
  });

  /* Asking again after "no" is both rude and futile; browsers suppress the prompt anyway. */
  it("does not re-prompt somebody who has refused, however often they press", async () => {
    const ask = installGeolocation((_ok, fail) => fail({ code: 1, PERMISSION_DENIED: 1 }));
    renderLive("/live");

    await waitFor(() => {
      expect(screen.getByText(/location permission is not available/i)).toBeTruthy();
    });

    /*
     * Both of them: the sidebar control and the one over the canvas are the same action, and
     * neither may re-prompt. Pressing each twice is four presses against one browser call.
     */
    const buttons = screen.getAllByRole("button", { name: /use my location/i });
    expect(buttons.length).toBe(2);
    for (const button of buttons) {
      await userEvent.click(button);
      await userEvent.click(button);
    }

    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("offers a recentre over the map once it knows where you are", async () => {
    installGeolocation((ok) =>
      ok({
        coords: { latitude: 52.6277, longitude: 1.2985, accuracy: 30 },
      } as globalThis.GeolocationPosition),
    );
    renderLive("/live");

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /centre the map on your location/i })).toBeTruthy();
    });
  });

  /* The control over the canvas is a real button, so it is reachable by keyboard and by tap. */
  it("keeps the recentre reachable when location has not been granted", async () => {
    installGeolocation((_ok, fail) => fail({ code: 1, PERMISSION_DENIED: 1 }));
    renderLive("/live");

    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: /use my location/i }).length).toBeGreaterThan(0);
    });
  });
});

/*
 * The map survives the platform refusing it.
 *
 * `/v1/map` is the request error 1102 lands on, and because Cloudflare's error page carries no CORS
 * header a browser reports it as a bare `TypeError` rather than a status. The page used to render
 * the whole canvas behind `{response && ...}`, so one refusal left no basemap, no attribution, no
 * stops and nothing to click: the deployed sweep measured 0 bytes of rendered map and 0 stops drawn
 * at tablet width while the same endpoint answered fine at desktop width seconds earlier.
 */
describe("the live map when the platform refuses the data", () => {
  it("keeps a basemap on the screen and says what is missing", async () => {
    vi.spyOn(apiClient, "mapLayer").mockRejectedValue(new TypeError("Failed to fetch"));

    const { container } = renderAt("/live", "/live", <LiveMapPage />);

    await waitFor(() => {
      expect(screen.getByText(/could not load stops and buses/i)).toBeTruthy();
    });
    // The canvas is the point: it does not depend on our API, so it does not wait for it.
    expect(container.querySelector(".live-map__canvas")).not.toBeNull();
    expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();
  });

  /*
   * Three attempts, and the third asks for a quarter of the view. Deaths cluster on a warm isolate
   * and fall roughly every other request, so asking again is the cheapest fix there is; asking for
   * less is the fallback when asking again does not work.
   */
  it("requests just the visible layers, then narrows each failed request", async () => {
    const map = vi.spyOn(apiClient, "mapLayer").mockRejectedValue(new TypeError("Failed to fetch"));
    renderAt("/live?bbox=-1.12,53.94,-1.03,53.99", "/live", <LiveMapPage />);
    await waitFor(() => expect(map).toHaveBeenCalledTimes(4));
    for (const layer of ["stops", "vehicles"]) {
      const requests = map.mock.calls.filter((call) => call[2] === layer);
      const first = requests[0]![0];
      const retry = requests[1]![0];
      expect(retry.east - retry.west).toBeLessThan(first.east - first.west);
    }
  });

  it("stops asking when the Worker has given a considered answer", async () => {
    const map = vi
      .spyOn(apiClient, "mapLayer")
      .mockRejectedValue(new ApiError("Requested area is too large", 400, "bbox_too_large"));

    renderAt("/live", "/live", <LiveMapPage />);

    await waitFor(() => {
      expect(screen.getByText(/too large to load at once/i)).toBeTruthy();
    });
    expect(map).toHaveBeenCalledTimes(2);
  });
});

/*
 * Every result goes to the thing it is.
 *
 * Only a stop did. A route and an operator linked to `/search?q=<their own title>` — back to this
 * page, with the same query, for the same results. It looked like a broken link and was in fact a
 * link to where you already were.
 */
describe("search results go somewhere", () => {
  const results = [
    {
      kind: "stop" as const,
      id: "00000000-0000-5000-8000-0000000000c1",
      title: "Leeds City Bus Station",
      coordinate: { lat: 53.79, lon: -1.54 },
    },
    {
      kind: "route" as const,
      id: "00000000-0000-5000-8000-0000000000e1",
      title: "36",
      subtitle: "Transdev",
    },
    {
      kind: "operator" as const,
      id: "00000000-0000-5000-8000-0000000000a1",
      title: "First West Yorkshire",
    },
  ];

  it("sends a stop, a route and an operator to their own pages", async () => {
    vi.spyOn(apiClient, "search").mockResolvedValue({ meta, data: { results } });

    render(
      <MemoryRouter initialEntries={["/search?q=leeds"]}>
        <Routes>
          <Route path="/search" element={<SearchPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const stop = await screen.findByRole("link", { name: /Leeds City Bus Station/ });
    expect(stop).toHaveAttribute("href", "/stops/00000000-0000-5000-8000-0000000000c1");

    expect(screen.getByRole("link", { name: /36/ })).toHaveAttribute(
      "href",
      "/routes/00000000-0000-5000-8000-0000000000e1",
    );
    expect(screen.getByRole("link", { name: /First West Yorkshire/ })).toHaveAttribute(
      "href",
      "/operators/00000000-0000-5000-8000-0000000000a1",
    );

    // And none of them back to the page they are already on.
    for (const link of screen.getAllByRole("link")) {
      expect(link.getAttribute("href")).not.toMatch(/^\/search/);
    }
  });
});

it("keeps the selected live bus visible when its timetable lookup fails", async () => {
  vi.spyOn(apiClient, "vehicle").mockRejectedValue(
    new ApiError("Storage unavailable", 500, "internal"),
  );
  const map = vi.spyOn(apiClient, "mapLayer");
  render(
    <MemoryRouter
      initialEntries={[
        {
          pathname: "/vehicles/live-bus",
          search: "?bbox=-1.13,53.92,-1.08,53.96",
          state: {
            bus: {
              vehicleRef: "live-bus",
              coordinate: { lon: -1.11, lat: 53.94 },
              bearingDegrees: null,
              routePublicName: "14",
              routeId: null,
              routePatternId: null,
              destinationName: "Woodthorpe Shops",
              delaySeconds: null,
              freshnessSeconds: 22,
              motionState: "unknown",
            },
          },
        },
      ]}
    >
      <Routes>
        <Route path="/vehicles/:vehicleRef" element={<VehiclePage />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByRole("heading", { name: "Woodthorpe Shops" })).toBeTruthy();
  expect(
    await screen.findByText(/upcoming stops and arrival times are temporarily unavailable/i),
  ).toBeTruthy();
  expect(map).not.toHaveBeenCalled();
});
