import { Injectable, InternalServerErrorException } from "@nestjs/common";
import { BookResponse, Order } from "../../book/interfaces/book.interface";
import { BookDto } from "../../book/dtos/book.dto";
import { TboAuthTokenService } from "./tbo-auth-token.service";
import {
  AirlineCategory,
  Currencies,
  TripType,
} from "src/shared/enums/flight/flight.enum";
import { BookingStatus } from "src/shared/enums/flight/booking.enum";
import { s3BucketService } from "src/shared/utilities/flight/s3bucket.utility";
import { GenericRepo } from "src/shared/utilities/flight/generic-repo.utility";
import { Http } from "src/shared/utilities/flight/http.utility";
import { Generic } from "src/shared/utilities/flight/generic.utility";
import moment from "moment";
import { RevalidateResponseEntity } from "src/shared/entities/revalidate-response.entity";
import { Repository } from "typeorm";
import { InjectRepository } from "@nestjs/typeorm";
import { OrderDetailResponse } from "../../order-details/interfaces/order-detail.interface";
import { SupplierLogUtility } from "src/shared/utilities/flight/supplier-log.utility";
import { normalizeBundledSsrPerPassengers } from "src/shared/utilities/flight/ssr-passenger-normalize.utility";
import { resolveTboEndUserIp } from "src/shared/utilities/flight/tbo-request-context.utility";
import {
  getFareQuoteIsBookableIfSeatNotAvailable,
  isIndigoFareQuote,
  resolveIsAllowBookingWithoutSeat,
} from "src/shared/utilities/flight/tbo-indigo-seat.utility";
import { hasAnySsrSelection } from "src/shared/utilities/flight/ssr-selection.utility";
import { SsrCacheService } from "../../ssr/ssr-cache.service";
import { flightBookingDebug } from "src/shared/utilities/flight/flight-booking-logger.utility";
import {
  getTboCallSummary,
  logTboApiCallSkipped,
  runWithTboInstrumentationAsync,
} from "src/shared/utilities/flight/tbo-api-instrumentation.utility";
import { Logger } from "@nestjs/common";

interface SupplierLogEntry {
  index: number;
  title: string;
  fileSuffix: string;
  supplierRequest: any;
  supplierResponse: any;
  apiRequest?: any;
}

type SupplierLogCollector = (entry: SupplierLogEntry) => void;

/** Per-passenger SSR selections merged with TBO SSR response (Tek Travels Universal Air API). */
type SsrPassengerSelections = {
  Baggage?: any[];
  MealDynamic?: any[];
  SeatDynamic?: any[];
};

@Injectable()
export class TboBookService {
  logDate = Date.now();
  private readonly logger = new Logger(TboBookService.name);
  private static readonly TICKETING_MAX_RETRIES = 2;

  constructor(
    private readonly tboAuthTokenService: TboAuthTokenService,
    private genericRepo: GenericRepo,
    @InjectRepository(RevalidateResponseEntity)
    private revalidateRepo: Repository<RevalidateResponseEntity>,
    private readonly supplierLogUtility: SupplierLogUtility,
    private readonly ssrCacheService: SsrCacheService,
  ) { }

  private resolveEndUserIp(bookRequest: any): string {
    return resolveTboEndUserIp(bookRequest?.headers);
  }

  /** TBO Book/Ticket expects passport dates as `YYYY-MM-DDTHH:mm:ss` (same as DateOfBirth). */
  /** Frequent flyer for the leg being booked:
   * 1. frequentFlyers[] entry whose airline matches this leg's airline
   * 2. else flat frequentFlyerNumber (airline = frequentFlyerAirlineCode or this leg's airline)
   * 3. else null */
  private resolveFrequentFlyer(
    passenger: any,
    legAirlineCode: string | null,
  ): { airlineCode: string | null; number: string } | null {
    const clean = (value: unknown) => String(value ?? "").trim();
    const legAirline = clean(legAirlineCode).toUpperCase();

    /* No FF for Air India Express (IX) until TBO confirms the right code: with FFAirlineCode "IX"
       the airline returns nsk-server:InvalidCustomerProgramCode, with "AI" TBO returns
       "Please enter valid airline code", and the booking fails. Other airlines unchanged */
    const FF_UNSUPPORTED_AIRLINES = ["IX"];
    if (FF_UNSUPPORTED_AIRLINES.includes(legAirline)) {
      return null;
    }

    if (Array.isArray(passenger?.frequentFlyers) && legAirline) {
      const match = passenger.frequentFlyers.find(
        (ff) =>
          clean(ff?.frequentFlyerAirlineCode).toUpperCase() === legAirline &&
          clean(ff?.frequentFlyerNumber),
      );
      if (match) {
        return { airlineCode: legAirline, number: clean(match.frequentFlyerNumber) };
      }
    }

    const flatNumber = clean(passenger?.frequentFlyerNumber);
    if (flatNumber) {
      const flatAirline = clean(passenger?.frequentFlyerAirlineCode) || legAirlineCode || null;
      if (FF_UNSUPPORTED_AIRLINES.includes(clean(flatAirline).toUpperCase())) {
        return null;
      }
      return {
        airlineCode: flatAirline,
        number: flatNumber,
      };
    }
    return null;
  }

  private formatTboDateField(value: string | undefined): string | undefined {
    if (value == null || String(value).trim() === "") return undefined;
    const m = moment(String(value).trim(), [
      "YYYY-MM-DD",
      "YYYY-MM-DDTHH:mm:ss",
      moment.ISO_8601,
    ]);
    if (!m.isValid()) return undefined;
    return m.format("YYYY-MM-DDTHH:mm:ss");
  }

  private resolvePassportIssueDate(passenger: any): string | undefined {
    const fromDoc = passenger?.document?.issueDate;
    if (fromDoc != null && String(fromDoc).trim() !== "") return String(fromDoc).trim();
    const topLevel = passenger?.issueDate;
    if (topLevel != null && String(topLevel).trim() !== "") return String(topLevel).trim();
    return undefined;
  }

  /**
   * Tek / TBO: LCC expects SSR lists as JSON arrays `[{...}]`; Non-LCC expects a JSON object
   * with numeric string keys (not a top-level array), e.g. `{ "0": {...}, "1": {...} }`.
   * Internal code still uses arrays; we convert only when building the Book/Ticket payload.
   */
  private toNonLccSsrObject(items: any[]): Record<string, any> {
    const out: Record<string, any> = {};
    items.forEach((item, i) => {
      out[String(i)] = item;
    });
    return out;
  }

  /** TBO `WS_Meal_dynamic` requires `Description` (same enum as seat/baggage when omitted by frontend). */
  private static readonly TBO_MEAL_DESCRIPTION_DEFAULT = 2;

  private ensureMealDescription(meal: any): any {
    if (!meal || typeof meal !== "object") return meal;
    if (
      meal.Description !== undefined &&
      meal.Description !== null &&
      meal.Description !== ""
    ) {
      return meal;
    }
    return { ...meal, Description: TboBookService.TBO_MEAL_DESCRIPTION_DEFAULT };
  }

  private ensureMealDynamicDescriptions(
    meals: any[] | undefined | null,
  ): any[] {
    if (!Array.isArray(meals)) return [];
    return meals.map((m) => this.ensureMealDescription(m));
  }

