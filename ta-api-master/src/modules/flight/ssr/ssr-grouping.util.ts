/**
 * Grouping of TBO SSR items (baggage, meals, seats, special services) by flight,
 * for grouped-seat-map. The response shape is the same as before; only the choice
 * of segments and the placement of journey-level items are handled here.
 */

export type SsrSegment = {
  flightNumber: string;
  origin: string;
  destination: string;
};

export type SsrSegments = {
  outbound: SsrSegment[];
  inbound: SsrSegment[];
};

export type SsrDirection = 'outbound' | 'inbound';

/** Legs TBO returned, per direction, and the keys of its whole-journey items */
export type TboSsrLegs = SsrSegments & {
  /** flightNumber|origin|destination of items that span several legs (e.g. BLR-DEL over LKO) */
  journeyKeys: Set<string>;
};

export type SegmentChoice = {
  segments: SsrSegments;
  /** client: request segments used as before; tbo: built from the TBO response */
  source: 'client' | 'tbo';
  /** Request segments not found in the TBO response */
  mismatched: SsrSegment[];
  /** Directions the request left empty and that were filled from TBO's legs */
  filledDirections: SsrDirection[];
};

const norm = (v: unknown) => String(v ?? '').trim().toUpperCase();

export const segmentKey = (s: { flightNumber?: unknown; origin?: unknown; destination?: unknown }) =>
  `${norm(s.flightNumber)}|${norm(s.origin)}|${norm(s.destination)}`;

const flightOriginKey = (s: { flightNumber?: unknown; origin?: unknown }) =>
  `${norm(s.flightNumber)}|${norm(s.origin)}`;

/**
 * Direction of the TBO call at ResultIndex position `index`: with several ResultIndexes
 * (domestic round trip) the 1st is outbound and the others inbound; with one ResultIndex
 * there is no fixed direction (undefined) and each array's outer index decides it.
 */
export function directionOfResultIndex(index: number, resultIndexCount: number): SsrDirection | undefined {
  if (resultIndexCount <= 1) return undefined;
  return index === 0 ? 'outbound' : 'inbound';
}

/**
 * Direction of one TBO array: the call's fixed direction when it has one (domestic round
 * trip), else the outer array index (Baggage[0] onward journey, Baggage[1] return journey).
 */
function directionOf(fixed: SsrDirection | undefined, outerIdx: number): SsrDirection {
  if (fixed) return fixed;
  return outerIdx === 0 ? 'outbound' : 'inbound';
}

/**
 * Reads every leg TBO returned, in TBO's order, from the raw SSR responses (`Response` objects).
 * Seats are always per leg, so they give the legs first; then meals, baggage and special
 * services, per-leg WayTypes (1) before others. An item with the flight number and origin
 * of a known leg but another destination spans several legs (TBO prices baggage of
 * BLR-LKO-DEL as 6353 BLR-DEL) and becomes a journey key instead of a leg.
 */
export function extractTboLegs(
  results: any[],
  /** Fixed direction per result (same order); default: by position when there are several */
  directions: (SsrDirection | undefined)[] = results.map((_, i) => directionOfResultIndex(i, results.length)),
): TboSsrLegs {
  const legs: SsrSegments = { outbound: [], inbound: [] };
  const legKeys = { outbound: new Set<string>(), inbound: new Set<string>() };
  const journeyKeys = new Set<string>();
  const seatItems: { dir: 'outbound' | 'inbound'; item: any }[] = [];
  const legItems: { dir: 'outbound' | 'inbound'; item: any }[] = [];
  const otherItems: { dir: 'outbound' | 'inbound'; item: any }[] = [];

  const collect = (dir: 'outbound' | 'inbound', item: any) => {
    if (!item?.FlightNumber || !item?.Origin || !item?.Destination) return;
    (Number(item.WayType) === 1 ? legItems : otherItems).push({ dir, item });
  };
  const listOf = (v: any) => (Array.isArray(v) ? v : [v]);

  results.forEach((result: any, r: number) => {
    (result?.SeatDynamic || []).forEach((group: any, o: number) => {
      (group?.SegmentSeat || []).forEach((segSeat: any) => {
        const seat = (segSeat?.RowSeats || [])
          .flatMap((row: any) => row?.Seats || [])
          .find((s: any) => s?.FlightNumber && s?.Origin && s?.Destination);
        if (seat) seatItems.push({ dir: directionOf(directions[r], o), item: seat });
      });
    });
    (result?.MealDynamic || []).forEach((list: any, o: number) =>
      listOf(list).forEach((item: any) => collect(directionOf(directions[r], o), item)),
    );
    (result?.Baggage || []).forEach((list: any, o: number) =>
      listOf(list).forEach((item: any) => collect(directionOf(directions[r], o), item)),
    );
    (result?.SpecialServices || []).forEach((group: any, o: number) =>
      (group?.SegmentSpecialService || []).forEach((seg: any) =>
        (seg?.SSRService || []).forEach((item: any) => collect(directionOf(directions[r], o), item)),
      ),
    );
  });

  const place = ({ dir, item }: { dir: 'outbound' | 'inbound'; item: any }) => {
    const seg = {
      flightNumber: String(item.FlightNumber).trim(),
      origin: String(item.Origin).trim(),
      destination: String(item.Destination).trim(),
    };
    const key = segmentKey(seg);
    if (legKeys[dir].has(key) || journeyKeys.has(key)) return;
    if (legs[dir].some((l) => flightOriginKey(l) === flightOriginKey(seg))) {
      journeyKeys.add(key);
      return;
    }
    legKeys[dir].add(key);
    legs[dir].push(seg);
  };

  seatItems.forEach(place);
  legItems.forEach(place);
  otherItems.forEach(place);

  return { ...legs, journeyKeys };
}

