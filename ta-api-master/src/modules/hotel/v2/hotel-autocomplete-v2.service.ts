import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import Axios from 'axios';
import { Cacheable } from 'cacheable';
import { TboHotelListEntity } from 'src/modules/dump/hotel/entities/tbo-hotel-list.entity';
import { HotelCityGeoEntity } from './entities/hotel-city-geo.entity';
import { HotelAutocompleteV2Dto } from './dtos/hotel-autocomplete-v2.dto';
import { HotelAutocompleteSelectedV2Dto } from './dtos/hotel-autocomplete-selected-v2.dto';
import { CityPicks, HotelCityPickV2Service } from './hotel-city-pick-v2.service';
import { AutocompleteGeoLocation, CitySuggestion, HotelAutocompleteV2Response, HotelSuggestion } from './interfaces/hotel-autocomplete-v2.interface';
import { CityQuery, detectCityQuery } from './utils/hotel-city-query.util';

/* Only hotels of this country, or of every other country */
type HotelCountryFilter = { country?: string; exceptCountry?: string };

const HOTEL_COLUMNS = 'tbo_hotel_id, hotel_name, address_line1, address_line2, city_name, country_code, country_name, star_rating, latitude, longitude';

interface CityIndexEntry {
    normName: string;
    cityName: string;
    countryCode: string;
    countryName: string;
    cityCodes: string[];
    hotelCount: number;
}

/**
 * v2 hotel autocomplete: cities and hotels from tbo_hotel_list.
 * City coordinates come from Google Geocoding once per city and are saved in hotel_city_geo.
 */
@Injectable()
export class HotelAutocompleteV2Service implements OnModuleInit {
    private readonly logger = new Logger(HotelAutocompleteV2Service.name);

    private static readonly MAX_CITIES = 10;
    private static readonly MAX_HOTELS = 20;
    private static readonly CITY_INDEX_TTL_MS = 24 * 60 * 60 * 1000;
    private static readonly CITY_INDEX_MAX_WAIT_MS = 3000;
    private static readonly HOTEL_QUERY_TIMEOUT_MS = 8000;
    /* First (single query) attempt of the hotel lookup; slower than this -> very common word -> walk the star ratings instead */
    private static readonly HOTEL_FAST_QUERY_MS = 1500;
    /* null = hotels without a rating, last */
    private static readonly STAR_TIERS: (number | null)[] = [5, 4, 3, 2, 1, 0, null];
    private static readonly QUERY_CACHE_TTL = '6h';
    private static readonly GEOCODE_RETRY_AFTER_MS = 60 * 60 * 1000;
    private static readonly GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';

    /* All cities that have hotels, built from tbo_hotel_list (one slow aggregate query, kept in memory) */
    private cityIndex: CityIndexEntry[] = [];
    private cityIndexBuiltAt = 0;
    private cityIndexBuild: Promise<CityIndexEntry[]> | null = null;

    /* geoKey -> time of last failed Google call, so a failing city is not retried on every keystroke */
    private readonly failedGeocodes = new Map<string, number>();
    private readonly queryCache = new Cacheable();

    constructor(
        @InjectRepository(TboHotelListEntity)
        private readonly hotelListRepo: Repository<TboHotelListEntity>,
        @InjectRepository(HotelCityGeoEntity)
        private readonly cityGeoRepo: Repository<HotelCityGeoEntity>,
        private readonly cityPicks: HotelCityPickV2Service,
    ) {}

    onModuleInit(): void {
        // Warm up the city index in the background so the first user does not wait for it
        this.getCityIndex().catch((error) => this.logger.error('[HOTEL-AUTOCOMPLETE-V2] city index warm-up failed', error));
    }

