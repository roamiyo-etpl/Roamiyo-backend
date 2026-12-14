import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/**
 * How many times users of a country picked a city from the v2 hotel autocomplete.
 * Only anonymous counters are stored: (city, user country) -> number.
 */
@Entity('hotel_city_picks')
export class HotelCityPickEntity {
    /* `${countryCode}|${lower(trim(cityName))}` (same as hotel_city_geo.geo_key), e.g. "IN|bangalore" */
    @PrimaryColumn({ name: 'city_key', type: 'varchar', length: 200 })
    cityKey: string;

    /* ISO 2 letter country of the user who picked the city */
    @PrimaryColumn({ name: 'user_country', type: 'varchar', length: 10 })
    userCountry: string;

    @Column({ name: 'pick_count', type: 'int', default: 0 })
    pickCount: number;

    @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
    updatedAt: Date;
}
