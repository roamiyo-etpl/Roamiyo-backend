import { Injectable, HttpException } from '@nestjs/common';
import axios from 'axios';
import * as https from 'https';
import { SsrCacheService } from './ssr-cache.service';
import { flightBookingDebug } from 'src/shared/utilities/flight/flight-booking-logger.utility';
import {
  classifyTboApiOutcome,
  logTboApiCallEnd,
  logTboApiCallStart,
  tryExtractTraceIdFromPayload,
} from 'src/shared/utilities/flight/tbo-api-instrumentation.utility';
import { SupplierLogUtility } from 'src/shared/utilities/flight/supplier-log.utility';
import { GenericRepo } from 'src/shared/utilities/flight/generic-repo.utility';

/** One TBO SSR call of grouped-seat-map, kept for its supplier log */
type SsrCallLog = {
  resultIndex: string;
  label: string;
  supplierRequest: Record<string, unknown>;
  supplierResponse: unknown;
  startTime: number;
  endTime: number;
};

/**
 * Log label per ResultIndex (file name part):
 * - 2 ResultIndexes = domestic round trip -> outbound-domestic, inbound-domestic
 * - 1 ResultIndex + tripType roundtrip   -> roundtrip-international
 * - 1 ResultIndex otherwise              -> oneway
 */
function getSsrLogLabel(index: number, total: number, tripType: unknown): string {
  if (total > 1) {
    if (index === 0) return 'outbound-domestic';
    if (index === 1) return 'inbound-domestic';
    return `leg${index + 1}-domestic`;
  }
  const trip = String(tripType ?? '').toLowerCase().replace(/[\s_-]/g, '');
  return trip === 'roundtrip' ? 'roundtrip-international' : 'oneway';
}

function mapSpecialServices(result: any): any[] {
  const services: any[] = [];

  (result?.SpecialServices || []).forEach((group: any) => {
    (group?.SegmentSpecialService || []).forEach((segService: any) => {
      (segService?.SSRService || []).forEach((item: any) => {
        services.push({
          airline: item.AirlineCode,
          flightNumber: item.FlightNumber,
          origin: item.Origin,
          destination: item.Destination,
          departureTime: item.DepartureTime,
          code: item.Code,
          text: item.Text,
          serviceType: item.ServiceType,
          wayType: item.WayType,
          price: item.Price,
          currency: item.Currency,
        });
      });
    });
  });

  return services;
}

function groupByFlight(
  segments: any,
  baggage: any[],
  meals: any[],
  seats: any[],
  specialServices: any[] = [],
) {
  const fnKey = (n: unknown) => String(n ?? '').trim();

  const build = (segmentList: any[]) => {
    return segmentList.map((seg) => ({
      flightNumber: seg.flightNumber,
      origin: seg.origin,
      destination: seg.destination,

      baggage: baggage.filter(
        (b) =>
          fnKey(b.flightNumber) === fnKey(seg.flightNumber) &&
          fnKey(b.origin) === fnKey(seg.origin) &&
          fnKey(b.destination) === fnKey(seg.destination),
      ),

      meals: meals.filter(
        (m) =>
          fnKey(m.flightNumber) === fnKey(seg.flightNumber) &&
          fnKey(m.origin) === fnKey(seg.origin) &&
          fnKey(m.destination) === fnKey(seg.destination),
      ),

      seats: seats.filter(
        (s) =>
          fnKey(s.flightNumber) === fnKey(seg.flightNumber) &&
          fnKey(s.origin) === fnKey(seg.origin) &&
          fnKey(s.destination) === fnKey(seg.destination),
      ),

      specialServices: specialServices.filter(
        (sp) =>
          fnKey(sp.flightNumber) === fnKey(seg.flightNumber) &&
          fnKey(sp.origin) === fnKey(seg.origin) &&
          fnKey(sp.destination) === fnKey(seg.destination),
      ),
    }));
  };

  return {
    outbound: build(segments.outbound || []),
    inbound: build(segments.inbound || []),
  };
}