    async autocomplete(dto: HotelAutocompleteV2Dto): Promise<HotelAutocompleteV2Response> {
        const query = this.normalize(dto.query);
        if (query.length < 3) {
            throw new BadRequestException('query must be at least 3 characters long');
        }
        const countryCode = dto.countryCode || null;
        const market = dto.user_location || null;

        // Cities users of this market picked most are ranked first. The counters' version is part of the cache key
        const picks = await this.cityPicks.getPicks(market);

        const cacheKey = `HOTEL_AUTOCOMPLETE_V2-${countryCode ?? 'ALL'}-${market ?? 'ANY'}-${picks.version}-${query}`;
        const cached = await this.queryCache.get<HotelAutocompleteV2Response>(cacheKey);
        if (cached) {
            return cached;
        }

        const startedAt = Date.now();
        // Checked before the lookups: if the index finishes while they run, this response may still have no cities and must not be cached
        const cityIndexReady = this.cityIndex.length > 0;
        // "taj bangalore": hotel name + city in one text. Only the in-memory city index is used, so this adds no wait
        const cityQuery = detectCityQuery(query, this.cityIndex, countryCode, market);
        const [cities, nameHotels, cityHotels] = await Promise.all([
            this.findCities(query, countryCode, market, picks),
            this.findHotels(query, countryCode, market),
            cityQuery ? this.findHotelsInCity(cityQuery) : Promise.resolve([] as HotelSuggestion[]),
        ]);
        // Hotels of that city first, then the usual name matches (without duplicates). No city in the text -> unchanged
        const hotels = cityHotels.length > 0 ? this.mergeHotels(cityHotels, nameHotels) : nameHotels;
        console.log(
            `[HOTEL-AUTOCOMPLETE-V2] query="${query}" country=${countryCode ?? 'ALL'} user_location=${market ?? 'ANY'} -> ${cities.length} cities, ${hotels.length} hotels in ${((Date.now() - startedAt) / 1000).toFixed(3)}s` +
                (cityQuery ? ` (city "${cityQuery.cityText}" + name "${cityQuery.nameWords.join(' ')}": ${cityHotels.length} hotels)` : ''),
        );

        const response: HotelAutocompleteV2Response = {
            success: true,
            message: 'Hotel autocomplete suggestions retrieved successfully',
            query: dto.query,
            data: { cities, hotels },
            totalCount: cities.length + hotels.length,
        };

        // Not cached while the city index is still building (that response has no cities)
        if (cityIndexReady) {
            await this.queryCache.set(cacheKey, response, HotelAutocompleteV2Service.QUERY_CACHE_TTL);
        }
        return response;
    }

    /**
     * The user picked a city suggestion: +1 for it in the user's country. Unknown cities are rejected.
     */
    async recordSelection(dto: HotelAutocompleteSelectedV2Dto): Promise<void> {
        const cityKey = this.geoKey({ countryCode: dto.countryCode, normName: this.normalize(dto.cityName) });
        const index = await this.getCityIndex();
        if (!index.some((city) => this.geoKey(city) === cityKey)) {
            throw new BadRequestException('Unknown city');
        }
        await this.cityPicks.record(cityKey, dto.user_location);
    }