  private normalizeSsrMealDescriptions(
    ssr: Record<string, any> | undefined,
  ): Record<string, any> {
    if (!ssr || typeof ssr !== "object") return {};
    const out: Record<string, any> = {};
    for (const [key, pax] of Object.entries(ssr)) {
      if (!pax || typeof pax !== "object") {
        out[key] = pax;
        continue;
      }
      const next = { ...pax };
      if (Array.isArray(next.MealDynamic) && next.MealDynamic.length > 0) {
        next.MealDynamic = this.ensureMealDynamicDescriptions(next.MealDynamic);
      }
      out[key] = next;
    }
    return out;
  }

  /**
   * TBO returns Baggage / MealDynamic as either `options[]` or `options[][]` (per passenger / leg).
   */
  private getSsrCatalogArray(catalogRoot: any, paxIndex: number): any[] {
    if (catalogRoot == null) return [];
    if (!Array.isArray(catalogRoot)) return [];
    const slot = catalogRoot[paxIndex] ?? catalogRoot[0];
    if (!Array.isArray(slot)) return [];
    if (slot.length > 0 && Array.isArray(slot[0])) {
      return (slot as any[][]).flat();
    }
    return slot;
  }

  /** SSR SeatDynamic → SegmentSeat → RowSeats → Seats (TBO structure). */
  private flattenTboSeatInventory(seatDynamic: any): any[] {
    if (!Array.isArray(seatDynamic)) return [];
    const out: any[] = [];
    for (const segmentWrap of seatDynamic) {
      const segmentSeats = segmentWrap?.SegmentSeat;
      if (!Array.isArray(segmentSeats)) continue;
      for (const seg of segmentSeats) {
        const rowSeats = seg?.RowSeats;
        if (!Array.isArray(rowSeats)) continue;
        for (const row of rowSeats) {
          const seats = row?.Seats;
          if (!Array.isArray(seats)) continue;
          for (const s of seats) {
            if (s && typeof s === "object") out.push(s);
          }
        }
      }
    }
    return out;
  }

  /**
   * Client may send `Passengers` (SSR shape) or only `passengers` + `ssr` from DB (numeric keys).
   */
  private buildUserSsrPassengersList(bookReq: any): SsrPassengerSelections[] {
    const withCaps = bookReq?.Passengers;

    // CASE 1:
    // Client directly sends Passengers SSR array
    if (Array.isArray(withCaps) && withCaps.length > 0) {

      const totalPassengers = Array.isArray(bookReq?.passengers)
        ? bookReq.passengers.length
        : 0;

      // =========================================
      // CASE:
      // 1 SSR object but multiple actual passengers
      // =========================================
      if (withCaps.length === 1 && totalPassengers > 1) {

        const firstPax = withCaps[0];

        return Array.from(
          { length: totalPassengers },
          (_, index) => {

            const seat =
              firstPax?.SeatDynamic?.[index];

            const meal =
              firstPax?.MealDynamic?.[index];

            const baggage =
              firstPax?.Baggage?.[index];

            return {

              ...(seat && {
                SeatDynamic: [{ ...seat }],
              }),

              ...(meal && {
                MealDynamic: [this.ensureMealDescription({ ...meal })],
              }),

              ...(baggage && {
                Baggage: [{ ...baggage }],
              }),

            };
          },
        );
      }

      return withCaps;
    }

    // =========================================
    // CASE 2:
    // SSR already stored in bookReq.ssr
    // =========================================

    const riders = bookReq?.passengers;
    const n = Array.isArray(riders) ? riders.length : 0;
    const ssrMap = bookReq?.ssr;
    if (n > 0 && ssrMap && typeof ssrMap === "object") {
      return Array.from({ length: n }, (_, i) => ({
        ...(ssrMap[i] ?? ssrMap[String(i)] ?? {}),
      }));
    }

    // =========================================
    // CASE 3:
    // fallback
    // =========================================
    if (ssrMap && typeof ssrMap === "object" && Object.keys(ssrMap).length > 0) {
      return Object.keys(ssrMap)
        .sort((a, b) => Number(a) - Number(b))
        .map((k) => ({ ...(ssrMap[k] || {}) }));
    }
    return [];
  }

  private mergeSsrByPassengerIndex(
    prior: Record<string, any> | undefined,
    mapped: Record<number, any>,
  ): Record<string, any> {
    const out: Record<string, any> = { ...(prior || {}) };
    for (const [k, v] of Object.entries(mapped)) {
      const prev = out[k] && typeof out[k] === "object" ? out[k] : {};
      out[k] = { ...prev, ...(v && typeof v === "object" ? v : {}) };
    }
    return out;
  }

  private pickBaggageFromCatalog(
    selected: any,
    catalog: any[],
  ): any | undefined {
    if (!selected || !Array.isArray(catalog) || catalog.length === 0)
      return undefined;

    const matchFlightOd = (item: any) =>
      this.ssrMatchesFlightAndOd(item, selected);

    if (selected.Code) {
      const byCode = catalog.filter((b) => b.Code === selected.Code);
      if (byCode.length === 1) return byCode[0];
      if (byCode.length > 1) {
        const od = byCode.find(matchFlightOd);
        if (od) return od;
      }
    }

    if (selected.Weight != null) {
      const w = Number(selected.Weight);
      const byWeight = catalog.filter(
        (b) =>
          b.Weight === selected.Weight ||
          Number(b.Weight) === w ||
          String(b.Weight) === String(selected.Weight),
      );
      if (byWeight.length === 1) return byWeight[0];
      if (byWeight.length > 1) {
        const od = byWeight.find(matchFlightOd);
        if (od) return od;
      }
    }

    if (
      selected?.FlightNumber != null ||
      selected?.Origin ||
      selected?.Destination
    ) {
      return catalog.find(matchFlightOd);
    }

    return undefined;
  }

  private pickMealFromCatalog(
    selected: any,
    catalog: any[],
  ): any | undefined {
    if (!selected || !Array.isArray(catalog) || catalog.length === 0)
      return undefined;

    if (selected.Code) {
      const byCode = catalog.filter((m) => m.Code === selected.Code);
      if (byCode.length === 1) return byCode[0];
      if (byCode.length > 1) {
        const od = byCode.find((m) => this.ssrMatchesFlightAndOd(m, selected));
        if (od) return od;
      }
    }

    if (
      selected?.FlightNumber != null ||
      selected?.Origin ||
      selected?.Destination
    ) {
      return catalog.find((m) => this.ssrMatchesFlightAndOd(m, selected));
    }

    return undefined;
  }

  private ssrSegmentKey(item: any): string {
    return `${String(item?.FlightNumber ?? "").trim()}|${item?.Origin ?? ""}|${item?.Destination ?? ""}`;
  }

