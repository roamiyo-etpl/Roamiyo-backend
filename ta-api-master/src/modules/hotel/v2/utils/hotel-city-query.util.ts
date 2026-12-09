/**
 * "Hotel name + city" in one search text, e.g. "taj bangalore", "taj hotel bengaluru", "bangalore taj".
 * Finds the city at the end (or start) of the text; the rest is the hotel name part.
 */

export interface CityQueryIndexEntry {
    normName: string;
    countryCode: string;
    cityCodes: string[];
    hotelCount: number;
}

export interface CityQuery {
    /** Words the hotel name must contain (each as a word start), e.g. ["taj"] */
    nameWords: string[];
    /** All TBO city codes of the detected city (all spellings: Bengaluru, Bangalore, BANGALORE...) */
    cityCodes: string[];
    countryCode: string;
    /** The city text found in the query, e.g. "bangalore" */
    cityText: string;
}

/* Words that say nothing about the hotel name: "taj hotel in bengaluru" -> name "taj" */
const FILLER_WORDS = new Set(['hotel', 'hotels', 'in', 'near', 'at']);
/* A city must have at least this many hotels, so a rare TBO "city" that is also a normal word is not taken as a city */
export const CITY_QUERY_MIN_HOTELS = 20;
/* Longest city name tried, in words ("navi mumbai", "port blair", "new york city") */
const MAX_CITY_WORDS = 3;

/** City name parts: "bengaluru/bangalore" -> ["bengaluru/bangalore", "bengaluru", "bangalore"]; "bombay/ mumbai" -> [..., "bombay", "mumbai"] */
function cityNameParts(normName: string): string[] {
    const parts = normName
        .split(/[\/,(]/)
        .map((part) => part.replace(/\)/g, '').trim())
        .filter(Boolean);
    return [normName, ...parts];
}

function findCityEntries(
    cityText: string,
    index: CityQueryIndexEntry[],
    countryCode: string | null,
    market: string | null,
): { countryCode: string; cityCodes: string[] } | null {
    const matches = index.filter(
        (city) =>
            (!countryCode || city.countryCode === countryCode) &&
            city.hotelCount >= CITY_QUERY_MIN_HOTELS &&
            cityNameParts(city.normName).includes(cityText),
    );
    if (matches.length === 0) {
        return null;
    }

    // Same city name in several countries: the market country first, else the country with the most hotels
    const hotelsByCountry = new Map<string, number>();
    for (const city of matches) {
        hotelsByCountry.set(city.countryCode, (hotelsByCountry.get(city.countryCode) ?? 0) + city.hotelCount);
    }
    const chosenCountry =
        market && hotelsByCountry.has(market) ? market : [...hotelsByCountry.entries()].sort((a, b) => b[1] - a[1])[0][0];

    // Some TBO hotels have city code "0" (or none): that is not a city, it would pull in such hotels from everywhere
    const cityCodes = [
        ...new Set(
            matches
                .filter((city) => city.countryCode === chosenCountry)
                .flatMap((city) => city.cityCodes)
                .filter((code) => /^[1-9]\d*$/.test(String(code).trim())),
        ),
    ];
    return cityCodes.length > 0 ? { countryCode: chosenCountry, cityCodes } : null;
}

/**
 * Returns the hotel-name words and the city, or null when the text has no city or no name part.
 * @param query - normalized search text (lower case, single spaces)
 */
export function detectCityQuery(
    query: string,
    index: CityQueryIndexEntry[],
    countryCode: string | null,
    market: string | null,
): CityQuery | null {
    const words = query.split(' ').filter(Boolean);
    if (words.length < 2 || index.length === 0) {
        return null;
    }

    const maxCityWords = Math.min(MAX_CITY_WORDS, words.length - 1);
    // City at the end ("taj bangalore") first, then at the start ("bangalore taj"); longer city names first ("navi mumbai" before "mumbai")
    for (const atEnd of [true, false]) {
        for (let size = maxCityWords; size >= 1; size--) {
            const cityWords = atEnd ? words.slice(-size) : words.slice(0, size);
            const restWords = atEnd ? words.slice(0, -size) : words.slice(size);
            const cityText = cityWords.join(' ');

            const city = findCityEntries(cityText, index, countryCode, market);
            if (!city) {
                continue;
            }

            const nameWords = restWords.filter((word) => !FILLER_WORDS.has(word));
            if (nameWords.length === 0 || nameWords.join('').length < 2) {
                return null; // Only a city ("hotels in goa"): the normal city suggestion covers it
            }
            return { nameWords, cityCodes: city.cityCodes, countryCode: city.countryCode, cityText };
        }
    }
    return null;
}
