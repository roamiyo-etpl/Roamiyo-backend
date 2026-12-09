import { CityQueryIndexEntry, detectCityQuery } from './hotel-city-query.util';

// Shaped like the autocomplete city index built from tbo_hotel_list (one entry per city name + country)
const index: CityQueryIndexEntry[] = [
    { normName: 'bengaluru', countryCode: 'IN', cityCodes: ['111124', '348599'], hotelCount: 2222 },
    { normName: 'bangalore', countryCode: 'IN', cityCodes: ['111124'], hotelCount: 569 },
    { normName: 'new delhi', countryCode: 'IN', cityCodes: ['130443', '130205'], hotelCount: 3100 },
    { normName: 'delhi', countryCode: 'IN', cityCodes: ['130443'], hotelCount: 222 },
    { normName: 'mumbai', countryCode: 'IN', cityCodes: ['144306'], hotelCount: 1594 },
    { normName: 'bombay/ mumbai', countryCode: 'IN', cityCodes: ['144306'], hotelCount: 190 },
    { normName: 'navi mumbai', countryCode: 'IN', cityCodes: ['128734'], hotelCount: 220 },
    { normName: 'goa', countryCode: 'IN', cityCodes: ['115936'], hotelCount: 900 },
    { normName: 'hyderabad', countryCode: 'IN', cityCodes: ['119398'], hotelCount: 1200 },
    { normName: 'hyderabad', countryCode: 'PK', cityCodes: ['900001'], hotelCount: 40 },
    // Tiny TBO "city" that is also a normal word: must not be taken as a city
    { normName: 'palace', countryCode: 'IN', cityCodes: ['999999'], hotelCount: 3 },
];

describe('detectCityQuery', () => {
    it('finds the city at the end: "taj bangalore"', () => {
        expect(detectCityQuery('taj bangalore', index, null, null)).toEqual({
            nameWords: ['taj'],
            cityCodes: ['111124'],
            countryCode: 'IN',
            cityText: 'bangalore',
        });
    });

    it('drops filler words: "taj hotel bengaluru" and "taj hotels in bengaluru"', () => {
        expect(detectCityQuery('taj hotel bengaluru', index, null, null)?.nameWords).toEqual(['taj']);
        expect(detectCityQuery('taj hotels in bengaluru', index, null, null)?.nameWords).toEqual(['taj']);
        expect(detectCityQuery('taj hotel bengaluru', index, null, null)?.cityCodes).toEqual(['111124', '348599']);
    });

    it('finds the city at the start: "bangalore taj"', () => {
        expect(detectCityQuery('bangalore taj', index, null, null)?.nameWords).toEqual(['taj']);
    });

    it('prefers the longer city name: "taj new delhi", "oyo navi mumbai"', () => {
        expect(detectCityQuery('taj new delhi', index, null, null)).toMatchObject({ nameWords: ['taj'], cityText: 'new delhi', cityCodes: ['130443', '130205'] });
        expect(detectCityQuery('oyo navi mumbai', index, null, null)).toMatchObject({ nameWords: ['oyo'], cityCodes: ['128734'] });
    });

    it('matches one part of a combined TBO name: "taj bombay" -> "bombay/ mumbai"', () => {
        expect(detectCityQuery('taj bombay', index, null, null)).toMatchObject({ nameWords: ['taj'], cityCodes: ['144306'] });
    });

    it('keeps several name words: "leela palace delhi"', () => {
        expect(detectCityQuery('leela palace delhi', index, null, null)?.nameWords).toEqual(['leela', 'palace']);
    });

    it('same city name in two countries: market first, else the bigger one', () => {
        expect(detectCityQuery('taj hyderabad', index, null, 'PK')?.countryCode).toBe('PK');
        expect(detectCityQuery('taj hyderabad', index, null, null)?.countryCode).toBe('IN');
        expect(detectCityQuery('taj hyderabad', index, 'PK', null)?.cityCodes).toEqual(['900001']);
    });

    it('ignores TBO city code "0" / empty (not a real city)', () => {
        const withZero: CityQueryIndexEntry[] = [{ normName: 'bengaluru', countryCode: 'IN', cityCodes: ['111124', '0', ''], hotelCount: 2222 }];
        expect(detectCityQuery('taj bengaluru', withZero, null, null)?.cityCodes).toEqual(['111124']);
        const onlyZero: CityQueryIndexEntry[] = [{ normName: 'karadah', countryCode: 'IQ', cityCodes: ['0'], hotelCount: 50 }];
        expect(detectCityQuery('taj karadah', onlyZero, null, null)).toBeNull();
    });

    it('returns null when nothing changes (current flow stays as it is)', () => {
        expect(detectCityQuery('taj', index, null, null)).toBeNull(); // one word
        expect(detectCityQuery('bangalore', index, null, null)).toBeNull(); // only a city
        expect(detectCityQuery('hotels in goa', index, null, null)).toBeNull(); // only filler words + city
        expect(detectCityQuery('leela palace', index, null, null)).toBeNull(); // "palace" city is too small
        expect(detectCityQuery('grand hyatt', index, null, null)).toBeNull(); // no city
        expect(detectCityQuery('taj bangalore', [], null, null)).toBeNull(); // city index not built yet
        expect(detectCityQuery('taj goa', index, 'AE', null)).toBeNull(); // countryCode filter excludes the city
    });
});