    /**
     * Cities whose name (or a word in it) starts with the query: "del" -> Delhi, New Delhi; not Adelaide
     */
    private async findCities(query: string, countryCode: string | null, market: string | null, picks: CityPicks): Promise<CitySuggestion[]> {
        let index: CityIndexEntry[];
        try {
            // Right after startup the index may still be building: don't hold the user for it, return hotels only
            let waitTimer: NodeJS.Timeout | undefined;
            index = await Promise.race([
                this.getCityIndex(),
                new Promise<CityIndexEntry[]>((resolve) => {
                    waitTimer = setTimeout(() => resolve([]), HotelAutocompleteV2Service.CITY_INDEX_MAX_WAIT_MS);
                }),
            ]).finally(() => clearTimeout(waitTimer));
        } catch (error) {
            this.logger.error('[HOTEL-AUTOCOMPLETE-V2] city index not available', error);
            return [];
        }

        // Score inside a group: bigger cities first, boosted when the name starts with the query
        // ("del" alone -> New Delhi before Del, US)
        const score = (city: CityIndexEntry): number => Math.log(1 + city.hotelCount) + (city.normName.startsWith(query) ? 2 : 0) + (city.normName === query ? 1 : 0);

        // Order: 1) cities users of this market picked at least MIN_PICKS times (more picks first),
        // 2) other cities of the market country ("ban" + IN -> Bangalore, Banjar before Bangkok), 3) the rest. Each group by score
        const candidates = index
            .filter((city) => (!countryCode || city.countryCode === countryCode) && (city.normName.startsWith(query) || city.normName.includes(` ${query}`)))
            .map((city) => ({ city, picked: picks.cities.get(this.geoKey(city)) ?? 0, inMarket: market && city.countryCode === market ? 1 : 0, score: score(city) }))
            .sort((a, b) => b.picked - a.picked || b.inMarket - a.inMarket || b.score - a.score)
            .map(({ city }) => city);

        // TBO has name variants of the same city ("Mumbai/Bombay", "Mumbai Maharashtra"): fold them into the bigger city
        const matches: CityIndexEntry[] = [];
        for (const city of candidates) {
            const parent = matches.find((picked) => picked.countryCode === city.countryCode && this.isNameVariant(city.normName, picked.normName));
            if (parent) {
                parent.hotelCount += city.hotelCount;
                parent.cityCodes = [...new Set([...parent.cityCodes, ...city.cityCodes])];
                continue;
            }
            if (matches.length < HotelAutocompleteV2Service.MAX_CITIES) {
                matches.push({ ...city, cityCodes: [...city.cityCodes] });
            }
        }

        if (matches.length === 0) {
            return [];
        }

        const geoByKey = await this.resolveCityGeo(matches);

        return matches
            .map((city): CitySuggestion | null => {
                const geoLocation = geoByKey.get(this.geoKey(city));
                if (!geoLocation) {
                    return null; // Without coordinates the city cannot be searched
                }
                return {
                    type: 'city',
                    cityName: city.cityName,
                    countryCode: city.countryCode,
                    countryName: city.countryName,
                    cityCodes: city.cityCodes,
                    hotelCount: city.hotelCount,
                    geoLocation,
                };
            })
            .filter((city): city is CitySuggestion => city !== null);
    }

    /**
     * Hotels whose name (or a word in it) starts with the query: "leela palace" -> The Leela Palace New Delhi, Bengaluru, ...
     */
    private async findHotels(query: string, countryCode: string | null, market: string | null): Promise<HotelSuggestion[]> {
        const escaped = query.replace(/[\\%_]/g, '\\$&');
        const patterns: [string, string] = [`${escaped}%`, `% ${escaped}%`];
        const max = HotelAutocompleteV2Service.MAX_HOTELS;

        // Hotels of the user's country come first. Asking for them alone is much cheaper than ranking every match in the
        // world ("the" matches ~78,000 hotels, ~7 s; only in India ~60 ms), and for a common word they already fill the list.
        if (market && (!countryCode || countryCode === market)) {
            const own = await this.queryHotels(patterns, { country: market }, max);
            if (own.length >= max || countryCode) {
                return own;
            }
            // Fewer than MAX in the user's country: fill up with the best of the other countries
            return [...own, ...(await this.queryHotels(patterns, { exceptCountry: market }, max - own.length))];
        }
        return this.queryHotels(patterns, countryCode ? { country: countryCode } : {}, max);
    }

    /**
     * One hotel-name lookup, best first: name starts with the query, then higher star rating, then name.
     * Optional country filter: only that country, or everything except it.
     */
    private async queryHotels(patterns: [string, string], filter: HotelCountryFilter, limit: number): Promise<HotelSuggestion[]> {
        const [prefixPattern, wordPattern] = patterns;
        const params: (string | number)[] = [prefixPattern, wordPattern];
        const countryFilter = this.countryFilterSql(filter, params);
        params.push(limit);

        try {
            // Normal words: one query ranks every match. Fast budget: a very common word has tens of thousands of matches
            const rows = await this.runHotelQuery(
                `SELECT ${HOTEL_COLUMNS}
                 FROM tbo_hotel_list
                 WHERE (hotel_name ILIKE $1 OR hotel_name ILIKE $2) ${countryFilter}
                 ORDER BY CASE WHEN hotel_name ILIKE $1 THEN 0 ELSE 1 END, star_rating DESC NULLS LAST, hotel_name ASC
                 LIMIT $${params.length}`,
                params,
                HotelAutocompleteV2Service.HOTEL_FAST_QUERY_MS,
            );
            return rows.map((row) => this.toHotelSuggestion(row));
        } catch (error) {
            if (this.isQueryTimeout(error)) {
                return this.queryHotelsByRating(patterns, filter, limit);
            }
            this.logger.error('[HOTEL-AUTOCOMPLETE-V2] hotel lookup failed', error);
            return [];
        }
    }

