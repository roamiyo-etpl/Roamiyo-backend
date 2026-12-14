import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { HotelCityPickEntity } from './entities/hotel-city-pick.entity';

/** Cities users of one country picked often enough (>= MIN_PICKS) to be ranked first: cityKey -> picks */
export interface CityPicks {
    cities: Map<string, number>;
    /* changes when the top group changes; part of the autocomplete cache key */
    version: string;
}

const NO_PICKS: CityPicks = { cities: new Map(), version: '0' };

/**
 * City pick counters for the v2 autocomplete. The DB is read once per user country every REFRESH_MS
 * and kept in memory, never per request.
 */
@Injectable()
export class HotelCityPickV2Service {
    private readonly logger = new Logger(HotelCityPickV2Service.name);

    private static readonly REFRESH_MS = 5 * 60 * 1000;

    /* A city needs this many picks from a country to join the top group (env HOTEL_CITY_MIN_PICKS) */
    static get minPicks(): number {
        const value = Number(process.env.HOTEL_CITY_MIN_PICKS);
        return Number.isInteger(value) && value > 0 ? value : 10;
    }

    private readonly snapshots = new Map<string, { loadedAt: number; picks: CityPicks }>();
    private readonly loading = new Map<string, Promise<CityPicks>>();

    constructor(
        @InjectRepository(HotelCityPickEntity)
        private readonly pickRepo: Repository<HotelCityPickEntity>,
    ) {}

    async record(cityKey: string, userCountry: string): Promise<void> {
        await this.pickRepo.query(
            `INSERT INTO hotel_city_picks (city_key, user_country, pick_count, updated_at)
             VALUES ($1, $2, 1, NOW())
             ON CONFLICT (city_key, user_country)
             DO UPDATE SET pick_count = hotel_city_picks.pick_count + 1, updated_at = NOW()`,
            [cityKey, userCountry],
        );
    }

    async getPicks(userCountry: string | null): Promise<CityPicks> {
        if (!userCountry) {
            return NO_PICKS;
        }
        const snapshot = this.snapshots.get(userCountry);
        if (snapshot && Date.now() - snapshot.loadedAt < HotelCityPickV2Service.REFRESH_MS) {
            return snapshot.picks;
        }

        let load = this.loading.get(userCountry);
        if (!load) {
            load = this.load(userCountry).finally(() => this.loading.delete(userCountry));
            this.loading.set(userCountry, load);
        }
        // Stale counters are fine while the new ones load
        return snapshot ? snapshot.picks : load;
    }

    private async load(userCountry: string): Promise<CityPicks> {
        try {
            const rows: { city_key: string; pick_count: number }[] = await this.pickRepo.query(
                `SELECT city_key, pick_count FROM hotel_city_picks WHERE user_country = $1 AND pick_count >= $2`,
                [userCountry, HotelCityPickV2Service.minPicks],
            );
            const cities = new Map(rows.map((row) => [row.city_key, Number(row.pick_count)] as [string, number]));
            const picks: CityPicks = { cities, version: this.versionOf(cities) };
            this.snapshots.set(userCountry, { loadedAt: Date.now(), picks });
            return picks;
        } catch (error) {
            // Counters are only a ranking boost: keep the old ones (or none) and retry after the next interval
            this.logger.error(`[HOTEL-CITY-PICKS-V2] loading counters for ${userCountry} failed`, error);
            const previous = this.snapshots.get(userCountry)?.picks ?? NO_PICKS;
            this.snapshots.set(userCountry, { loadedAt: Date.now(), picks: previous });
            return previous;
        }
    }

    private versionOf(cities: Map<string, number>): string {
        if (cities.size === 0) {
            return '0';
        }
        const entries = [...cities].map(([key, count]) => `${key}:${count}`).sort();
        return createHash('md5').update(entries.join('|')).digest('hex').slice(0, 10);
    }
}