/**
 * Request segments are used as before when every one of them is in the TBO response;
 * when one is not (stale segments of another flight), the legs TBO returned are used.
 * A direction the request left empty but TBO returned legs for is filled from TBO.
 * Request segments of a direction whose TBO call failed are kept as they are (shown with
 * empty lists) and are not checked, since TBO returned nothing to check them against.
 */
export function chooseSegments(
  clientSegments: any,
  tboLegs: TboSsrLegs,
  failedDirections: Set<SsrDirection> = new Set(),
): SegmentChoice {
  const client: SsrSegments = {
    outbound: Array.isArray(clientSegments?.outbound) ? clientSegments.outbound : [],
    inbound: Array.isArray(clientSegments?.inbound) ? clientSegments.inbound : [],
  };
  const tboHasLegs = tboLegs.outbound.length + tboLegs.inbound.length > 0;

  /* Nothing usable from TBO: same behaviour as before */
  if (!tboHasLegs) return { segments: client, source: 'client', mismatched: [], filledDirections: [] };

  const known = new Set<string>([
    ...tboLegs.outbound.map(segmentKey),
    ...tboLegs.inbound.map(segmentKey),
    ...tboLegs.journeyKeys,
  ]);
  const checked = (['outbound', 'inbound'] as const)
    .filter((dir) => !failedDirections.has(dir))
    .flatMap((dir) => client[dir]);
  const mismatched = checked.filter((s) => !known.has(segmentKey(s)));

  if (checked.length > 0 && mismatched.length === 0) {
    /* Fill a direction the request left empty with TBO's legs not already sent */
    const sent = new Set([...client.outbound, ...client.inbound].map(segmentKey));
    const fill = (dir: SsrDirection) =>
      client[dir].length > 0 ? client[dir] : tboLegs[dir].filter((l) => !sent.has(segmentKey(l)));
    const segments = { outbound: fill('outbound'), inbound: fill('inbound') };
    const filledDirections = (['outbound', 'inbound'] as const).filter(
      (dir) => segments[dir].length > client[dir].length,
    );
    return { segments, source: 'client', mismatched: [], filledDirections };
  }
  return {
    segments: {
      outbound: failedDirections.has('outbound') ? client.outbound : tboLegs.outbound,
      inbound: failedDirections.has('inbound') ? client.inbound : tboLegs.inbound,
    },
    source: 'tbo',
    mismatched,
    filledDirections: [],
  };
}

/**
 * Same output as the old groupByFlight. An item goes to the segment it matches exactly;
 * a whole-journey item no segment matches (e.g. baggage BLR-DEL of BLR-LKO-DEL) goes to
 * the first segment with its flight number and origin.
 */
export function groupByFlight(
  segments: SsrSegments,
  baggage: any[],
  meals: any[],
  seats: any[],
  specialServices: any[] = [],
  journeyKeys: Set<string> = new Set(),
) {
  const ordered = [
    ...(segments.outbound || []).map((seg) => ({ dir: 'outbound' as const, seg })),
    ...(segments.inbound || []).map((seg) => ({ dir: 'inbound' as const, seg })),
  ];
  const exactKeys = new Set(ordered.map(({ seg }) => segmentKey(seg)));

  /* journey key -> index (in ordered) of the segment that shows it */
  const journeyTarget = new Map<string, number>();
  journeyKeys.forEach((key) => {
    if (exactKeys.has(key)) return;
    const [fn, origin] = key.split('|');
    const idx = ordered.findIndex(({ seg }) => flightOriginKey(seg) === `${fn}|${origin}`);
    if (idx >= 0) journeyTarget.set(key, idx);
  });

  const belongs = (item: any, segIdx: number) => {
    const key = segmentKey(item);
    if (key === segmentKey(ordered[segIdx].seg)) return true;
    return journeyTarget.get(key) === segIdx;
  };

  const built = ordered.map(({ dir, seg }, i) => ({
    dir,
    flight: {
      flightNumber: seg.flightNumber,
      origin: seg.origin,
      destination: seg.destination,
      baggage: baggage.filter((b) => belongs(b, i)),
      meals: meals.filter((m) => belongs(m, i)),
      seats: seats.filter((s) => belongs(s, i)),
      specialServices: specialServices.filter((sp) => belongs(sp, i)),
    },
  }));

  return {
    outbound: built.filter((b) => b.dir === 'outbound').map((b) => b.flight),
    inbound: built.filter((b) => b.dir === 'inbound').map((b) => b.flight),
  };
}
