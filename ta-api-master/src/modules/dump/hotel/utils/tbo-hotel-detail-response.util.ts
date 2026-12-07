/**
 * What one TBO Hoteldetails response means for the dump.
 *
 * TBO can answer HTTP 200 with an error inside the body, e.g.
 * { "Status": { "Code": 401, "Description": "Access Credentials is incorrect" } }.
 * Hotels TBO has no content for come back without HotelDetails.
 */
export type TboHotelDetailOutcome =
    | { kind: 'found'; details: any }
    | { kind: 'notFound'; message: string }
    | { kind: 'blocked'; status: number; message: string }
    | { kind: 'noResponse' };

/** Status codes (HTTP or inside the body) that mean TBO refuses us: stop the run instead of continuing */
export const TBO_BLOCKED_STATUSES = [401, 403, 429];

export function classifyTboHotelDetailResponse(response: any): TboHotelDetailOutcome {
    if (!response) {
        return { kind: 'noResponse' };
    }

    const details = Array.isArray(response.HotelDetails) ? response.HotelDetails[0] : null;
    if (details) {
        return { kind: 'found', details };
    }

    const code = Number(response.Status?.Code);
    const description = String(response.Status?.Description ?? '').trim();
    const message = [Number.isFinite(code) && code ? code : null, description].filter(Boolean).join(' ') || 'no HotelDetails in response';

    if (TBO_BLOCKED_STATUSES.includes(code)) {
        return { kind: 'blocked', status: code, message };
    }
    return { kind: 'notFound', message };
}