@Injectable()
export class SsrService {
  constructor(
    private readonly ssrCacheService: SsrCacheService,
    private readonly supplierLogUtility: SupplierLogUtility,
    private readonly genericRepo: GenericRepo,
  ) {}

  async flightGroupedSeatMap(data: any, headers: any) {
    const apiStartTime = Date.now();
    const endpoint = 'http://api.tektravels.com/BookingEngineService_Air/AirService.svc/rest/SSR';
    /* Logs are linked to the search; TraceId when the client did not send searchReqId */
    const logSearchReqId = String(data?.searchReqId || data?.TraceId || '').trim();
    const callLogs: SsrCallLog[] = [];
    let apiResponse: unknown = null;

    try {
      console.log('payload::::::::::', JSON.stringify(data, null, 2));

      const agent = new https.Agent({
        rejectUnauthorized: false,
      });

      // =========================================
      // ✅ SUPPORT SINGLE + MULTIPLE RESULT INDEX
      // =========================================

      const resultIndexes = data.ResultIndex.includes('|||')
        ? data.ResultIndex.split('|||').map((r: string) => r.trim()).filter(Boolean)
        : [data.ResultIndex];

      console.log('SSR ResultIndexes::::::::::', resultIndexes);

      // =========================================
      // ✅ CALL TBO SSR API
      // =========================================

      /* Every call is allowed to finish (so each one is logged), then the first error is thrown */
      const settled = await Promise.all(
        resultIndexes.map(async (resultIndex: string, index: number) => {
          /* Only TBO's fields go to TBO (searchReqId, tripType, segments stay with us) */
          const payload = {
            EndUserIp: data.EndUserIp,
            TokenId: data.TokenId,
            TraceId: data.TraceId,
            ResultIndex: resultIndex,
          };
          const callLog: SsrCallLog = {
            resultIndex,
            label: getSsrLogLabel(index, resultIndexes.length, data?.tripType),
            supplierRequest: payload,
            supplierResponse: null,
            startTime: Date.now(),
            endTime: 0,
          };
          callLogs.push(callLog);

          console.log('SSR Payload::::::::::', JSON.stringify(payload, null, 2));

          try {
            const response = await axios.post(endpoint, payload, {
              timeout: 60000,
              httpsAgent: agent,
              headers: {
                'Ip-Address': headers['ip-address'] || data.EndUserIp,
                'Content-Type': 'application/json',
              },
            });
            callLog.supplierResponse = response.data;
            return { data: response.data };
          } catch (error: any) {
            callLog.supplierResponse = error?.response?.data ?? { error: error?.message };
            return { error };
          } finally {
            callLog.endTime = Date.now();
          }
        }),
      );

      const failedCall = settled.find((call) => call.error);
      if (failedCall) {
        throw failedCall.error;
      }
      const ssrResponses = settled.map((call) => call.data);

      // =========================================
      // ✅ VALIDATE RESPONSES
      // =========================================

      ssrResponses.forEach((tboData: any) => {
        if (tboData?.Response?.ResponseStatus !== 1) {
          throw new HttpException(
            tboData?.Response?.Error?.ErrorMessage || 'TBO SSR Failed',
            500,
          );
        }
      });

      // =========================================
      // ✅ MERGE ALL RESPONSES
      // =========================================

      const results = ssrResponses.map((r: any) => r.Response);

      // =========================================
      // ✅ BAGGAGE
      // =========================================

      const baggage = results.flatMap((result: any) =>
        (result.Baggage || []).flat().map((item: any) => ({
          airline: item.AirlineCode,
          flightNumber: item.FlightNumber,
          weight: item.Weight,
          price: item.Price,
          origin: item.Origin,
          destination: item.Destination,
        })),
      );

      // =========================================
      // ✅ MEALS
      // =========================================

      const meals = results.flatMap((result: any) =>
        (result.MealDynamic || []).flat().map((item: any) => ({
          airline: item.AirlineCode,
          flightNumber: item.FlightNumber,
          code: item.Code,
          description: item.AirlineDescription,
          price: item.Price,
          origin: item.Origin,
          destination: item.Destination,
        })),
      );

      // =========================================
      // ✅ SEATS
      // =========================================

      const seats: any[] = [];

      results.forEach((result: any) => {
        (result.SeatDynamic || []).forEach((segment: any) => {
          (segment.SegmentSeat || []).forEach((segSeat: any) => {
            (segSeat.RowSeats || []).forEach((row: any) => {
              (row.Seats || []).forEach((seat: any) => {
                if (!seat.SeatNo) return;

                seats.push({
                  airline: seat.AirlineCode,
                  flightNumber: seat.FlightNumber,
                  origin: seat.Origin,
                  destination: seat.Destination,
                  row: seat.RowNo,
                  seatNo: seat.SeatNo,
                  code: seat.Code,
                  price: seat.Price,
                  currency: seat.Currency,
                  availability: seat.AvailablityType,
                  seatType: seat.SeatType,
                });
              });
            });
          });
        });
      });

      // =========================================
      // ✅ SPECIAL SERVICES (FFWD / Priority Check-in etc.)
      // =========================================

      const specialServices = results.flatMap((result: any) =>
        mapSpecialServices(result),
      );

      // =========================================
      // ✅ GROUP SSR BY FLIGHT
      // =========================================

      const groupedSSR = groupByFlight(
        data.segments,
        baggage,
        meals,
        seats,
        specialServices,
      );

      const groupedArray: any[] = [];

      if (groupedSSR.outbound?.length) {
        groupedArray.push({
          type: 'outbound',
          flights: groupedSSR.outbound,
        });
      }

      if (groupedSSR.inbound?.length) {
        groupedArray.push({
          type: 'inbound',
          flights: groupedSSR.inbound,
        });
      }

      // =========================================
      // ✅ FINAL RESPONSE
      // =========================================

      const finalResponse = {
        traceId: results[0]?.TraceId,
        resultIndexes,
        ssr: groupedArray,
        baggageCount: baggage.length,
        mealCount: meals.length,
        seatCount: seats.length,
        specialServiceCount: specialServices.length,
        tboResponse: results,
      };
      /* Raw TBO data is already in supplierResponse of each log, so not repeated here */
      const { tboResponse: _tboResponse, ...responseForLog } = finalResponse;
      apiResponse = responseForLog;
      return finalResponse;
    } catch (error: any) {
      console.error('Seat Mapping Error:', error?.response?.data || error.message);
      apiResponse = { error: true, message: error?.message };

      throw new HttpException(error.message, error.code || 500);
    } finally {
      this.saveGroupedSsrLogs({
        searchReqId: logSearchReqId,
        apiRequest: data,
        apiResponse,
        apiStartTime,
        endpoint,
        callLogs,
      });
    }
  }