  /** TBO allows at most one baggage/meal per segment; drop duplicates after mapping. */
  private dedupeSsrItemsBySegment(items: any[] | undefined): any[] {
    if (!Array.isArray(items) || items.length === 0) return [];
    const seen = new Set<string>();
    const out: any[] = [];
    for (const item of items) {
      const key = this.ssrSegmentKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
    return out;
  }

  private dedupeSsrNumericRecord(
    ssr: Record<string, any> | undefined,
  ): Record<string, any> {
    if (!ssr || typeof ssr !== "object") return {};
    const out: Record<string, any> = {};
    for (const [key, raw] of Object.entries(ssr)) {
      if (!raw || typeof raw !== "object") continue;
      const pax = { ...raw };
      if (Array.isArray(pax.Baggage)) {
        pax.Baggage = this.dedupeSsrItemsBySegment(pax.Baggage);
        if (!pax.Baggage.length) delete pax.Baggage;
      }
      if (Array.isArray(pax.MealDynamic)) {
        pax.MealDynamic = this.dedupeSsrItemsBySegment(pax.MealDynamic);
        if (!pax.MealDynamic.length) delete pax.MealDynamic;
      }
      if (Object.keys(pax).length > 0) out[key] = pax;
    }
    return out;
  }

  private seatFlightOdKey(s: any): string {
    return `${s?.Code ?? ""}|${String(s?.FlightNumber ?? "").trim()}|${s?.Origin ?? ""}|${s?.Destination ?? ""}`;
  }

  private ssrMatchesFlightAndOd(catalogItem: any, selected: any): boolean {
    if (selected?.FlightNumber != null && String(selected.FlightNumber).trim() !== "") {
      if (
        String(catalogItem?.FlightNumber ?? "").trim() !==
        String(selected.FlightNumber).trim()
      ) {
        return false;
      }
    }
    if (selected?.Origin && catalogItem?.Origin !== selected.Origin) return false;
    if (selected?.Destination && catalogItem?.Destination !== selected.Destination)
      return false;
    return true;
  }

  private pickSeatFromCatalog(
    selected: any,
    catalog: any[],
  ): any | undefined {
    if (!Array.isArray(catalog) || catalog.length === 0) return undefined;
    if (selected?.Code) {
      const byCode = catalog.filter((s) => s.Code === selected.Code);
      if (byCode.length === 1) return byCode[0];
      if (byCode.length > 1) {
        const od = byCode.find((s) => this.ssrMatchesFlightAndOd(s, selected));
        if (od) return od;
        return byCode[0];
      }
    }
    if (selected.SeatNo != null) {
      const rowMatch = (s: any) => {
        if (String(s.SeatNo) !== String(selected.SeatNo)) return false;
        if (selected.RowNo == null || selected.RowNo === "") return true;
        return String(s.RowNo) === String(selected.RowNo);
      };
      const rowCandidates = catalog.filter(
        (s) => rowMatch(s) && this.ssrMatchesFlightAndOd(s, selected),
      );
      if (rowCandidates.length === 1) return rowCandidates[0];
      if (rowCandidates.length > 1 && selected.Code) {
        const byCode = rowCandidates.find((s) => s.Code === selected.Code);
        if (byCode) return byCode;
        return rowCandidates[0];
      }
      if (rowCandidates.length > 0) return rowCandidates[0];
      return catalog.find(rowMatch);
    }
    return undefined;
  }

  /**
   * When SSR catalog mapping drops seats (SSR failure, shape mismatch, or strict
   * catalog diff), still attach client `SeatDynamic` so LCC Ticket satisfies
   * carriers like 6E that require seat data on the request.
   */
  private mergeUserSeatPassthrough(
    userSSR: SsrPassengerSelections[],
    mapped: Record<number, any>,
  ): Record<number, any> {
    const out: Record<number, any> = { ...mapped };
    userSSR.forEach((pax, index) => {
      if (!pax?.SeatDynamic?.length) return;
      const cur =
        out[index] && typeof out[index] === "object" ? { ...out[index] } : {};
      const mappedSeats = Array.isArray(cur.SeatDynamic) ? cur.SeatDynamic : [];
      if (mappedSeats.length >= pax.SeatDynamic.length) return;

      if (mappedSeats.length === 0) {
        cur.SeatDynamic = pax.SeatDynamic.map((s) => ({ ...s }));
      } else {
        const keys = new Set(mappedSeats.map((s) => this.seatFlightOdKey(s)));
        const extras = pax.SeatDynamic.filter(
          (s) => !keys.has(this.seatFlightOdKey(s)),
        );
        if (extras.length) {
          cur.SeatDynamic = [
            ...mappedSeats,
            ...extras.map((s) => ({ ...s })),
          ];
        }
      }
      out[index] = cur;
    });
    return out;
  }

  private canonicalAirlineFlightKey(airline: any, flightNum: any): string | null {
    const ac = String(airline ?? "").trim().toUpperCase();
    let fn = String(flightNum ?? "").trim().toUpperCase();
    if (!ac || !fn) return null;
    fn = fn.replace(/^[A-Z0-9]{2,3}\s*-\s*/i, "").replace(/\s+/g, "");
    const digits = fn.replace(/\D/g, "");
    if (digits.length >= 2) return `${ac}|${digits}`;
    return `${ac}|${fn}`;
  }

  private extractAllowedFlightKeysFromFareQuote(fareQuoteParsed: any): Set<string> {
    const keys = new Set<string>();
    const addSeg = (seg: any) => {
      const k = this.canonicalAirlineFlightKey(
        seg?.Airline?.AirlineCode,
        seg?.Airline?.FlightNumber,
      );
      if (k) keys.add(k);
    };
    const results = fareQuoteParsed?.Response?.Results;
    if (!results) return keys;
    const journeys = Array.isArray(results) ? results : [results];
    for (const journey of journeys) {
      const segs = journey?.Segments;
      if (!Array.isArray(segs)) continue;
      for (const segmentArray of segs) {
        if (
          segmentArray &&
          typeof segmentArray === "object" &&
          segmentArray.Airline
        ) {
          addSeg(segmentArray);
          continue;
        }
        if (!Array.isArray(segmentArray)) continue;
        for (const seg of segmentArray) addSeg(seg);
      }
    }
    return keys;
  }

  private filterSsrByAllowedFlights(
    userSSR: SsrPassengerSelections[],
    allowed: Set<string>,
  ): SsrPassengerSelections[] {
    if (!allowed.size) return userSSR;
    const keep = (item: any): boolean => {
      const k = this.canonicalAirlineFlightKey(
        item?.AirlineCode ?? item?.airline,
        item?.FlightNumber ?? item?.flightNum,
      );
      if (k == null) return true;
      return allowed.has(k);
    };
    return userSSR.map((pax) => {
      const out: SsrPassengerSelections = { ...pax };
      if (pax.SeatDynamic?.length) out.SeatDynamic = pax.SeatDynamic.filter(keep);
      if (pax.MealDynamic?.length)
        out.MealDynamic = pax.MealDynamic.filter(keep);
      if (pax.Baggage?.length) out.Baggage = pax.Baggage.filter(keep);
      return out;
    });
  }

  /**
   * Client `routes` / `selectedSegment`: segment objects use `airline` + `flightNum`
   * (see split RT booking); align with SSR items that use AirlineCode + FlightNumber.
   */
  private extractAllowedFlightKeysFromRouteSelection(selection: any): Set<string> {
    const keys = new Set<string>();
    const addSeg = (seg: any) => {
      if (!seg || typeof seg !== "object") return;
      const code =
        seg.AirlineCode ?? seg.airlineCode ?? seg.airline ?? seg.Airline?.AirlineCode;
      const fn =
        seg.FlightNumber ??
        seg.flightNumber ??
        seg.flightNum ??
        seg.Airline?.FlightNumber;
      const k = this.canonicalAirlineFlightKey(code, fn);
      if (k) keys.add(k);
    };
    if (!selection) return keys;
    if (Array.isArray(selection)) {
      for (const item of selection) {
        if (Array.isArray(item)) {
          for (const seg of item) addSeg(seg);
        } else {
          addSeg(item);
        }
      }
    } else {
      addSeg(selection);
    }
    return keys;
  }

  /**
   * After merging mapped SSR with prior `bookReq.ssr`, stale leg-level SSR (e.g. return
   * baggage on the outbound Ticket call) would survive because `{ ...prior, ...mapped }`
   * keeps prior keys when mapped omits them. Strip anything not on this fare / segment.
   */
  private filterSsrNumericRecord(
    ssr: Record<string, any> | undefined,
    allowed: Set<string>,
  ): Record<string, any> {
    if (!ssr || typeof ssr !== "object" || !allowed.size) return ssr || {};
    const keep = (item: any): boolean => {
      const k = this.canonicalAirlineFlightKey(
        item?.AirlineCode ?? item?.airline,
        item?.FlightNumber ?? item?.flightNum,
      );
      if (k == null) return true;
      return allowed.has(k);
    };
    const out: Record<string, any> = {};
    for (const [key, raw] of Object.entries(ssr)) {
      if (!raw || typeof raw !== "object") continue;
      const pax = { ...raw };
      if (Array.isArray(pax.SeatDynamic))
        pax.SeatDynamic = pax.SeatDynamic.filter(keep);
      if (Array.isArray(pax.MealDynamic))
        pax.MealDynamic = pax.MealDynamic.filter(keep);
      if (Array.isArray(pax.Baggage)) pax.Baggage = pax.Baggage.filter(keep);
      if (!pax.SeatDynamic?.length) delete pax.SeatDynamic;
      if (!pax.MealDynamic?.length) delete pax.MealDynamic;
      if (!pax.Baggage?.length) delete pax.Baggage;
      if (Object.keys(pax).length > 0) out[key] = pax;
    }
    return out;
  }

  /** If mapping left no seats/meals, copy from `Passengers` for flights on this fare. */
  private injectClientSsrWhenMissing(bookReq: any, fareQuoteParsed: any): void {
    const allowed = this.extractAllowedFlightKeysFromFareQuote(fareQuoteParsed);
    const allowFn = (item: any): boolean => {
      const k = this.canonicalAirlineFlightKey(
        item?.AirlineCode ?? item?.airline,
        item?.FlightNumber ?? item?.flightNum,
      );
      if (!allowed.size) return true;
      if (k == null) return true;
      return allowed.has(k);
    };
    const caps = bookReq?.Passengers;
    if (!Array.isArray(caps) || caps.length === 0) return;
    bookReq.ssr =
      bookReq.ssr && typeof bookReq.ssr === "object" ? { ...bookReq.ssr } : {};
    caps.forEach((pax, i) => {
      const key = String(i);
      const prev =
        bookReq.ssr[key] && typeof bookReq.ssr[key] === "object"
          ? bookReq.ssr[key]
          : {};
      let cur = { ...prev };
      if (pax?.SeatDynamic?.length) {
        const filtered = pax.SeatDynamic.filter(allowFn);
        const have = Array.isArray(cur.SeatDynamic) ? cur.SeatDynamic.length : 0;
        if (filtered.length > 0 && have === 0) {
          cur = {
            ...cur,
            SeatDynamic: filtered.map((s: any) => ({ ...s })),
          };
        }
      }
      if (pax?.MealDynamic?.length) {
        const filtered = pax.MealDynamic.filter(allowFn);
        const have = Array.isArray(cur.MealDynamic)
          ? cur.MealDynamic.length
          : 0;
        if (filtered.length > 0 && have === 0) {
          cur = {
            ...cur,
            MealDynamic: this.ensureMealDynamicDescriptions(
              filtered.map((m: any) => ({ ...m })),
            ),
          };
        }
      }
      if (Object.keys(cur).length > 0) {
        bookReq.ssr[key] = { ...prev, ...cur };
      }
    });
  }

  /** [@Description: This method is used to book the flights]
   * @author: Prashant Joshi at 13-10-2025 **/
  async book(bookRequest): Promise<BookResponse | void> {
    const { bookReq }: { bookReq: BookDto } = bookRequest;
    return runWithTboInstrumentationAsync(
      { searchReqId: bookReq?.searchReqId, phase: 'confirm' },
      () => this.bookInternal(bookRequest),
    );
  }

  private async bookInternal(bookRequest): Promise<BookResponse | void> {
    const { bookReq }: { bookReq: BookDto } = bookRequest;
    flightBookingDebug('TBO book start', {
      searchReqId: bookReq.searchReqId,
      tripType: bookReq.airTripType,
    });
    const bookResponse = new BookResponse();

    Object.assign(bookRequest, {
      tokenReqData: bookReq,
      searchReqId: bookReq.searchReqId,
    });
    const collectedLogs: SupplierLogEntry[] = [];
    const addLogEntry: SupplierLogCollector = (entry) => {
      collectedLogs.push({
        // apiRequest: bookRequest.bookReq,
        apiRequest: {
          ...bookRequest.bookReq,
          ssr: bookRequest.bookReq?.ssr || {},
        },
        ...entry,
      });
    };
    const flushLogs = async (response: BookResponse) => {
      for (const {
        index,
        title,
        fileSuffix,
        supplierRequest,
        supplierResponse,
        apiRequest,
      } of collectedLogs) {
        const logs = {
          ApiRequest: apiRequest ?? bookRequest.bookReq,
          ApiResponse: response,
          supplierRequest,
          supplierResponse,
        };

        await this.supplierLogUtility.generateLogFile({
          fileName: `${bookRequest.searchReqId}-${index}-${this.logDate}${fileSuffix}`,
          logData: logs,
          folderName: "book",
          logId: bookRequest.logId,
          title,
          searchReqId: bookReq.searchReqId,
          bookingReferenceId: null,
        });
      }
    };
    const finalizeAndReturn = async (response: BookResponse) => {
      void flushLogs(response).catch((err) =>
        this.logger.error('Supplier log flush failed', err?.message ?? err),
      );
      const summary = getTboCallSummary();
      if (summary) {
        flightBookingDebug('TBO book API call summary', summary);
      }
      return response;
    };

    try {
      const handleAuthenticationFailure = (...messages: any[]) => {
        const supplierMessage =
          messages.filter(Boolean).join(" ") || "Authentication failed";
        const bookResponse: BookResponse = {
          error: true,
          message: "There is no flight available.",
          supplierMessage,
          searchReqId: bookReq.searchReqId,
          orderDetail: [],
          orderDetails: new OrderDetailResponse(),
          mode: "TBO-" + bookRequest.providerCred.mode,
        };

        addLogEntry({
          index: 0,
          title: "Book-TBO",
          fileSuffix: "book-TBO",
          supplierRequest: null,
          supplierResponse: { supplierMessage },
          apiRequest: bookRequest.bookReq,
        });

        return bookResponse;
      };

      const authToken =
        await this.tboAuthTokenService.getAuthToken(bookRequest);
      bookRequest.authToken = authToken;

      /* In case there is an issue in authentication from the provider */
      if (authToken === "" || bookRequest?.redisData?.data?.length === 0) {
        const failureResponse = handleAuthenticationFailure(
          "Authentication failed",
        );
        return finalizeAndReturn(failureResponse);
      }
      flightBookingDebug('TBO auth token resolved', { ok: !!authToken });

      let result;

      flightBookingDebug('Checking trip type', bookReq.airTripType);
      if (
        bookReq.airTripType.toLowerCase() === TripType.ROUNDTRIP &&
        bookReq.solutionId?.includes("|||")
      ) {
        flightBookingDebug('Round trip booking');
        result = await this.createMultipleBook({
          bookRequest,
          handleAuthenticationFailure,
          logCollector: addLogEntry,
        });
      } else {
        flightBookingDebug('One-way booking');
        result = await this.createSingleBook({
          bookRequest,
          index: 0,
          handleAuthenticationFailure,
          logCollector: addLogEntry,
        });
      }

      let oneOrderSuccess = false;
      let message = "";
      let supplierMessage = "";

      bookResponse.orderDetail = [];
      // Store raw supplier responses for audit trail
      const rawSupplierResponses: Array<{ request: any; response: any }> = [];

      if (Array.isArray(result)) {
        for (const data of result) {
          const order = new Order();

          // Store raw supplier response
          rawSupplierResponses.push({
            request: data?.requestBodyTicketing,
            response: data?.ticketingResult,
          });

          // new code
          const publishedFare =
            data.ticketingResult.Response?.Response?.FlightItinerary?.Fare
              ?.PublishedFare || 0;

          // const ssr = bookRequest.bookReq?.ssr || {};

          // const ssrTotal = Object.values(ssr).reduce(
          //   (sum: number, pax: any) => {
          //     if (!pax) return sum;

          //     const baggageTotal =
          //       pax.Baggage?.reduce((s, b) => s + (b?.Price || 0), 0) || 0;

          //     const mealTotal =
          //       pax.MealDynamic?.reduce((s, m) => s + (m?.Price || 0), 0) || 0;

          //     const seatTotal =
          //       pax.SeatDynamic?.reduce((s, s1) => s + (s1?.Price || 0), 0) ||
          //       0;

          //     return sum + baggageTotal + mealTotal + seatTotal;
          //   },
          //   0,
          // );

          // console.log("SSR used for pricing:", JSON.stringify(ssr));
          // console.log("Final SSR Total:", ssrTotal);
          // till here

          /* Check if Ticketing is successful and Setting order details */
          if (data?.ticketingResult?.Response?.ResponseStatus === 1) {
            order.orderNo = data.ticketingResult.Response?.Response?.BookingId;
            // order.supplierBaseAmount = publishedFare + ssrTotal;
            order.supplierBaseAmount =
              data.ticketingResult.Response?.Response?.FlightItinerary?.Fare
                ?.PublishedFare || 0;
            // order.supplierBaseAmount = data.ticketingResult.Response?.Response?.FlightItinerary?.Fare?.BaseFare || 0;
            // order.orderAmount = bookReq?.paymentDetails?.totalFare;
            // order.currency = bookReq?.paymentDetails?.currencyCode;
            order.orderStatus = BookingStatus.CONFIRMED;
            order.pnr = data.ticketingResult?.Response?.Response.PNR || "";
            oneOrderSuccess = true;
          } else {
            order.orderStatus = BookingStatus.FAILED;
            message = data.ticketingResult?.Errors?.[0]?.UserMessage;
            supplierMessage =
              data.ticketingResult?.Response?.Error?.ErrorMessage;
          }
          bookResponse.orderDetail.push(order);
        }
      }

      // Store raw supplier response in BookResponse
      bookResponse.rawSupplierResponse = rawSupplierResponses;

      if (oneOrderSuccess) {
        bookResponse.error = false;
        bookResponse.message = "Booking successful.";
        bookResponse.searchReqId = bookReq.searchReqId;
        bookResponse.mode = "TBO-" + bookRequest.providerCred.mode;
      } else {
        Object.assign(bookResponse, {
          error: true,
          message: message || "This flight is not available.",
          searchReqId: bookReq.searchReqId,
          supplierMessage: supplierMessage,
          mode: "TBO-" + bookRequest.providerCred.mode,
        });
      }

      return finalizeAndReturn(bookResponse);
    } catch (error) {
      flightBookingDebug('BOOKING ERROR', error?.message);
      /* error logging */
      const errorLog = {};
      Object.assign(errorLog, { error: error.stack });
      const logs = { ApiRequest: bookRequest.bookReq, TypeError: errorLog };
      // await this.s3Service.generateS3LogFile(bookReq.searchReqId + '-' + this.logDate + '-TBO-BookingError', logs, 'book');

      this.genericRepo.storeLogs(bookReq.searchReqId, 1, error, 0);
      const failureResponse = new BookResponse();
      Object.assign(failureResponse, {
        error: true,
        message: "ERR_ISSUE_IN_FETCHING_DATA_FROM_PROVIDER",
        searchReqId: bookReq.searchReqId,
        supplierMessage: error?.message,
        mode: "TBO-" + bookRequest.providerCred.mode,
        orderDetail: [],
      });
      await flushLogs(failureResponse);
      throw new InternalServerErrorException(
        `ERR_ISSUE_IN_FETCHING_DATA_FROM_PROVIDER`,
      );
    }
  }

  /** [@Description: This method is used to create the single book]
   * @author: Prashant Joshi at 13-10-2025 **/
  async createSingleBook(
    reqParams,
  ): Promise<{ ticketingResult: any; requestBodyTicketing?: any }[]> {
    const {
      bookRequest,
      index = 0,
      handleAuthenticationFailure,
      logCollector,
    }: {
      bookRequest: any;
      index?: number;
      handleAuthenticationFailure: (...args: any[]) => any;
      logCollector?: SupplierLogCollector;
    } = reqParams;
    const { providerCred } = bookRequest;
    const { bookReq }: { bookReq: BookDto } = bookRequest;
    const bookResponse = new BookResponse();
    const order = new Order();

    flightBookingDebug('createSingleBook leg start');
    flightBookingDebug('createSingleBook', {
      solutionId: bookReq.solutionId,
      provider: providerCred.provider,
    });

    // Get solutionId from the correct location
    const solutionId = bookReq.solutionId;

    const revalidateResponse = await this.revalidateRepo.findOne({
      where: {
        solution_id: solutionId,
        provider_code: providerCred.provider,
      },
    });

    if (!revalidateResponse) {
      console.error(
        "Revalidate response not found for solution_id:",
        solutionId,
      );
      return handleAuthenticationFailure(
        "Revalidate response not found for solution_id:",
        solutionId,
        null,
      );
    }

    flightBookingDebug('Revalidate response loaded', { found: !!revalidateResponse });
    const res = JSON.parse(revalidateResponse.response);

    const authToken =
      bookRequest.authToken ??
      (await this.tboAuthTokenService.getAuthToken(bookRequest));
    bookRequest.authToken = authToken;

    const traceId = res.Response.TraceId;
    const resultIndex = res.Response.Results.ResultIndex;
    const needsSsrCatalog = hasAnySsrSelection(
      bookReq.ssr,
      (bookReq as BookDto & { Passengers?: SsrPassengerSelections[] }).Passengers,
    );

    let ssrResponse: any = { Response: { ResponseStatus: 0 } };

    if (needsSsrCatalog) {
      const cachedSsr = await this.ssrCacheService.getFreshSsrResponse({
        traceId,
        resultIndex,
        providerCode: providerCred.provider,
      });

      if (cachedSsr) {
        logTboApiCallSkipped({
          apiName: 'SSR',
          phase: 'confirm',
          reason: 'ssr_response_cache_hit',
          searchReqId: bookReq.searchReqId,
          traceId,
        });
        flightBookingDebug('SSR served from cache', { traceId, resultIndex });
        ssrResponse = cachedSsr;
      } else {
        const ssrPayload = {
          EndUserIp: this.resolveEndUserIp(bookRequest),
          TokenId: authToken,
          TraceId: traceId,
          ResultIndex: resultIndex,
        };
        ssrResponse = await Http.httpRequestTBO(
          "POST",
          `https://tboapi.travelboutiqueonline.com/AirAPI_V10/AirService.svc/rest/SSR`,
          // `http://api.tektravels.com/BookingEngineService_Air/AirService.svc/rest/SSR`,
          JSON.stringify(ssrPayload),
          'confirm',
        );
        await this.ssrCacheService.saveSsrResponse({
          traceId,
          resultIndex,
          response: ssrResponse,
          providerCode: providerCred.provider,
        });
      }
    } else {
      logTboApiCallSkipped({
        apiName: 'SSR',
        phase: 'confirm',
        reason: 'no_ancillary_selections',
        searchReqId: bookReq.searchReqId,
        traceId,
      });
      flightBookingDebug('Skipping TBO SSR API — no ancillary selections');
    }

    const fareFlightKeys = this.extractAllowedFlightKeysFromFareQuote(res);
    const routeSelectionKeys = this.extractAllowedFlightKeysFromRouteSelection(
      bookReq.selectedSegment ?? bookReq.routes,
    );
    const allowedFlightKeys =
      fareFlightKeys.size > 0 ? fareFlightKeys : routeSelectionKeys;

    const userSSRRaw = normalizeBundledSsrPerPassengers(
      bookReq.passengers ?? [],
      this.buildUserSsrPassengersList(bookReq),
    );
    const userSSR =
      allowedFlightKeys.size > 0
        ? this.filterSsrByAllowedFlights(userSSRRaw, allowedFlightKeys)
        : userSSRRaw;
    const mappedSSR = this.mapSSR(userSSR, ssrResponse);
    const mappedWithSeatFallback = this.mergeUserSeatPassthrough(
      userSSR,
      mappedSSR,
    );
    const priorSsr =
      bookReq.ssr && typeof bookReq.ssr === "object" ? bookReq.ssr : {};
    bookReq.ssr = this.mergeSsrByPassengerIndex(priorSsr, mappedWithSeatFallback);
    this.injectClientSsrWhenMissing(bookReq, res);
    if (allowedFlightKeys.size > 0) {
      bookReq.ssr = this.filterSsrNumericRecord(bookReq.ssr, allowedFlightKeys);
    }
    bookReq.ssr = this.dedupeSsrNumericRecord(bookReq.ssr);
    bookReq.ssr = this.normalizeSsrMealDescriptions(bookReq.ssr);

    flightBookingDebug('Final mapped SSR passenger count', {
      keys: Object.keys(bookReq.ssr ?? {}).length,
    });

    const isBookableIfSeatNotAvailable =
      getFareQuoteIsBookableIfSeatNotAvailable(res);
    const isAllowBookingWithoutSeat = resolveIsAllowBookingWithoutSeat({
      isIndigo: isIndigoFareQuote(res),
      isBookableIfSeatNotAvailable,
    });
    if (typeof isAllowBookingWithoutSeat === "boolean") {
      flightBookingDebug('IndiGo seat fallback', {
        isBookableIfSeatNotAvailable,
        isAllowBookingWithoutSeat,
      });
    }

    const fareBreakDown = res.Response.Results?.FareBreakdown;
    const isLCC = res.Response.Results.IsLCC;

    // Use ResultIndex from revalidate response (this is the updated/confirmed solutionId from TBO)
    const revalidateResultIndex = res.Response.Results?.ResultIndex;
    // console.log('Original solutionId:', solutionId);
    // console.log('Revalidate ResultIndex:', revalidateResultIndex);

    // Update bookReq with revalidate ResultIndex for booking API
    if (revalidateResultIndex) {
      bookReq.solutionId = revalidateResultIndex;
    }

    Object.assign(bookRequest, {
      tokenReqData: bookReq,
      searchReqId: bookReq.searchReqId,
      trackingId: bookReq.trackingId,
      fareBreakDown,
      airlineType: isLCC ? "LCC" : "Non-LCC",
      isBookableIfSeatNotAvailable,
      isAllowBookingWithoutSeat,
    });
    let pnr: string = "";
    let bookingId: string = "";
    let bookTraceId: string = "";

    /* Check if booking is Non LCC create initiate the book API call */
    if (!isLCC) {
      const requestBody = await this.createBookRequest({
        bookRequest,
        pnr,
        bookingId,
        bookTraceId,
        index,
      });
      // dev
      // const endpoint = `${providerCred.url}BookingEngineService_Air/AirService.svc/rest/Book`;

      flightBookingDebug('Calling TBO BOOK API');

      // prod url
      const endpoint = `${providerCred.book_url}/rest/Book`;
      let bookResult;
      try {
        bookResult = await Http.httpRequestTBO(
          "POST",
          endpoint,
          JSON.stringify(requestBody),
          'confirm',
        );
      } catch (error) {
        logCollector?.({
          index,
          title: "Book-TBO",
          fileSuffix: "book-TBO",
          supplierRequest: requestBody,
          supplierResponse: {
            error: error?.message ?? "Unknown error",
            details: error,
          },
          apiRequest: bookRequest.bookReq,
        });
        throw error;
      }
      flightBookingDebug('TBO BOOK status', {
        status: bookResult?.Response?.ResponseStatus,
      });
      logCollector?.({
        index,
        title: "Book-TBO",
        fileSuffix: "book-TBO",
        supplierRequest: requestBody,
        supplierResponse: bookResult,
        apiRequest: bookRequest.bookReq,
      });
      /* Check if booking is successful */
      if (bookResult.Response.ResponseStatus !== 1) {
        const message =
          bookResult?.Errors?.[0]?.UserMessage ||
          "This flight is not available.";
        order.orderStatus = BookingStatus.FAILED;
        Object.assign(bookResponse, {
          error: true,
          message: message,
          orderDetail: order,
          searchReqId: bookReq.searchReqId,
          supplierMessage: bookResult.Response.Error?.ErrorMessage,
          mode: "TBO-" + bookRequest.providerCred.mode,
        });

        return [{ ticketingResult: bookResponse }] as any;
      }

      /* Updating PNR variable */
      pnr = bookResult.Response.Response.PNR || "";
      bookingId = bookResult.Response.Response.BookingId || "";
      bookTraceId = bookResult.Response.TraceId || "";
    }
    /* Ticketing API for the LCC book */
    return await this.ticketingCall({
      bookRequest,
      pnr,
      bookingId,
      bookTraceId,
      index,
      supplierResult: null,
      logCollector,
    });
  }

  /** [@Description: This method is used to create the ticketing call]
   * @author: Prashant Joshi at 13-10-2025 **/
  async ticketingCall(reqParams) {
    const {
      bookRequest,
      pnr,
      bookingId,
      bookTraceId,
      index,
      supplierResult = null,
      logCollector,
      retryCount = 0,
    }: {
      bookRequest: any;
      pnr: string;
      bookingId: string;
      bookTraceId: string;
      index: number;
      supplierResult?: any;
      logCollector?: SupplierLogCollector;
      retryCount?: number;
    } = reqParams;
    const { providerCred } = bookRequest;
    flightBookingDebug('Ticketing start', { index, retryCount });
    const startTime = Date.now();
    /* Ticketing API for the LCC book */
    const requestBodyTicketing = await this.createBookRequest({
      bookRequest,
      pnr,
      bookingId,
      bookTraceId,
      index,
      supplierResult,
    });

    // dev
    // const endpointTicketing = `${providerCred.url}BookingEngineService_Air/AirService.svc/rest/Ticket`;

    flightBookingDebug('Calling TBO TICKETING API');

    // prod url
    const endpointTicketing = `${providerCred.book_url}/rest/Ticket`;
    let ticketingResult;
    try {
      ticketingResult = await Http.httpRequestTBO(
        "POST",
        endpointTicketing,
        JSON.stringify(requestBodyTicketing),
        'confirm',
      );
    } catch (error) {
      logCollector?.({
        index,
        title: "Ticketing-TBO",
        fileSuffix: "ticketing-TBO",
        supplierRequest: requestBodyTicketing,
        supplierResponse: {
          error: error?.message ?? "Unknown error",
          details: error,
        },
        apiRequest: bookRequest.bookReq,
      });
      throw error;
    }

    const responseTimeMs = Date.now() - startTime;
    flightBookingDebug('Ticketing result', {
      status: ticketingResult?.Response?.ResponseStatus,
      pnr: ticketingResult?.Response?.Response?.PNR,
      responseTimeMs,
    });

    logCollector?.({
      index,
      title: "Ticketing-TBO",
      fileSuffix: "ticketing-TBO",
      supplierRequest: requestBodyTicketing,
      supplierResponse: ticketingResult,
      apiRequest: bookRequest.bookReq,
    });
    //if price and time updated then cancel booking
    if (
      (ticketingResult?.Response?.Response?.IsPriceChanged ||
        ticketingResult?.Response?.Response?.IsTimeChanged) &&
      retryCount < TboBookService.TICKETING_MAX_RETRIES
    ) {
      return await this.ticketingCall({
        bookRequest,
        pnr,
        bookingId,
        bookTraceId,
        index,
        supplierResult: ticketingResult,
        logCollector,
        retryCount: retryCount + 1,
      });
    }
    return [{ ticketingResult, requestBodyTicketing }] as any;
  }

  /** [@Description: This method is used to create the multiple book]
   * @author: Prashant Joshi at 13-10-2025 **/
  async createMultipleBook(reqParams) {
    const {
      bookRequest,
      handleAuthenticationFailure,
      logCollector,
    }: {
      bookRequest: any;
      handleAuthenticationFailure: (...args: any[]) => any;
      logCollector?: SupplierLogCollector;
    } = reqParams;
    const { bookReq }: { bookReq: BookDto } = bookRequest;

    // Split the solutionId based on "|||"
    const solutionIds = bookReq.solutionId.split(" ||| ");

    const bookingResults: any[] = [];

    for (const [i, solutionId] of solutionIds.entries()) {
      const trimmedSolutionId = solutionId.trim();

      const selectedSegment = bookReq.routes[i];
      const airlineType = bookReq.airlineType;

      // Prepare updated book request for the current solution ID
      const updatedBookRequest = {
        ...bookRequest,
        bookReq: {
          ...bookReq,
          solutionId: trimmedSolutionId,
          selectedSegment,
          airlineType,
        },
      };

      // Call the createSingleBook function
      const result = await this.createSingleBook({
        bookRequest: updatedBookRequest,
        index: i,
        handleAuthenticationFailure,
        logCollector,
      });
      if (Array.isArray(result)) {
        //if first booking is failed then return error, not attempt second booking
        if (
          i === 0 &&
          (result[0]?.ticketingResult?.error ||
            result[0]?.ticketingResult?.Response?.ResponseStatus != 1)
        ) {
          return result;
        }
        bookingResults.push(...result);
      }
    }
    return bookingResults;
  }

  /** [@Description: This method is used to create the book request]
   * @author: Prashant Joshi at 13-10-2025 **/
  async createBookRequest(reqParams) {
    const {
      bookRequest,
      pnr,
      bookingId,
      bookTraceId,
      index: idx = 0,
      supplierResult = null,
    } = reqParams;
    const fareBreakDown =
      bookRequest?.fareBreakDown ?? bookRequest?.FareBreakdown;

    const { bookReq, headers } = bookRequest;

    const airlineType =
      (bookRequest as { airlineType?: string }).airlineType ??
      bookReq?.airlineType;
    const isNonLcc = airlineType === "Non-LCC";

    const passengers = bookReq.passengers;

    // New clients send billing_details + contact mobile once per booking; older
    // payloads (incl. booking logs replayed at confirmation) fall back per passenger.
    const trimOrEmpty = (v: unknown) => (v == null ? "" : String(v).trim());
    const billingAddress = trimOrEmpty(bookReq?.billing_details?.address);
    const billingCity = trimOrEmpty(bookReq?.billing_details?.city);
    // Used when neither billing_details.address nor a GST address is sent. Postal code is optional,
    // so blank parts are skipped; TBO always gets a non-empty AddressLine1 (city, country at minimum).
    const postalCode =
      trimOrEmpty(bookReq?.contact?.postalCode) || trimOrEmpty(bookReq?.billing_details?.pincode);
    const fallbackAddress = (pax) =>
      [
        billingCity || trimOrEmpty(pax?.city?.name) || "Mumbai",
        trimOrEmpty(pax?.countryName) || trimOrEmpty(pax?.country?.name) || "India",
        postalCode,
      ]
        .filter(Boolean)
        .join(", ");
    const contactMobile = trimOrEmpty(bookReq?.contact?.mobile);
    const contactMobileCountryCode = trimOrEmpty(bookReq?.contact?.mobileCountryCode);
    const legAirlineCode =
      bookReq?.selectedSegment?.[0]?.airline ?? bookReq?.routes?.[idx]?.[0]?.airline ?? null;

    // ===== SSR START =====
    bookReq.ssr = this.normalizeSsrMealDescriptions(bookReq.ssr || {});
    const ssr = bookReq.ssr;

    /* Create passenger array */
    // const passengerArray = passengers.map((element, index) => {
    const passengerArray = passengers.map((element, passengerIndex) => {
      // const passengerSSR = ssr[index] || {};
      const passengerSSR =
        ssr[passengerIndex] ?? ssr[String(passengerIndex)] ?? {};
      const pexT =
        element?.passengerType === "ADT"
          ? 1
          : element?.passengerType === "CHD"
            ? 2
            : 3;

      // get pex fare from DB fare breakdown
      const fare = fareBreakDown?.find((f) => f?.PassengerType === pexT);
      const paxCount = fare?.PassengerCount || 1;

      const addTxnPub =
        fare?.AdditionalTxnFeePub ?? fare?.AdditionalTxnFeePubL ?? 0;

      return {
        Title: element?.passengerDetail?.title || "Mr",
        FirstName: element?.passengerDetail?.firstName.trim(),
        LastName: element?.passengerDetail?.lastName.trim(),
        PaxType: pexT,
        PassengerInformation: "NN",
        ...(element?.dateOfBirth && {
          DateOfBirth: moment(element.dateOfBirth, "YYYY-MM-DD").format(
            "YYYY-MM-DDTHH:mm:ss",
          ),
        }),
        Gender: element.gender == "M" ? 1 : 2,
        PassportNo: element?.document?.documentNumber,
        PassportExpiry: this.formatTboDateField(element?.document?.expiryDate),
        PassportIssueDate: this.formatTboDateField(
          this.resolvePassportIssueDate(element),
        ),
        PassportIssueCountryCode: element?.document?.country,
        AddressLine1:
          billingAddress ||
          trimOrEmpty(bookReq?.gst?.gstCompanyAddress) ||
          fallbackAddress(element),
        AddressLine2: "",
        City: billingCity || element?.city?.name || 'Mumbai',
        CountryName: element?.countryName || element?.country?.name || 'India',
        CountryCode: element?.nationality || element?.document?.country || 'IN',
        Nationality: element?.nationality,
        GSTCompanyAddress: bookReq?.gst?.gstCompanyAddress || "",
        GSTCompanyContactNumber: bookReq?.gst?.gstCompanyContactNumber || "",
        GSTCompanyName: bookReq?.gst?.gstCompanyName || "",
        GSTNumber: bookReq?.gst?.gstNumber || "",
        GSTCompanyEmail: bookReq?.gst?.gstCompanyEmail || "",
        ContactNo: (contactMobile || trimOrEmpty(element?.mobile)).replace("+", "").trim(),
        CellCountryCode: contactMobileCountryCode || element?.mobileCountryCode,
        Email: element?.email || bookReq?.contact?.email,
        IsLeadPax: passengerIndex === 0,
        ...(() => {
          const ff = this.resolveFrequentFlyer(element, legAirlineCode);
          return {
            FFAirlineCode: ff?.airlineCode ?? null,
            FFAirline: null,
            FFNumber: ff?.number ?? null,
          };
        })(),
        Fare: {
          Currency: fare?.Currency,
          BaseFare: (fare?.BaseFare ?? 0) / paxCount,
          Tax: (fare?.Tax ?? 0) / paxCount,
          TransactionFee: (fare?.TransactionFee ?? 0) / paxCount,
          YQTax: (fare?.YQTax ?? 0) / paxCount,
          AdditionalTxnFeeOfrd:
            (fare?.AdditionalTxnFeeOfrd ?? 0) / paxCount,
          AdditionalTxnFeePub: addTxnPub / paxCount,
          AdditionalTxnFeePubL: (fare?.AdditionalTxnFeePubL ?? 0) / paxCount,
          AirTransFee: (fare?.AirTransFee ?? 0) / paxCount,
          PGCharge: (fare?.PGCharge ?? 0) / paxCount,
        },
        // ===== SSR INJECTION (LCC: arrays; Non-LCC: keyed objects per Tek Travels) =====

        ...(Array.isArray(passengerSSR?.MealDynamic) &&
          passengerSSR.MealDynamic.length > 0 && {
          MealDynamic: (() => {
            const meals = this.ensureMealDynamicDescriptions(
              passengerSSR.MealDynamic,
            ).map((m: any) => ({
              ...m,
              Nationality: m?.Nationality ?? element?.nationality,
            }));
            return isNonLcc ? this.toNonLccSsrObject(meals) : meals;
          })(),
        }),

        ...(Array.isArray(passengerSSR?.SeatDynamic) &&
          passengerSSR.SeatDynamic.length > 0 && {
          SeatDynamic: isNonLcc
            ? this.toNonLccSsrObject(passengerSSR.SeatDynamic)
            : passengerSSR.SeatDynamic,
        }),

        ...(Array.isArray(passengerSSR?.Baggage) &&
          passengerSSR.Baggage.length > 0 && {
          Baggage: isNonLcc
            ? this.toNonLccSsrObject(passengerSSR.Baggage)
            : passengerSSR.Baggage,
        }),
      };
    });
    const authToken =
      bookRequest.authToken ??
      (await this.tboAuthTokenService.getAuthToken(bookRequest));
    bookRequest.authToken = authToken;
    let obj: any = {};

    if (pnr) {
      obj = {
        TokenId: authToken,
        TraceId: bookTraceId,
        PNR: pnr,
        BookingId: bookingId,
        EndUserIp: headers["ip-address"],
      };
    } else {
      obj = {
        TokenId: authToken,
        TraceId: bookReq?.trackingId,
        ResultIndex: bookReq?.solutionId,
        EndUserIp: headers["ip-address"],
        Passengers: passengerArray,
      };
      flightBookingDebug('Ticketing request ResultIndex', bookReq?.solutionId);
    }

    if (supplierResult?.Response?.Response?.IsPriceChanged) {
      obj.IsPriceChangeAccepted = true;
    }

    if (supplierResult?.Response?.Response?.IsTimeChanged) {
      obj.IsPriceChangeAccepted = true;
    }

    const allowWithoutSeat = (bookRequest as { isAllowBookingWithoutSeat?: boolean })
      .isAllowBookingWithoutSeat;
    if (typeof allowWithoutSeat === "boolean") {
      obj.IsAllowBookingWithoutSeat = allowWithoutSeat;
    }

    return obj;
  }

  /**
   * Maps user-selected SSR to full TBO catalog objects (required on LCC Ticket per Tek Travels docs).
   */
  mapSSR(
    userSSR: SsrPassengerSelections[],
    ssrApiResponse: any,
  ): Record<number, any> {
    const result: Record<number, any> = {};
    const resp = ssrApiResponse?.Response;
    if (!resp || Number(resp.ResponseStatus) !== 1) {
      return result;
    }

    const flatSeats = this.flattenTboSeatInventory(resp.SeatDynamic);

    userSSR.forEach((pax, index) => {
      const bagCat = this.getSsrCatalogArray(resp.Baggage, index);
      const mealCat = this.getSsrCatalogArray(resp.MealDynamic, index);
      const row: any = {};

      if (pax.Baggage?.length) {
        const mapped = this.dedupeSsrItemsBySegment(
          pax.Baggage.map((sel) =>
            this.pickBaggageFromCatalog(sel, bagCat),
          ).filter(Boolean),
        );
        if (mapped.length) row.Baggage = mapped;
      }

      if (pax.MealDynamic?.length) {
        const mapped = this.dedupeSsrItemsBySegment(
          pax.MealDynamic.map((sel) =>
            this.pickMealFromCatalog(sel, mealCat),
          ).filter(Boolean),
        );
        if (mapped.length) {
          row.MealDynamic = this.ensureMealDynamicDescriptions(mapped);
        }
      }

      if (pax.SeatDynamic?.length) {
        const mapped = pax.SeatDynamic.map((sel) =>
          this.pickSeatFromCatalog(sel, flatSeats),
        ).filter(Boolean);
        if (mapped.length) row.SeatDynamic = mapped;
      }

      if (Object.keys(row).length > 0) {
        result[index] = row;
      }
    });

    return result;
  }
}
