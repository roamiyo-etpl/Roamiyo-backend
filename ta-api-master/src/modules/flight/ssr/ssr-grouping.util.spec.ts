import { chooseSegments, directionOfResultIndex, extractTboLegs, groupByFlight, SsrDirection } from './ssr-grouping.util';

/* Minimal TBO SSR `Response` builder: legs get seats + meals (WayType 1), journey gets baggage */
const item = (fn: string, o: string, d: string, wayType = 1, extra: any = {}) => ({
  AirlineCode: '6E',
  FlightNumber: fn,
  Origin: o,
  Destination: d,
  WayType: wayType,
  ...extra,
});
const seatGroup = (legs: [string, string, string][]) => ({
  SegmentSeat: legs.map(([fn, o, d]) => ({
    RowSeats: [{ Seats: [item(fn, o, d, 1, { SeatNo: '1A', RowNo: '1' })] }],
  })),
});
/* Same flattening as ssr.service.ts (only the fields grouping uses) */
const flat = (results: any[]) => ({
  baggage: results.flatMap((r) => (r.Baggage || []).flat().map((i: any) => ({ flightNumber: i.FlightNumber, origin: i.Origin, destination: i.Destination }))),
  meals: results.flatMap((r) => (r.MealDynamic || []).flat().map((i: any) => ({ flightNumber: i.FlightNumber, origin: i.Origin, destination: i.Destination }))),
  seats: results.flatMap((r) =>
    (r.SeatDynamic || []).flatMap((g: any) =>
      g.SegmentSeat.flatMap((s: any) => s.RowSeats.flatMap((row: any) => row.Seats.map((i: any) => ({ flightNumber: i.FlightNumber, origin: i.Origin, destination: i.Destination })))),
    ),
  ),
});
const run = (
  results: any[],
  requestSegments: any,
  directions?: (SsrDirection | undefined)[],
  failed: Set<SsrDirection> = new Set(),
) => {
  const legs = extractTboLegs(results, directions);
  const choice = chooseSegments(requestSegments, legs, failed);
  const f = flat(results);
  return { choice, grouped: groupByFlight(choice.segments, f.baggage, f.meals, f.seats, [], legs.journeyKeys) };
};