  /**
   * One supplier_log_flight row per ResultIndex (title SSR-TBO, same searchReqId),
   * file name: <searchReqId>-<label>-<timestamp>-SSR-TBO. Not awaited, so the response is not delayed.
   */
  private saveGroupedSsrLogs(params: {
    searchReqId: string;
    apiRequest: unknown;
    apiResponse: unknown;
    apiStartTime: number;
    endpoint: string;
    callLogs: SsrCallLog[];
  }): void {
    const { searchReqId, apiRequest, apiResponse, apiStartTime, endpoint, callLogs } = params;
    if (!searchReqId) {
      return;
    }
    const apiResponseTime = `${(Date.now() - apiStartTime) / 1000} seconds`;

    callLogs.forEach((callLog) => {
      const logData = {
        journey: callLog.label,
        resultIndex: callLog.resultIndex,
        ApiRequest: apiRequest,
        ApiResponse: apiResponse,
        ApiResponseTime: apiResponseTime,
        supplierEndpoint: endpoint,
        supplierRequest: callLog.supplierRequest,
        supplierResponse: callLog.supplierResponse,
        supplierResponseTime: `${((callLog.endTime || Date.now()) - callLog.startTime) / 1000} seconds`,
      };
      this.supplierLogUtility
        .generateLogFile({
          fileName: `${searchReqId}-${callLog.label}-${Date.now()}-SSR-TBO`,
          logData,
          folderName: 'ssr',
          logId: null,
          title: 'SSR-TBO',
          searchReqId,
          bookingReferenceId: null,
        })
        .catch((error) => this.genericRepo.storeLogs(searchReqId, 1, error, 0));
    });
  }