    /**
     * Same result as queryHotels for a very common word ("the", "hotel"), without ranking every match:
     * best rating first (5 stars, then 4 ...) and stop as soon as `limit` hotels are found.
     * Order stays: names that start with the query first, then names that only have a word starting with it; each by rating, then name.
     * Uses idx_tbo_hotel_list_star_rating.
     */
    private async queryHotelsByRating([prefixPattern, wordPattern]: [string, string], filter: HotelCountryFilter, limit: number): Promise<HotelSuggestion[]> {
        const startedAt = Date.now();
        const found: HotelSuggestion[] = [];
        const phases = [
            { pattern: prefixPattern, notPattern: null as string | null },
            { pattern: wordPattern, notPattern: prefixPattern },
        ];

        try {
            for (const phase of phases) {
                for (const stars of HotelAutocompleteV2Service.STAR_TIERS) {
                    const remaining = limit - found.length;
                    const timeLeft = HotelAutocompleteV2Service.HOTEL_QUERY_TIMEOUT_MS - (Date.now() - startedAt);
                    if (remaining <= 0) {
                        return found;
                    }
                    if (timeLeft < 300) {
                        this.logger.warn(`[HOTEL-AUTOCOMPLETE-V2] hotel lookup by rating ran out of time, returning ${found.length} hotel(s)`);
                        return found;
                    }

                    const params: (string | number)[] = [phase.pattern];
                    let notClause = '';
                    if (phase.notPattern) {
                        params.push(phase.notPattern);
                        notClause = `AND hotel_name NOT ILIKE $${params.length}`;
                    }
                    const countryFilter = this.countryFilterSql(filter, params);
                    params.push(remaining);
                    const starClause = stars === null ? 'star_rating IS NULL' : `star_rating = ${stars}`;

                    const rows = await this.runHotelQuery(
                        `SELECT ${HOTEL_COLUMNS}
                         FROM tbo_hotel_list
                         WHERE hotel_name ILIKE $1 ${notClause} ${countryFilter} AND ${starClause}
                         ORDER BY hotel_name ASC
                         LIMIT $${params.length}`,
                        params,
                        timeLeft,
                    );
                    found.push(...rows.map((row) => this.toHotelSuggestion(row)));
                }
            }
        } catch (error) {
            // Whatever was found so far is still a valid (shorter) list
            this.logger.error(`[HOTEL-AUTOCOMPLETE-V2] hotel lookup by rating failed after ${found.length} hotel(s)`, error);
        }
        return found;
    }

    private countryFilterSql(filter: HotelCountryFilter, params: (string | number)[]): string {
        if (filter.country) {
            params.push(filter.country);
            return `AND country_code = $${params.length}`;
        }
        if (filter.exceptCountry) {
            params.push(filter.exceptCountry);
            return `AND country_code IS DISTINCT FROM $${params.length}`;
        }
        return '';
    }

    /* statement_timeout makes Postgres itself cancel a slow lookup instead of piling up */
    private async runHotelQuery(sql: string, params: (string | number)[], timeoutMs: number): Promise<any[]> {
        return this.hotelListRepo.manager.transaction(async (manager) => {
            await manager.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
            return manager.query(sql, params);
        });
    }

    /* 57014 = query_canceled (statement_timeout) */
    private isQueryTimeout(error: any): boolean {
        return error?.code === '57014' || error?.driverError?.code === '57014';
    }

