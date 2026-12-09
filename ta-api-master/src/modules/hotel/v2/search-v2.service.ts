import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Cacheable } from 'cacheable';
import { SearchService } from '../search/search.service';
import { HotelSearchInitiateDto } from '../search/dtos/hotel-search-initiate.dto';
import { HotelSearchCheckResultsDto } from '../search/dtos/hotel-search-check-results.dto';
import { HotelSearchFiltrationDto } from '../search/dtos/hotel-search-filtration.dto';
import { HotelResult, InitiateResultResponse } from '../search/interfaces/initiate-result-response.interface';
import { TboRepository } from '../providers/tbo/tbo.repository';
import { HotelSearchInitiateV2Dto } from './dtos/hotel-search-initiate-v2.dto';
import { HotelSearchFiltrationV2Dto } from './dtos/hotel-search-filtration-v2.dto';
import { MapBoundsDto } from './dtos/map-bounds.dto';
import { TboV2Repository } from './tbo-v2.repository';

type MapBounds = { ne: { lat: number; lng: number }; sw: { lat: number; lng: number } };

/**
 * v2 search: checks the city / hotel payload, then runs the same search pipeline as v1
 * (TBO search, star mix ranking, sorting, facets, cache) through HotelV2Module's own SearchService.
 *
 * Hotel search with geoLocation: the selected hotel(s) plus all hotels in the radius are searched,
 * and the selected hotel(s) are pinned on top of every page / sort / filter result of that searchReqId.
 */
@Injectable()
export class SearchV2Service {
    /* Default radius (km) around the selected hotel when the payload has no radius */
    private static readonly HOTEL_SEARCH_DEFAULT_RADIUS_KM = 10;
    /* Pins live as long as a search session can be used */
    private static readonly PINNED_TTL = '2h';
    /* Used to read the complete sorted / filtered list from SearchService before pinning and paginating */
    private static readonly ALL_RESULTS_LIMIT = 100000;
    /* Map view: max width / height of the bounds rectangle (larger -> 400, client should zoom in) */
    private static readonly MAX_BOUNDS_SIDE_KM = 50;
    /* Map view: max hotels sent to TBO for one bounds search (nearest to the map centre first) */
    private static readonly MAX_BOUNDS_HOTELS = 1000;
    private static readonly KM_PER_DEGREE = 111.32;

    constructor(
        private readonly searchService: SearchService,
        private readonly tboRepository: TboRepository,
        @Inject('CACHE_INSTANCE') private readonly cache: Cacheable,
    ) {}

    async searchInitiate(apiReqData: HotelSearchInitiateV2Dto, headers: Headers): Promise<InitiateResultResponse> {
        const { searchCriteria } = apiReqData;
        const location = searchCriteria.location;

        const hotelCodes = [
            ...new Set(
                String(searchCriteria.HotelCodes ?? '')
                    .split(',')
                    .map((code) => code.trim())
                    .filter(Boolean),
            ),
        ];

        const latitude = Number(location?.geoLocation?.latitude);
        const longitude = Number(location?.geoLocation?.longitude);
        const hasGeo = Number.isFinite(latitude) && Number.isFinite(longitude) && !(latitude === 0 && longitude === 0);
        if (hasGeo) {
            location.geoLocation = { latitude, longitude };
        }

        let pinnedCodes: string[] = [];
        const bounds = this.parseBounds(location?.bounds, 'searchCriteria.location.bounds');

        if (bounds) {
            // Map view: only hotels inside the visible rectangle, radius is ignored
            const center = hasGeo && this.isInside(bounds, latitude, longitude) ? { lat: latitude, lng: longitude } : this.boundsCenter(bounds);
            location.geoLocation = { latitude: center.lat, longitude: center.lng };

            const boundsCodes = await (this.tboRepository as TboV2Repository).findHotelCodesInBounds(bounds, center, SearchV2Service.MAX_BOUNDS_HOTELS);
            if (boundsCodes.length === 0) {
                throw new NotFoundException({ success: false, message: 'No hotels found in this map area. Zoom out or move the map.' });
            }

            // A selected hotel (hotel search) stays pinned on top when it is inside the map area
            const boundsSet = new Set(boundsCodes);
            pinnedCodes = hotelCodes.filter((code) => boundsSet.has(code));
            searchCriteria.HotelCodes = [...new Set([...pinnedCodes, ...boundsCodes])].join(',');
            console.log(`[HOTEL-SEARCH-V2] map search: ${boundsCodes.length} hotel(s) inside bounds (max ${SearchV2Service.MAX_BOUNDS_HOTELS}), ${pinnedCodes.length} pinned`);
        } else if (hotelCodes.length > 0 && hasGeo) {
            // Hotel search: selected hotel(s) on top, plus every hotel in the radius around it (same as city search)
            const radius = Number(location.radius) > 0 ? Number(location.radius) : SearchV2Service.HOTEL_SEARCH_DEFAULT_RADIUS_KM;
            const nearbyHotels = await this.tboRepository.findHotelsByCoordinates({ lat: latitude, lng: longitude }, radius);
            const allCodes = [...new Set([...hotelCodes, ...nearbyHotels.map((hotel) => hotel.hotelCode).filter(Boolean)])];

            searchCriteria.HotelCodes = allCodes.join(',');
            pinnedCodes = hotelCodes;
            console.log(`[HOTEL-SEARCH-V2] hotel search: ${hotelCodes.length} selected + ${allCodes.length - hotelCodes.length} nearby hotel(s) within ${radius}km`);
        } else if (hotelCodes.length > 0) {
            // Hotel search without geoLocation: only the selected hotel(s)
            searchCriteria.HotelCodes = hotelCodes.join(',');
            console.log(`[HOTEL-SEARCH-V2] hotel search for ${hotelCodes.length} hotel code(s) only (no geoLocation sent)`);
        } else if (hasGeo) {
            // City search: radius search around the selected city's geoLocation
            delete searchCriteria.HotelCodes;
            console.log(`[HOTEL-SEARCH-V2] city search at ${latitude},${longitude} radius ${location.radius ?? 'default'}km`);
        } else {
            throw new BadRequestException({
                success: false,
                message: 'Send searchCriteria.location.geoLocation for a city search, or searchCriteria.HotelCodes for a hotel search',
            });
        }

        const response = await this.searchService.searchInitiate(apiReqData as unknown as HotelSearchInitiateDto, headers);

        if (pinnedCodes.length === 0 || !response?.searchReqId) {
            return response;
        }

        await this.cache.set(this.pinnedKey(response.searchReqId), pinnedCodes, SearchV2Service.PINNED_TTL);
        if (!response.results?.length) {
            return response;
        }

        const allResults = await this.getAllResults(response.searchReqId, apiReqData.searchSetting.apiEnvironment, {}, apiReqData.sort, headers);
        return this.withPinnedPage(response, allResults, pinnedCodes, 1, apiReqData.searchSetting.pageLimit);
    }

