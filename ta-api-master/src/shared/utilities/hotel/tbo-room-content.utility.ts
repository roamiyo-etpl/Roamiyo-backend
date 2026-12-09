/**
 * TBO room content helpers.
 *
 * TBO Hoteldetails (IsRoomDetailRequired: true) returns RoomDetails[] where size, beds, view and
 * occupancy are mostly free text. These helpers turn that text into fields, and match a live
 * Search room name ("Deluxe Room, 1 King Bed, Balcony") to the saved room it describes
 * ("Deluxe Room with King Bed, Balcony"). TBO gives no shared room id between the two APIs.
 */

const SQM_PER_SQFT = 0.092903;

/** Room details parsed from one TBO RoomDetails entry */
export interface ParsedTboRoom {
    roomCode: string;
    roomName: string;
    description: string | null;
    roomSizeSqft: number | null;
    roomSizeSqm: number | null;
    bedType: string | null;
    roomView: string | null;
    maxAdults: number | null;
    maxPax: number | null;
    roomImages: string[];
}

/** Minimal shape of a saved room used for matching */
export interface MatchableRoom {
    roomName: string;
    roomSizeSqft?: number | null;
    roomImages?: string[] | null;
}

/** Fixes TBO text artefacts: "&amp", "&" glued to a word ("with& Arabian Gulf& views"), trailing "& &" and repeated spaces */
export function cleanTboText(text: string | null | undefined): string {
    if (!text) return '';
    return text
        .replace(/&amp;?/gi, '&')
        .replace(/(\w)&(?=\s|$)/g, '$1')
        .replace(/[\s&]+$/, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function toPositiveInt(value: string | undefined): number | null {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? Math.round(num) : null;
}

/** Room size from RoomSize ("1765 ft", "0 ft" = unknown), else from the description text */
export function parseRoomSize(roomSize: string | null | undefined, description: string): { sqft: number | null; sqm: number | null } {
    let sqft = toPositiveInt(roomSize?.match(/(\d+(?:\.\d+)?)/)?.[1]);
    let sqm = toPositiveInt(description.match(/(\d{2,5})[\s-]*sq[\s.-]*(?:meter|metre|m)\b/i)?.[1]);

    if (!sqft) {
        sqft = toPositiveInt(description.match(/(\d{2,5})[\s-]*sq[\s.-]*(?:foot|feet|ft)\b/i)?.[1]);
    }
    if (sqft && !sqm) sqm = Math.round(sqft * SQM_PER_SQFT);
    if (sqm && !sqft) sqft = Math.round(sqm / SQM_PER_SQFT);

    return { sqft, sqm };
}

const BED_WORDS = 'king|queen|double|twin|single|triple|quadruple|bunk|sofa|full|day';

/** Bed text like "1 King Bed and 2 Twin Beds" from the start of the description, else from the room name */
export function parseBedType(description: string, roomName: string): string | null {
    const lead = description.match(
        new RegExp(`^\\s*(\\d+\\s+[a-z -]{0,30}?beds?(?:\\s*(?:,|and|or)\\s*\\d+\\s+[a-z -]{0,30}?beds?)*)`, 'i'),
    );
    if (lead && new RegExp(BED_WORDS, 'i').test(lead[1])) {
        return lead[1].trim();
    }

    const fromText = (text: string) => text.match(new RegExp(`((?:\\d+\\s+)?(?:${BED_WORDS})(?:\\s+size)?\\s+beds?)`, 'i'))?.[1];
    const found = fromText(roomName) || fromText(description.slice(0, 80));
    return found ? found.trim() : null;
}

/** View like "Arabian Gulf view" from "balcony with Arabian Gulf views" */
export function parseRoomView(description: string): string | null {
    const match = description.match(/\bwith\s+([a-z][a-z ,\/-]{2,60}?)\s+views?\b/i);
    if (match) return `${match[1].trim()} view`;

    const shortText = description.match(/^([a-z][a-z ]{2,30}?)\s+views?$/i);
    return shortText ? `${shortText[1].trim()} view` : null;
}

/** Occupancy from "Suite - 2AD | 3Pax" in the name or "Sleeps 3" in the description */
export function parseOccupancy(roomName: string, description: string): { maxAdults: number | null; maxPax: number | null } {
    const fromName = roomName.match(/(\d+)\s*AD\s*\|\s*(\d+)/i);
    if (fromName) {
        return { maxAdults: toPositiveInt(fromName[1]), maxPax: toPositiveInt(fromName[2]) };
    }
    const sleeps = description.match(/\bsleeps\s+(\d+)/i);
    return { maxAdults: null, maxPax: sleeps ? toPositiveInt(sleeps[1]) : null };
}

/**
 * Turns TBO RoomDetails[] into rows to save: skips entries without id/name, keeps one entry per RoomId,
 * removes duplicate image urls and stores "0 ft" as unknown size.
 */
export function parseTboRoomDetails(roomDetails: any[] | null | undefined): ParsedTboRoom[] {
    if (!Array.isArray(roomDetails)) return [];

    const rooms = new Map<string, ParsedTboRoom>();
    for (const room of roomDetails) {
        const roomCode = String(room?.RoomId ?? '').trim();
        const roomName = String(room?.RoomName ?? '').trim();
        if (!roomCode || roomCode === '0' || !roomName || rooms.has(roomCode)) continue;

        const description = cleanTboText(room?.RoomDescription);
        const size = parseRoomSize(room?.RoomSize, description);
        const occupancy = parseOccupancy(roomName, description);
        const images = Array.isArray(room?.imageURL) ? room.imageURL.filter((url: any) => typeof url === 'string' && url) : [];

        rooms.set(roomCode, {
            roomCode,
            roomName,
            description: description || null,
            roomSizeSqft: size.sqft,
            roomSizeSqm: size.sqm,
            bedType: parseBedType(description, roomName),
            roomView: parseRoomView(description),
            maxAdults: occupancy.maxAdults,
            maxPax: occupancy.maxPax,
            roomImages: [...new Set<string>(images)],
        });
    }
    return [...rooms.values()];
}

/**
 * True when the room has something to show: size, description, images or occupancy.
 * Most TBO rooms are only a name; saving those only grows the table, and as a name
 * match they would win over a room that has data.
 */
export function hasRoomContent(room: ParsedTboRoom): boolean {
    return !!(room.roomSizeSqft || room.description || room.roomImages.length || room.maxPax || room.maxAdults);
}

/** Words that do not tell two rooms apart */
const STOP_WORDS = new Set(['room', 'rooms', 'non', 'no', 'smoking', 'nonsmoking', 'with', 'and', 'or', 'the', 'a', 'bed', 'beds', 'ad', 'pax']);

function keywords(text: string): Set<string> {
    return new Set(
        (text || '')
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter((word) => word && !STOP_WORDS.has(word) && !/^\d+$/.test(word)),
    );
}

/** Bed part of a Search room name: "Deluxe Room, 1 King Bed, Balcony" -> "1 King Bed" */
export function bedFromSearchRoomName(searchRoomName: string): string | null {
    const parts = (searchRoomName || '').split(',').slice(1).map((part) => part.trim());
    return parts.find((part) => /\bbeds?\b/i.test(part)) || null;
}

/** View named in a Search room name: "Deluxe Room, 1 King Bed, Sea View" -> "Sea View" */
export function viewFromSearchRoomName(searchRoomName: string): string | null {
    const match = (searchRoomName || '').match(/\b((?:partial|side)\s+[a-z]+|[a-z]+)\s+views?\b/i);
    if (!match || /^(a|with|no|the|room)$/i.test(match[1])) return null;
    return `${match[1]} View`;
}

export interface RoomMatch<T extends MatchableRoom> {
    room: T;
    /** Same-type room that has images, when the matched room has none */
    imagesFrom: T | null;
    /** Same-type room that has a size, when the matched room has none */
    sizeFrom: T | null;
}

/**
 * Finds the saved room for a Search room name.
 * Candidates must contain every keyword of the room type (text before the first comma);
 * the one sharing the most keywords with the full name wins, then fewer extra words, then size, then images.
 */
export function matchTboRoom<T extends MatchableRoom>(searchRoomName: string, rooms: T[]): RoomMatch<T> | null {
    if (!searchRoomName || !rooms?.length) return null;

    const typeWords = keywords(searchRoomName.split(',')[0]);
    if (typeWords.size === 0) return null;
    const allWords = keywords(searchRoomName);

    const scored = rooms
        .map((room) => ({ room, words: keywords(room.roomName) }))
        .filter(({ words }) => [...typeWords].every((word) => words.has(word)))
        .map(({ room, words }) => {
            const shared = [...allWords].filter((word) => words.has(word)).length;
            const extra = [...words].filter((word) => !allWords.has(word)).length;
            const hasSize = room.roomSizeSqft ? 1 : 0;
            const imageCount = room.roomImages?.length || 0;
            return { room, score: [shared, -extra, hasSize, imageCount] };
        })
        .sort((a, b) => {
            for (let i = 0; i < a.score.length; i++) {
                if (a.score[i] !== b.score[i]) return b.score[i] - a.score[i];
            }
            return 0;
        });

    if (scored.length === 0) return null;

    const best = scored[0].room;
    const hasImages = (room: T) => (room.roomImages?.length || 0) > 0;
    return {
        room: best,
        imagesFrom: hasImages(best) ? null : scored.find(({ room }) => hasImages(room))?.room || null,
        sizeFrom: best.roomSizeSqft ? null : scored.find(({ room }) => !!room.roomSizeSqft)?.room || null,
    };
}