    /**
     * "taj bangalore" -> hotels in Bengaluru (all TBO spellings, by city code) with a name word starting with "taj", best rated first
     */
    private async findHotelsInCity(cityQuery: CityQuery): Promise<HotelSuggestion[]> {
        const params: (string | number | string[])[] = [cityQuery.cityCodes, cityQuery.countryCode];
        const nameConditions = cityQuery.nameWords.map((word) => {
            const escaped = word.replace(/[\\%_]/g, '\\$&');
            params.push(`${escaped}%`, `% ${escaped}%`);
            return `(hotel_name ILIKE $${params.length - 1} OR hotel_name ILIKE $${params.length})`;
        });
        params.push(HotelAutocompleteV2Service.MAX_HOTELS);

        try {
            const rows: any[] = await this.hotelListRepo.manager.transaction(async (manager) => {
                await manager.query(`SET LOCAL statement_timeout = ${HotelAutocompleteV2Service.HOTEL_QUERY_TIMEOUT_MS}`);
                return manager.query(
                    `SELECT tbo_hotel_id, hotel_name, address_line1, address_line2, city_name, country_code, country_name, star_rating, latitude, longitude
                     FROM tbo_hotel_list
                     WHERE city_id = ANY($1) AND country_code = $2 AND ${nameConditions.join(' AND ')}
                     ORDER BY CASE WHEN hotel_name ILIKE $3 THEN 0 ELSE 1 END, star_rating DESC NULLS LAST, hotel_name ASC
                     LIMIT $${params.length}`,
                    params,
                );
            });
            return rows.map((row) => this.toHotelSuggestion(row));
        } catch (error) {
            this.logger.error('[HOTEL-AUTOCOMPLETE-V2] hotel lookup by city failed', error);
            return [];
        }
    }

    /** City hotels first, then name matches not already listed, at most MAX_HOTELS */
    private mergeHotels(first: HotelSuggestion[], second: HotelSuggestion[]): HotelSuggestion[] {
        const seen = new Set(first.map((hotel) => hotel.hotelCode));
        return [...first, ...second.filter((hotel) => !seen.has(hotel.hotelCode))].slice(0, HotelAutocompleteV2Service.MAX_HOTELS);
    }

    private toHotelSuggestion(row: any): HotelSuggestion {
        return {
            type: 'hotel',
            hotelCode: row.tbo_hotel_id,
            hotelName: row.hotel_name ?? '',
            cityName: row.city_name ?? '',
            countryCode: row.country_code ?? '',
            countryName: row.country_name ?? '',
            starRating: Number(row.star_rating) || 0,
            address: [row.address_line1, row.address_line2].filter(Boolean).join(', '),
            geoLocation: this.toGeo(row.latitude, row.longitude),
        };
    }

    /**
     * Coordinates for the given cities: saved ones from hotel_city_geo, missing ones from Google (then saved),
     * and if Google is not available the median of the city's hotel coordinates (not saved)
     */
    private async resolveCityGeo(cities: CityIndexEntry[]): Promise<Map<string, AutocompleteGeoLocation>> {
        const geoByKey = new Map<string, AutocompleteGeoLocation>();
        const keys = cities.map((city) => this.geoKey(city));

        try {
            const saved = await this.cityGeoRepo.find({ where: { geoKey: In(keys) } });
            saved.forEach((row) => geoByKey.set(row.geoKey, { latitude: row.latitude, longitude: row.longitude }));
        } catch (error) {
            this.logger.error('[HOTEL-AUTOCOMPLETE-V2] reading hotel_city_geo failed', error);
        }

        const missing = cities.filter((city) => !geoByKey.has(this.geoKey(city)));
        if (missing.length === 0) {
            return geoByKey;
        }

        const geocoded = await Promise.all(missing.map(async (city) => ({ city, result: await this.geocodeCity(city) })));
        const toSave: Partial<HotelCityGeoEntity>[] = [];
        for (const { city, result } of geocoded) {
            if (!result) continue;
            geoByKey.set(this.geoKey(city), { latitude: result.latitude, longitude: result.longitude });
            toSave.push({
                geoKey: this.geoKey(city),
                cityName: city.cityName,
                countryCode: city.countryCode,
                latitude: result.latitude,
                longitude: result.longitude,
                formattedAddress: result.formattedAddress,
            });
        }

        if (toSave.length > 0) {
            try {
                await this.cityGeoRepo.upsert(toSave, ['geoKey']);
            } catch (error) {
                this.logger.error('[HOTEL-AUTOCOMPLETE-V2] saving hotel_city_geo failed', error);
            }
        }

        const stillMissing = missing.filter((city) => !geoByKey.has(this.geoKey(city)));
        if (stillMissing.length > 0) {
            const fallback = await this.medianHotelGeo(stillMissing);
            fallback.forEach((geo, key) => geoByKey.set(key, geo));
        }

        return geoByKey;
    }