    async searchCheckResults(checkResultsRequest: HotelSearchCheckResultsDto, headers: Headers): Promise<InitiateResultResponse> {
        const response = await this.searchService.searchCheckResults(checkResultsRequest, headers);
        const pinnedCodes = await this.getPinnedCodes(checkResultsRequest.searchReqId);

        if (pinnedCodes.length === 0 || !response?.results?.length) {
            return response;
        }

        const allResults = await this.getAllResults(checkResultsRequest.searchReqId, checkResultsRequest.searchSetting.apiEnvironment, {}, checkResultsRequest.sort, headers);
        return this.withPinnedPage(response, allResults, pinnedCodes, 1, checkResultsRequest.searchSetting.pageLimit);
    }

    async searchFiltration(filtrationV2Request: HotelSearchFiltrationV2Dto, headers: Headers): Promise<InitiateResultResponse> {
        const bounds = this.parseBounds(filtrationV2Request.filters?.bounds, 'filters.bounds');
        // v1 filtration gets the filters without bounds; bounds are applied here
        const { bounds: _bounds, ...v1Filters } = filtrationV2Request.filters ?? {};
        const filtrationRequest = { ...filtrationV2Request, filters: v1Filters } as HotelSearchFiltrationDto;

        const pinnedCodes = await this.getPinnedCodes(filtrationRequest.searchReqId);
        if (pinnedCodes.length === 0 && !bounds) {
            return this.searchService.searchFiltration(filtrationRequest, headers);
        }

        // Filter + sort everything as usual (from cache, no supplier call), then bounds + pin + paginate here
        const fullResponse = await this.searchService.searchFiltration(
            { ...filtrationRequest, pagination: { page: 1, limit: SearchV2Service.ALL_RESULTS_LIMIT } } as HotelSearchFiltrationDto,
            headers,
        );
        if (!fullResponse?.results?.length) {
            return this.searchService.searchFiltration(filtrationRequest, headers);
        }

        const results = bounds
            ? fullResponse.results.filter((hotel) => this.isInside(bounds, Number(hotel.location?.lat), Number(hotel.location?.lon)))
            : fullResponse.results;

        const response = this.withPinnedPage(fullResponse, results, pinnedCodes, filtrationRequest.pagination?.page || 1, filtrationRequest.pagination?.limit || 20);
        if (!bounds) {
            return response;
        }

        return {
            ...response,
            message: response.status === 'failed' ? response.message : `Found ${results.length} hotels in this map area`,
            appliedFilters: { ...response.appliedFilters, filteredResults: results.length, bounds } as InitiateResultResponse['appliedFilters'],
        };
    }

