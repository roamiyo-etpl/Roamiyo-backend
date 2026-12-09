import { classifyTboHotelDetailResponse } from './tbo-hotel-detail-response.util';

describe('classifyTboHotelDetailResponse', () => {
    it('returns the hotel when HotelDetails has an entry', () => {
        const hotel = { HotelCode: '1009943', HotelName: 'Anantara The Palm Dubai Resort' };
        expect(classifyTboHotelDetailResponse({ Status: { Code: 200, Description: 'Successful' }, HotelDetails: [hotel] })).toEqual({
            kind: 'found',
            details: hotel,
        });
    });

    it('treats a missing or empty HotelDetails as not found, keeping TBO message', () => {
        expect(classifyTboHotelDetailResponse({ Status: { Code: 201, Description: 'No hotel found' } })).toEqual({
            kind: 'notFound',
            message: '201 No hotel found',
        });
        expect(classifyTboHotelDetailResponse({ Status: { Code: 200, Description: 'Successful' }, HotelDetails: [] })).toEqual({
            kind: 'notFound',
            message: '200 Successful',
        });
        expect(classifyTboHotelDetailResponse({})).toEqual({ kind: 'notFound', message: 'no HotelDetails in response' });
    });

    it('treats an auth / rate-limit error inside a 200 body as blocked', () => {
        expect(classifyTboHotelDetailResponse({ Status: { Code: 401, Description: 'Access Credentials is incorrect' } })).toEqual({
            kind: 'blocked',
            status: 401,
            message: '401 Access Credentials is incorrect',
        });
        expect(classifyTboHotelDetailResponse({ Status: { Code: '429', Description: 'Too many requests' } })).toMatchObject({ kind: 'blocked', status: 429 });
    });

    it('marks a failed call (no response) separately', () => {
        expect(classifyTboHotelDetailResponse(null)).toEqual({ kind: 'noResponse' });
    });
});