  async flightSeatMapping(data: any, headers: any) {
    try {
      flightBookingDebug('SSR seat-map request', {
        traceId: data?.TraceId,
        resultIndex: data?.ResultIndex,
      });

      const agent = new https.Agent({
        rejectUnauthorized: false,
      });

      const endpoint =
        'https://tboapi.travelboutiqueonline.com/AirAPI_V10/AirService.svc/rest/SSR';
      const traceId = tryExtractTraceIdFromPayload(data);
      const startMs = Date.now();
      logTboApiCallStart({
        apiName: 'SSR',
        phase: 'ssr',
        traceId,
        method: 'POST',
      });

      let response;
      try {
        response = await axios.post(endpoint, data, {
          timeout: 60000,
          httpsAgent: agent,
          headers: {
            'Ip-Address': headers['ip-address'] || data.EndUserIp,
            'Content-Type': 'application/json',
          },
        });
      } catch (error: any) {
        logTboApiCallEnd({
          apiName: 'SSR',
          phase: 'ssr',
          traceId,
          method: 'POST',
          durationMs: Date.now() - startMs,
          success: false,
          message: error?.response?.data?.Response?.Error?.ErrorMessage ?? error?.message,
          httpStatus: error?.response?.status,
        });
        throw error;
      }

      const tboData = response.data;
      const outcome = classifyTboApiOutcome(tboData);
      logTboApiCallEnd({
        apiName: 'SSR',
        phase: 'ssr',
        traceId: traceId ?? tboData?.Response?.TraceId,
        method: 'POST',
        durationMs: Date.now() - startMs,
        success: outcome.success,
        responseStatus: outcome.responseStatus,
        message: outcome.message,
        httpStatus: response.status,
      });

      if (tboData?.Response?.ResponseStatus !== 1) {
        throw new HttpException(
          tboData?.Response?.Error?.ErrorMessage || 'TBO SSR Failed',
          500,
        );
      }

      await this.ssrCacheService.saveSsrResponse({
        traceId: data?.TraceId ?? tboData.Response?.TraceId,
        resultIndex: data?.ResultIndex,
        response: tboData,
      });

      const result = tboData.Response;

      const baggage = (result.Baggage || []).flat().map((item: any) => ({
        airline: item.AirlineCode,
        flightNumber: item.FlightNumber,
        weight: item.Weight,
        price: item.Price,
        origin: item.Origin,
        destination: item.Destination,
      }));

      const meals = (result.MealDynamic || []).flat().map((item: any) => ({
        airline: item.AirlineCode,
        flightNumber: item.FlightNumber,
        code: item.Code,
        description: item.AirlineDescription,
        price: item.Price,
        origin: item.Origin,
        destination: item.Destination,
      }));

      const seats: any[] = [];

      (result.SeatDynamic || []).forEach((segment: any) => {
        (segment.SegmentSeat || []).forEach((segSeat: any) => {
          (segSeat.RowSeats || []).forEach((row: any) => {
            (row.Seats || []).forEach((seat: any) => {
              if (!seat.SeatNo) return;

              seats.push({
                airline: seat.AirlineCode,
                flightNumber: seat.FlightNumber,
                origin: seat.Origin,
                destination: seat.Destination,
                row: seat.RowNo,
                seatNo: seat.SeatNo,
                code: seat.Code,
                price: seat.Price,
                currency: seat.Currency,
                availability: seat.AvailablityType,
                seatType: seat.SeatType,
              });
            });
          });
        });
      });

      const specialServices = mapSpecialServices(result);

      return {
        traceId: result.TraceId,
        baggage,
        meals,
        seats,
        specialServices,
        seatCount: seats.length,
        baggageCount: baggage.length,
        mealCount: meals.length,
        specialServiceCount: specialServices.length,
        tboResponse: result,
      };
    } catch (error: any) {
      throw new HttpException(error.message, 500);
    }
  }
}