    /**
     * Validates map bounds: sw must be south-west of ne, and each side at most MAX_BOUNDS_SIDE_KM.
     * Returns null when no bounds were sent.
     */
    private parseBounds(rawBounds: MapBoundsDto | undefined, field: string): MapBounds | null {
        if (!rawBounds) {
            return null;
        }
        const bounds: MapBounds = {
            ne: { lat: Number(rawBounds.ne?.lat), lng: Number(rawBounds.ne?.lng) },
            sw: { lat: Number(rawBounds.sw?.lat), lng: Number(rawBounds.sw?.lng) },
        };
        const values = [bounds.ne.lat, bounds.ne.lng, bounds.sw.lat, bounds.sw.lng];
        if (!values.every(Number.isFinite)) {
            throw new BadRequestException({ success: false, message: `${field} must have numeric ne.lat, ne.lng, sw.lat and sw.lng` });
        }
        if (bounds.sw.lat >= bounds.ne.lat || bounds.sw.lng >= bounds.ne.lng) {
            throw new BadRequestException({ success: false, message: `${field}: sw must be the bottom-left and ne the top-right corner (sw.lat < ne.lat and sw.lng < ne.lng)` });
        }

        const midLat = (bounds.ne.lat + bounds.sw.lat) / 2;
        const heightKm = (bounds.ne.lat - bounds.sw.lat) * SearchV2Service.KM_PER_DEGREE;
        const widthKm = (bounds.ne.lng - bounds.sw.lng) * SearchV2Service.KM_PER_DEGREE * Math.cos((midLat * Math.PI) / 180);
        const max = SearchV2Service.MAX_BOUNDS_SIDE_KM;
        if (heightKm > max || widthKm > max) {
            throw new BadRequestException({
                success: false,
                message: `Map area too large (${Math.round(widthKm)} x ${Math.round(heightKm)} km). Maximum is ${max} x ${max} km, please zoom in.`,
            });
        }
        return bounds;
    }

    private isInside(bounds: MapBounds, lat: number, lng: number): boolean {
        return (
            Number.isFinite(lat) &&
            Number.isFinite(lng) &&
            !(lat === 0 && lng === 0) &&
            lat >= bounds.sw.lat &&
            lat <= bounds.ne.lat &&
            lng >= bounds.sw.lng &&
            lng <= bounds.ne.lng
        );
    }

    private boundsCenter(bounds: MapBounds): { lat: number; lng: number } {
        return { lat: (bounds.ne.lat + bounds.sw.lat) / 2, lng: (bounds.ne.lng + bounds.sw.lng) / 2 };
    }

    /**
     * Complete filtered + sorted (+ star mix) result list of a search, read through SearchService.searchFiltration
     */
    private async getAllResults(searchReqId: string, apiEnvironment: any, filters: any, sort: any, headers: Headers): Promise<HotelResult[]> {
        const fullResponse = await this.searchService.searchFiltration(
            {
                searchReqId,
                apiEnvironment,
                filters,
                sort: { by: sort?.by, order: sort?.order },
                pagination: { page: 1, limit: SearchV2Service.ALL_RESULTS_LIMIT },
            } as HotelSearchFiltrationDto,
            headers,
        );
        return fullResponse?.results ?? [];
    }

    /**
     * Moves the pinned hotels to the front of the list and returns the requested page of it.
     * Totals do not change: pinned hotels are already part of the list (or filtered out like any other hotel).
     */
    private withPinnedPage(baseResponse: InitiateResultResponse, allResults: HotelResult[], pinnedCodes: string[], requestedPage: number, limit: number): InitiateResultResponse {
        const pinned = pinnedCodes.map((code) => allResults.find((hotel) => String(hotel.hotelId) === code)).filter((hotel): hotel is HotelResult => Boolean(hotel));
        const ordered = [...pinned, ...allResults.filter((hotel) => !pinned.includes(hotel))];

        const pageLimit = Number(limit) > 0 ? Number(limit) : 10;
        const totalPages = Math.ceil(ordered.length / pageLimit) || 1;
        const page = Math.max(1, Math.min(Number(requestedPage) || 1, totalPages));
        const startIndex = (page - 1) * pageLimit;

        return {
            ...baseResponse,
            pagination: {
                ...baseResponse.pagination,
                page,
                limit: pageLimit,
                totalPages,
                totalFilteredResults: ordered.length,
            },
            results: ordered.slice(startIndex, startIndex + pageLimit),
        };
    }

    private async getPinnedCodes(searchReqId: string): Promise<string[]> {
        const pinned = await this.cache.get<string[]>(this.pinnedKey(searchReqId));
        return Array.isArray(pinned) ? pinned : [];
    }

    private pinnedKey(searchReqId: string): string {
        return `HOTEL_V2_PINNED-${searchReqId}`;
    }
}
