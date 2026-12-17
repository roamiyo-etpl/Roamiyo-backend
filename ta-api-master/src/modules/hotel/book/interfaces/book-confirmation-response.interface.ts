import { HotelInvoice } from 'src/shared/utilities/hotel/hotel-invoice.utility';

export class HotelBookConfirmationResponse {
    success: boolean;
    message: string;
    searchReqId: string;
    mode: string;
    bookingRefId: string;
    supplierBookingId: string;
    bookingStatus: string;
    invoice?: HotelInvoice;
}

// export interface BookingData {
//     bookingId: string;
//     bookingDate: string;
//     bookingAmount: number;
//     bookingCurrency: string;
//     bookingStatus: string;
// }
