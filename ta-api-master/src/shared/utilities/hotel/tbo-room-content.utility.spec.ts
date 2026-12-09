import {
    bedFromSearchRoomName,
    cleanTboText,
    hasRoomContent,
    matchTboRoom,
    parseBedType,
    parseOccupancy,
    parseRoomSize,
    parseRoomView,
    parseTboRoomDetails,
    viewFromSearchRoomName,
} from './tbo-room-content.utility';

// Samples taken from TBO Hoteldetails / Search responses (Anantara The Palm 1009943, Hilton Dubai Jumeirah 1013588)
describe('tbo-room-content.utility', () => {
    describe('cleanTboText', () => {
        it('removes glued "&" and trailing "& &" but keeps real ampersands', () => {
            expect(cleanTboText('balcony with& Arabian Gulf& views Food &amp Drink - Kitchen style & &')).toBe(
                'balcony with Arabian Gulf views Food & Drink - Kitchen style',
            );
        });
    });

    describe('parseRoomSize', () => {
        it('reads RoomSize and sq meters from the description', () => {
            expect(parseRoomSize('1765 ft', '1 King Bed1765-sq-foot 164-sq-meter room')).toEqual({ sqft: 1765, sqm: 164 });
        });
        it('treats "0 ft" as unknown and falls back to the description', () => {
            expect(parseRoomSize('0 ft', '1 Double Bed 398-sq-foot individually decorated room')).toEqual({ sqft: 398, sqm: 37 });
        });
        it('returns nulls when nothing is known', () => {
            expect(parseRoomSize('0 ft', '')).toEqual({ sqft: null, sqm: null });
        });
        it('does not read a broken "498 2-sq-foot" as 2 sq ft', () => {
            expect(parseRoomSize('0 ft', '1 King Bed OR 2 Twin Beds 498 2-sq-foot room')).toEqual({ sqft: null, sqm: null });
        });
    });

    describe('parseBedType', () => {
        it('reads combined beds at the start of the description', () => {
            expect(parseBedType('1 King Bed and 2 Twin Beds1765-sq-foot 164-sq-meter', 'Two Bedroom Apartment')).toBe('1 King Bed and 2 Twin Beds');
            expect(parseBedType('1 King Bed or 2 Twin Beds,398-sq-foot', 'Standard Room Residence')).toBe('1 King Bed or 2 Twin Beds');
        });
        it('falls back to the room name', () => {
            expect(parseBedType('', 'Room with Twin Bed - 2AD | 2Pax')).toBe('Twin Bed');
        });
        it('returns null when no bed is mentioned', () => {
            expect(parseBedType('Lagoon view', 'Deluxe Room - 1AD | 1Pax')).toBeNull();
        });
    });

    describe('parseRoomView', () => {
        it('reads the view from the description', () => {
            expect(parseRoomView('furnished balcony with Arabian Gulf views Layout - 2 bedrooms')).toBe('Arabian Gulf view');
            expect(parseRoomView('balcony with city views/View of resort lagoon pools')).toBe('city view');
        });
        it('reads a short view-only description', () => {
            expect(parseRoomView('Lagoon view')).toBe('Lagoon view');
        });
    });

    describe('parseOccupancy', () => {
        it('reads adults and total guests from the name', () => {
            expect(parseOccupancy('Executive Suite - 2AD | 3Pax', '')).toEqual({ maxAdults: 2, maxPax: 3 });
            expect(parseOccupancy('Executive Room With a View - 2AD | 2', '')).toEqual({ maxAdults: 2, maxPax: 2 });
        });
        it('reads "Sleeps N" from the description', () => {
            expect(parseOccupancy('KING ONE BEDROOM FAMILY SUITE', '1 King Bed, Sleeps 3 Separate bathtub')).toEqual({ maxAdults: null, maxPax: 3 });
        });
        it('returns nulls when not given', () => {
            expect(parseOccupancy('Deluxe Room', '')).toEqual({ maxAdults: null, maxPax: null });
        });
    });

    describe('parseTboRoomDetails', () => {
        it('skips empty entries, keeps one row per RoomId and de-duplicates images', () => {
            const rooms = parseTboRoomDetails([
                { RoomId: 0, RoomName: '', RoomSize: '0 ft', RoomDescription: '', imageURL: [] },
                { RoomId: 3163, RoomName: 'Standard Room Residence', RoomSize: '398 ft', RoomDescription: '1 King Bed or 2 Twin Beds,398-sq-foot 37-sq-meter room, balcony with city views', imageURL: ['a', 'a', 'b'] },
                { RoomId: 3163, RoomName: 'Standard Room Residence copy', RoomSize: '0 ft', RoomDescription: '', imageURL: [] },
                { RoomId: 5797566, RoomName: 'Executive Suite - 2AD | 3Pax', RoomSize: '0 ft', RoomDescription: 'SUITE EXECUTIVE', imageURL: null },
            ]);
            expect(rooms).toHaveLength(2);
            expect(rooms[0]).toEqual({
                roomCode: '3163',
                roomName: 'Standard Room Residence',
                description: '1 King Bed or 2 Twin Beds,398-sq-foot 37-sq-meter room, balcony with city views',
                roomSizeSqft: 398,
                roomSizeSqm: 37,
                bedType: '1 King Bed or 2 Twin Beds',
                roomView: 'city view',
                maxAdults: null,
                maxPax: null,
                roomImages: ['a', 'b'],
            });
            expect(rooms[1]).toMatchObject({ roomCode: '5797566', roomSizeSqft: null, maxAdults: 2, maxPax: 3, roomImages: [] });
        });
        it('returns an empty list when RoomDetails is missing', () => {
            expect(parseTboRoomDetails(undefined)).toEqual([]);
        });
    });

    describe('hasRoomContent', () => {
        const [withSize, withPax, nameOnly, withImages] = parseTboRoomDetails([
            { RoomId: 3163, RoomName: 'Standard Room Residence', RoomSize: '398 ft', RoomDescription: '', imageURL: [] },
            { RoomId: 5792249, RoomName: 'Room with Double Bed - 2AD | 2Pax', RoomSize: '0 ft', RoomDescription: '', imageURL: [] },
            { RoomId: 11006990, RoomName: 'Room Lagoon View with Double Bed', RoomSize: '0 ft', RoomDescription: '', imageURL: [] },
            { RoomId: 5792737, RoomName: 'Deluxe Room with Accessible - 1AD', RoomSize: '0 ft', RoomDescription: '', imageURL: ['img'] },
        ]);

        it('keeps rooms with size, occupancy or images', () => {
            expect(hasRoomContent(withSize)).toBe(true);
            expect(hasRoomContent(withPax)).toBe(true);
            expect(hasRoomContent(withImages)).toBe(true);
        });
        it('skips rooms that only have a name (a bed in the name is not enough)', () => {
            expect(nameOnly.bedType).toBe('Double Bed');
            expect(hasRoomContent(nameOnly)).toBe(false);
        });
    });

    describe('bedFromSearchRoomName', () => {
        it('takes the bed part of a Search room name', () => {
            expect(bedFromSearchRoomName('Deluxe Room, 1 King Bed, Balcony')).toBe('1 King Bed');
            expect(bedFromSearchRoomName('Standard Room Residence,1 Double Bed')).toBe('1 Double Bed');
            expect(bedFromSearchRoomName('Deluxe Room')).toBeNull();
        });
    });

    describe('viewFromSearchRoomName', () => {
        it('takes the view named in a Search room name', () => {
            expect(viewFromSearchRoomName('Deluxe Room, 1 King Bed, Bathtub, Sea View')).toBe('Sea View');
            expect(viewFromSearchRoomName('Premier Lagoon View Room,2 Twin Beds')).toBe('Lagoon View');
            expect(viewFromSearchRoomName('Deluxe Room, Partial Sea View')).toBe('Partial Sea View');
        });
        it('ignores names without a real view', () => {
            expect(viewFromSearchRoomName('Room With a View, 1 King Bed')).toBeNull();
            expect(viewFromSearchRoomName('Deluxe No View with King Bed')).toBeNull();
            expect(viewFromSearchRoomName('Deluxe Room, 1 King Bed')).toBeNull();
        });
    });

    describe('matchTboRoom', () => {
        const hilton = [
            { roomName: 'Deluxe Room', roomSizeSqft: null, roomImages: ['generic'] },
            { roomName: 'Deluxe Room with King Bed, Accessible', roomSizeSqft: 409, roomImages: ['acc1', 'acc2'] },
            { roomName: 'Deluxe Room with Queen Bed, Accessible', roomSizeSqft: null, roomImages: [] },
            { roomName: 'Deluxe Room with King Bed, Balcony', roomSizeSqft: 409, roomImages: ['bal1'] },
            { roomName: 'Deluxe Room with Two Queen Bed, Balcony', roomSizeSqft: 409, roomImages: ['bal2'] },
            { roomName: 'Deluxe Room Sea View with King Bed, Bathtub', roomSizeSqft: null, roomImages: ['sea1'] },
            { roomName: 'Deluxe Room with Two Queen Bed - No Smoking', roomSizeSqft: 409, roomImages: ['q1'] },
            { roomName: 'Accessible Twin Deluxe Room Non Smoking,2 Double Beds', roomSizeSqft: null, roomImages: ['tw1'] },
        ];

        it('picks the room sharing the most words, not the generic one', () => {
            expect(matchTboRoom('Deluxe Room, 1 King Bed, Accessible', hilton)?.room.roomName).toBe('Deluxe Room with King Bed, Accessible');
            expect(matchTboRoom('Deluxe Room, 1 King Bed, Balcony', hilton)?.room.roomName).toBe('Deluxe Room with King Bed, Balcony');
            expect(matchTboRoom('Deluxe Room, 2 Queen Beds, Balcony', hilton)?.room.roomName).toBe('Deluxe Room with Two Queen Bed, Balcony');
            expect(matchTboRoom('Deluxe Room, 1 King Bed, Bathtub, Sea View', hilton)?.room.roomName).toBe('Deluxe Room Sea View with King Bed, Bathtub');
        });

        it('matches when the word order differs', () => {
            expect(matchTboRoom('Deluxe Two Queen Room,2 Queen Beds', hilton)?.room.roomName).toBe('Deluxe Room with Two Queen Bed - No Smoking');
            expect(matchTboRoom('Accessible King Deluxe Room Non Smoking,1 King Bed', hilton)?.room.roomName).toBe('Deluxe Room with King Bed, Accessible');
        });

        it('borrows images and size from a same-type room when the match has none', () => {
            const match = matchTboRoom('Deluxe Room, 2 Queen Beds, Accessible', hilton);
            expect(match?.room.roomName).toBe('Deluxe Room with Queen Bed, Accessible');
            expect(match?.imagesFrom?.roomImages?.length).toBeGreaterThan(0);
            expect(match?.sizeFrom?.roomSizeSqft).toBe(409);
        });

        it('returns null when no room has the room type words', () => {
            expect(matchTboRoom('Presidential Villa, 1 King Bed', hilton)).toBeNull();
            expect(matchTboRoom('', hilton)).toBeNull();
        });
    });
});