    /**
     * Median hotel coordinates per city (from its biggest TBO city code), via the city_id index
     */
    private async medianHotelGeo(cities: CityIndexEntry[]): Promise<Map<string, AutocompleteGeoLocation>> {
        const geoByKey = new Map<string, AutocompleteGeoLocation>();
        const cityCodes = [...new Set(cities.flatMap((city) => city.cityCodes))];
        if (cityCodes.length === 0) {
            return geoByKey;
        }

        try {
            const rows: any[] = await this.hotelListRepo.query(
                `SELECT city_id,
                        COUNT(*)::int AS hotel_count,
                        PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY latitude) AS median_lat,
                        PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY longitude) AS median_lng
                 FROM tbo_hotel_list
                 WHERE city_id = ANY($1)
                   AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 AND NOT (latitude = 0 AND longitude = 0)
                 GROUP BY city_id`,
                [cityCodes],
            );
            const byCode = new Map(rows.map((row) => [String(row.city_id), row]));

            for (const city of cities) {
                const best = city.cityCodes
                    .map((code) => byCode.get(code))
                    .filter(Boolean)
                    .sort((a, b) => b.hotel_count - a.hotel_count)[0];
                const geo = best ? this.toGeo(best.median_lat, best.median_lng) : null;
                if (geo) {
                    geoByKey.set(this.geoKey(city), geo);
                }
            }
        } catch (error) {
            this.logger.error('[HOTEL-AUTOCOMPLETE-V2] hotel coordinate fallback failed', error);
        }

        return geoByKey;
    }

    private async geocodeCity(city: CityIndexEntry): Promise<(AutocompleteGeoLocation & { formattedAddress: string | null }) | null> {
        const apiKey = process.env.GOOGLE_MAPS_API_KEY?.trim();
        if (!apiKey) {
            this.logger.warn('[HOTEL-AUTOCOMPLETE-V2] GOOGLE_MAPS_API_KEY is not set, using hotel coordinates for city suggestions');
            return null;
        }

        const key = this.geoKey(city);
        const failedAt = this.failedGeocodes.get(key);
        if (failedAt && Date.now() - failedAt < HotelAutocompleteV2Service.GEOCODE_RETRY_AFTER_MS) {
            return null;
        }

        const address = `${city.cityName}, ${city.countryName || city.countryCode}`;
        try {
            const { data } = await Axios.get(HotelAutocompleteV2Service.GEOCODE_URL, {
                params: { address, components: `country:${city.countryCode}`, key: apiKey },
                timeout: 5000,
            });

            const result = data?.status === 'OK' ? data.results?.[0] : null;
            const geo = this.toGeo(result?.geometry?.location?.lat, result?.geometry?.location?.lng);
            if (!geo) {
                this.failedGeocodes.set(key, Date.now());
                this.logger.warn(`[HOTEL-AUTOCOMPLETE-V2] Google geocode "${address}" returned ${data?.status}${data?.error_message ? `: ${data.error_message}` : ''}`);
                return null;
            }

            this.failedGeocodes.delete(key);
            console.log(`[HOTEL-AUTOCOMPLETE-V2] Google geocode "${address}" -> ${geo.latitude},${geo.longitude}`);
            return { ...geo, formattedAddress: result.formatted_address ?? null };
        } catch (error) {
            this.failedGeocodes.set(key, Date.now());
            this.logger.warn(`[HOTEL-AUTOCOMPLETE-V2] Google geocode "${address}" failed: ${error?.message}`);
            return null;
        }
    }

