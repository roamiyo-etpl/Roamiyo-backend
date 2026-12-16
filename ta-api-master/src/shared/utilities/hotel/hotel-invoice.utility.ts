export interface HotelInvoice {
    invoiceNumber: string | null;
    invoiceCreatedOn: string | null;
    invoiceAmount: number | null;
    currency: string;
}

const firstValue = (...values: any[]) =>
    values.find((v) => v !== undefined && v !== null && String(v).trim() !== '');

/**
 * Builds the invoice block from TBO hotel responses.
 * bookResult: TBO Book `BookResult` (has only InvoiceNumber).
 * bookingDetail: TBO `GetBookingDetailResult` (InvoiceNo, InvoiceCreatedOn, InvoiceAmount).
 * Missing values come back as null.
 */
export function extractHotelInvoice(bookResult?: any, bookingDetail?: any): HotelInvoice {
    const invoiceNumber = firstValue(
        bookingDetail?.InvoiceNo,
        bookingDetail?.InvoiceNumber,
        bookResult?.InvoiceNumber,
        bookResult?.InvoiceNo,
    );
    const invoiceCreatedOn = firstValue(bookingDetail?.InvoiceCreatedOn, bookingDetail?.InvoiceDate);
    const rawAmount = firstValue(bookingDetail?.InvoiceAmount);
    const amount = rawAmount != null ? Number(rawAmount) : NaN;

    return {
        invoiceNumber: invoiceNumber != null ? String(invoiceNumber) : null,
        invoiceCreatedOn: invoiceCreatedOn != null ? String(invoiceCreatedOn) : null,
        invoiceAmount: Number.isFinite(amount) ? amount : null,
        currency: 'INR',
    };
}