describe('ssr-grouping', () => {
  const direct = {
    Baggage: [[item('2455', 'BLR', 'DXN', 2)]],
    MealDynamic: [[item('2455', 'BLR', 'DXN', 2)]],
    SeatDynamic: [seatGroup([['2455', 'BLR', 'DXN']])],
  };
  const connecting = {
    Baggage: [[item('6353', 'BLR', 'DEL', 2), item('6353', 'BLR', 'DEL', 2)]],
    MealDynamic: [[item('6353', 'BLR', 'LKO'), item('6810', 'LKO', 'DEL')]],
    SeatDynamic: [seatGroup([['6353', 'BLR', 'LKO'], ['6810', 'LKO', 'DEL']])],
  };

  it('keeps request segments and output when they match TBO (old behaviour)', () => {
    const segs = { outbound: [{ flightNumber: '2455', origin: 'BLR', destination: 'DXN' }], inbound: [] };
    const { choice, grouped } = run([direct], segs);
    expect(choice.source).toBe('client');
    expect(choice.segments).toEqual(segs);
    expect(grouped.outbound).toHaveLength(1);
    expect(grouped.outbound[0]).toMatchObject({ flightNumber: '2455', origin: 'BLR', destination: 'DXN' });
    expect(grouped.outbound[0].baggage).toHaveLength(1);
    expect(grouped.outbound[0].seats).toHaveLength(1);
    expect(grouped.inbound).toEqual([]);
  });

  it('uses TBO legs when request segments are stale (other flight, wrong direction)', () => {
    const stale = { outbound: [], inbound: [{ flightNumber: '871', origin: 'DEL', destination: 'BLR' }] };
    const { choice, grouped } = run([connecting], stale);
    expect(choice.source).toBe('tbo');
    expect(choice.mismatched).toEqual(stale.inbound);
    expect(grouped.inbound).toEqual([]);
    expect(grouped.outbound.map((f) => `${f.flightNumber} ${f.origin}-${f.destination}`)).toEqual(['6353 BLR-LKO', '6810 LKO-DEL']);
  });

  it('shows whole-journey baggage of a connecting flight on its first leg', () => {
    const correct = {
      outbound: [
        { flightNumber: '6353', origin: 'BLR', destination: 'LKO' },
        { flightNumber: '6810', origin: 'LKO', destination: 'DEL' },
      ],
      inbound: [],
    };
    const { choice, grouped } = run([connecting], correct);
    expect(choice.source).toBe('client');
    expect(grouped.outbound[0].baggage).toHaveLength(2);
    expect(grouped.outbound[1].baggage).toHaveLength(0);
    expect(grouped.outbound[0].meals).toHaveLength(1);
    expect(grouped.outbound[1].meals).toHaveLength(1);
  });

  it('keeps a request that sends the whole journey as one segment, as before', () => {
    const journey = { outbound: [{ flightNumber: '6353', origin: 'BLR', destination: 'DEL' }], inbound: [] };
    const { choice, grouped } = run([connecting], journey);
    expect(choice.source).toBe('client');
    expect(grouped.outbound).toHaveLength(1);
    expect(grouped.outbound[0].baggage).toHaveLength(2);
  });

  it('domestic round trip: 1st response outbound, 2nd inbound', () => {
    const back = {
      Baggage: [[item('2456', 'DXN', 'BLR', 2)]],
      SeatDynamic: [seatGroup([['2456', 'DXN', 'BLR']])],
    };
    const { choice, grouped } = run([direct, back], undefined);
    expect(choice.source).toBe('tbo');
    expect(grouped.outbound.map((f) => f.flightNumber)).toEqual(['2455']);
    expect(grouped.inbound.map((f) => f.flightNumber)).toEqual(['2456']);
    expect(grouped.inbound[0].baggage).toHaveLength(1);
  });

  it('international round trip (one response): outer array index gives direction', () => {
    const intl = {
      Baggage: [[item('1', 'BLR', 'DXB', 2)], [item('2', 'DXB', 'BLR', 2)]],
      SeatDynamic: [seatGroup([['1', 'BLR', 'DXB']]), seatGroup([['2', 'DXB', 'BLR']])],
    };
    const { grouped } = run([intl], { outbound: [], inbound: [{ flightNumber: '9', origin: 'X', destination: 'Y' }] });
    expect(grouped.outbound.map((f) => f.flightNumber)).toEqual(['1']);
    expect(grouped.inbound.map((f) => f.flightNumber)).toEqual(['2']);
  });

  it('falls back to request segments when TBO returned nothing usable', () => {
    const segs = { outbound: [{ flightNumber: '1', origin: 'A', destination: 'B' }], inbound: [] };
    const { choice, grouped } = run([{}], segs);
    expect(choice.source).toBe('client');
    expect(grouped.outbound[0]).toMatchObject({ flightNumber: '1', baggage: [], meals: [], seats: [], specialServices: [] });
  });

  describe('domestic round trip with one failed leg', () => {
    const back = {
      Baggage: [[item('2456', 'DXN', 'BLR', 2)]],
      SeatDynamic: [seatGroup([['2456', 'DXN', 'BLR']])],
    };
    const outSeg = { flightNumber: '2455', origin: 'BLR', destination: 'DXN' };
    const backSeg = { flightNumber: '2456', origin: 'DXN', destination: 'BLR' };

    it('return failed: outbound still comes back, no inbound group data', () => {
      const { choice, grouped } = run([direct], { outbound: [outSeg], inbound: [] }, ['outbound'], new Set(['inbound']));
      expect(choice.source).toBe('client');
      expect(grouped.outbound[0].baggage).toHaveLength(1);
      expect(grouped.inbound).toEqual([]);
    });

    it('return failed but request sent it: return flight shown with empty lists', () => {
      const { choice, grouped } = run([direct], { outbound: [outSeg], inbound: [backSeg] }, ['outbound'], new Set(['inbound']));
      expect(choice.source).toBe('client');
      expect(grouped.inbound).toEqual([{ ...backSeg, baggage: [], meals: [], seats: [], specialServices: [] }]);
    });

    it('outbound failed: the only response is still treated as inbound', () => {
      const { grouped } = run([back], { outbound: [outSeg], inbound: [backSeg] }, ['inbound'], new Set(['outbound']));
      expect(grouped.outbound).toEqual([{ ...outSeg, baggage: [], meals: [], seats: [], specialServices: [] }]);
      expect(grouped.inbound[0].baggage).toHaveLength(1);
    });

    it('both succeeded, request left inbound empty: inbound filled from TBO', () => {
      const { choice, grouped } = run([direct, back], { outbound: [outSeg], inbound: [] }, ['outbound', 'inbound']);
      expect(choice.source).toBe('client');
      expect(choice.filledDirections).toEqual(['inbound']);
      expect(grouped.inbound.map((f) => f.flightNumber)).toEqual(['2456']);
      expect(grouped.inbound[0].seats).toHaveLength(1);
    });

    it('complete request: nothing filled, same as before', () => {
      const segs = { outbound: [outSeg], inbound: [backSeg] };
      const { choice } = run([direct, back], segs, ['outbound', 'inbound']);
      expect(choice.filledDirections).toEqual([]);
      expect(choice.segments).toEqual(segs);
    });
  });

  it('one-way flight sent under inbound is not duplicated into outbound', () => {
    const segs = { outbound: [], inbound: [{ flightNumber: '2455', origin: 'BLR', destination: 'DXN' }] };
    const { choice, grouped } = run([direct], segs);
    expect(choice.source).toBe('client');
    expect(grouped.outbound).toEqual([]);
    expect(grouped.inbound).toHaveLength(1);
  });

  it('directionOfResultIndex: only fixed when there are several ResultIndexes', () => {
    expect(directionOfResultIndex(0, 1)).toBeUndefined();
    expect(directionOfResultIndex(0, 2)).toBe('outbound');
    expect(directionOfResultIndex(1, 2)).toBe('inbound');
  });
});