    private async getCityIndex(): Promise<CityIndexEntry[]> {
        const isFresh = this.cityIndex.length > 0 && Date.now() - this.cityIndexBuiltAt < HotelAutocompleteV2Service.CITY_INDEX_TTL_MS;
        if (isFresh) {
            return this.cityIndex;
        }

        if (!this.cityIndexBuild) {
            this.cityIndexBuild = this.buildCityIndex()
                .then((index) => {
                    this.cityIndex = index;
                    this.cityIndexBuiltAt = Date.now();
                    return index;
                })
                .finally(() => {
                    this.cityIndexBuild = null;
                });
        }

        // A stale index is still served while the new one is being built
        return this.cityIndex.length > 0 ? this.cityIndex : this.cityIndexBuild;
    }

    private async buildCityIndex(): Promise<CityIndexEntry[]> {
        const startedAt = Date.now();
        // Plain hash aggregate (no sorting aggregates) so the one full scan of tbo_hotel_list stays light
        const rows: any[] = await this.hotelListRepo.query(
            `SELECT LOWER(TRIM(city_name)) AS norm_name,
                    country_code,
                    city_id,
                    MIN(TRIM(city_name)) AS city_name,
                    MAX(country_name) AS country_name,
                    COUNT(*)::int AS hotel_count
             FROM tbo_hotel_list
             WHERE city_name IS NOT NULL AND TRIM(city_name) <> '' AND country_code IS NOT NULL
             GROUP BY LOWER(TRIM(city_name)), country_code, city_id`,
        );

        // One entry per city name + country; the display name comes from its biggest TBO city code
        const byKey = new Map<string, CityIndexEntry & { topCount: number }>();
        for (const row of rows) {
            const normName = this.normalize(row.norm_name);
            const key = `${row.country_code}|${normName}`;
            const hotelCount = Number(row.hotel_count) || 0;
            let entry = byKey.get(key);
            if (!entry) {
                entry = { normName, cityName: row.city_name, countryCode: row.country_code, countryName: row.country_name ?? '', cityCodes: [], hotelCount: 0, topCount: 0 };
                byKey.set(key, entry);
            }
            entry.hotelCount += hotelCount;
            if (row.city_id) entry.cityCodes.push(String(row.city_id));
            if (hotelCount > entry.topCount) {
                entry.topCount = hotelCount;
                entry.cityName = row.city_name;
                entry.countryName = row.country_name ?? entry.countryName;
            }
        }
        const index: CityIndexEntry[] = [...byKey.values()].map(({ topCount, ...city }) => city);

        console.log(`[HOTEL-AUTOCOMPLETE-V2] city index built: ${index.length} cities in ${((Date.now() - startedAt) / 1000).toFixed(3)}s`);
        return index;
    }

    /* "mumbai/bombay" and "mumbai maharashtra" are variants of "mumbai"; "new delhi" is not a variant of "delhi" */
    private isNameVariant(name: string, baseName: string): boolean {
        return name.length > baseName.length && name.startsWith(baseName) && !/[a-z0-9]/.test(name.charAt(baseName.length));
    }

    private geoKey(city: Pick<CityIndexEntry, 'countryCode' | 'normName'>): string {
        return `${city.countryCode}|${city.normName}`;
    }

    private normalize(value: string): string {
        return String(value ?? '')
            .trim()
            .toLowerCase()
            .replace(/\s+/g, ' ');
    }

    private toGeo(latitude: unknown, longitude: unknown): AutocompleteGeoLocation | null {
        const lat = Number(latitude);
        const lng = Number(longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
            return null;
        }
        return { latitude: lat, longitude: lng };
    }
}
