import { IsArray, IsNotEmpty, ValidateNested, IsDateString, IsString, IsOptional, IsEmail, IsBoolean, ValidateIf } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class RouteDetails {
    @ApiProperty({
        description: 'Airline code',
        example: 'AA',
    })
    @IsNotEmpty()
    @IsString()
    airline: string;

    @ApiProperty({
        description: 'Departure airport code',
        example: 'LGA',
    })
    @IsNotEmpty()
    @IsString()
    departureCode: string;

    @ApiProperty({
        description: 'Departure date',
        example: '2026-01-15',
        format: 'date',
    })
    @IsNotEmpty()
    @IsDateString()
    departureDate: string;

    @ApiProperty({
        description: 'Departure time',
        example: '09:29 AM',
    })
    @IsNotEmpty()
    @IsString()
    departureTime: string;

    @ApiProperty({
        description: 'Arrival airport code',
        example: 'ORD',
    })
    @IsNotEmpty()
    @IsString()
    arrivalCode: string;

    @ApiProperty({
        description: 'Arrival date',
        example: '2026-01-15',
        format: 'date',
    })
    @IsNotEmpty()
    @IsDateString()
    arrivalDate: string;

    @ApiProperty({
        description: 'Arrival time',
        example: '11:10 AM',
    })
    @IsNotEmpty()
    @IsString()
    arrivalTime: string;

    @ApiProperty({
        description: 'Booking class code',
        example: 'Q',
    })
    @IsString()
    bookingCode: string;

    @ApiProperty({
        description: 'Flight number',
        example: '3234',
    })
    @IsNotEmpty()
    @IsString()
    flightNum: string;
}

// Routes class removed - routes is now directly RouteDetails[][]

export class Document {
    @ApiProperty({
        description: 'Type of travel document',
        example: 'P',
        enum: ['P', 'N', 'D'],
    })
    @IsNotEmpty()
    @IsString()
    documentType: string;

    @ApiProperty({
        description: 'Document number',
        example: 'A1234567',
    })
    @IsNotEmpty()
    @IsString()
    documentNumber: string;

    @ApiProperty({
        description: 'Document expiry date',
        example: '2030-12-31',
        format: 'date',
    })
    @IsNotEmpty()
    @IsDateString()
    expiryDate: string;

    @ApiPropertyOptional({
        description: 'Passport issue date (required by some international fares / TBO)',
        example: '2015-06-20',
        format: 'date',
    })
    @IsOptional()
    @IsDateString()
    issueDate?: string;

    @ApiProperty({
        description: 'Country that issued the document',
        example: 'US',
    })
    @IsNotEmpty()
    @IsString()
    country: string;
}

export class PassengerDetail {
    @ApiProperty({
        description: 'Passenger title',
        example: 'Mr',
        enum: ['Mr', 'Mrs', 'Ms', 'Dr', 'Prof'],
    })
    @IsNotEmpty()
    @IsString()
    title: string;

    @ApiProperty({
        description: 'Passenger first name',
        example: 'John',
    })
    @IsNotEmpty()
    @IsString()
    firstName: string;

    @ApiProperty({
        description: 'Passenger middle name',
        example: '',
    })
    @IsOptional()
    @IsString()
    middleName?: string;

    @ApiProperty({
        description: 'Passenger last name',
        example: 'Doe',
    })
    @IsNotEmpty()
    @IsString()
    lastName: string;
}

export class FrequentFlyer {
    @ApiProperty({
        description: 'Airline code of the frequent flyer programme',
        example: '6E',
    })
    @IsNotEmpty()
    @IsString()
    frequentFlyerAirlineCode: string;

    @ApiProperty({
        description: 'Frequent flyer number for that airline',
        example: '123456789',
    })
    @IsNotEmpty()
    @IsString()
    frequentFlyerNumber: string;
}

export class Passenger {
    @ApiProperty({
        description: 'Type of passenger',
        example: 'ADT',
        enum: ['ADT', 'CHD', 'INF'],
    })
    @IsNotEmpty()
    @IsString()
    passengerType: string;

    @ApiProperty({
        description: 'Passenger gender',
        example: 'M',
        enum: ['M', 'F'],
    })
    @IsNotEmpty()
    @IsString()
    gender: string;

    @ApiProperty({
        description: 'Passenger personal details',
        type: PassengerDetail,
        example: {
            title: 'Mr',
            firstName: 'John',
            middleName: 'Doe',
            lastName: 'Doe',
        },
    })
    @ValidateNested()
    @Type(() => PassengerDetail)
    passengerDetail: PassengerDetail;

    @ApiPropertyOptional({
        description: 'Passenger date of birth. Mandatory for CHD/INF, optional for ADT (sent to TBO whenever provided).',
        example: '1990-01-15',
        format: 'date',
    })
    @ValidateIf((o) => o.passengerType !== 'ADT' || o.dateOfBirth != null)
    @IsNotEmpty()
    @IsString()
    dateOfBirth?: string;

    @ApiPropertyOptional({
        description: 'Travel document information',
        type: Document,
        example: {
            documentType: 'Passport',
            documentNumber: 'A1234567',
            expiryDate: '2030-12-31',
            issueDate: '2015-06-20',
            country: 'US',
        },
    })
    @IsOptional()
    @ValidateNested()
    @Type(() => Document)
    document?: Document;

    @ApiProperty({
        description: 'Passenger nationality',
        example: 'US',
    })
    @IsNotEmpty()
    @IsString()
    nationality: string;

    @ApiPropertyOptional({
        description: 'Passenger country name, sent to TBO as CountryName',
        example: 'India',
    })
    @IsOptional()
    @IsString()
    countryName?: string;

    @ApiPropertyOptional({
        description: 'Deprecated: TBO ContactNo is taken from contact.mobile. Used only as fallback for older clients.',
        example: '1234567890',
    })
    @IsOptional()
    @IsString()
    mobile?: string;

    @ApiPropertyOptional({
        description: 'Deprecated: TBO CellCountryCode is taken from contact.mobileCountryCode. Used only as fallback for older clients.',
        example: '+1',
    })
    @IsOptional()
    @IsString()
    mobileCountryCode?: string;

    @ApiPropertyOptional({
        description: 'Frequent flyer number',
        example: '123456789',
    })
    @IsOptional()
    @IsString()
    frequentFlyerNumber?: string;

    @ApiPropertyOptional({
        description: 'Airline code of the frequent flyer programme. Defaults to the airline of the booked leg when omitted.',
        example: '6E',
    })
    @IsOptional()
    @IsString()
    frequentFlyerAirlineCode?: string;

    @ApiPropertyOptional({
        description: 'Frequent flyer numbers per airline. For each booking the entry matching that leg\'s airline is sent (domestic round trip on different airlines gets the right number per leg). Takes priority over frequentFlyerNumber.',
        type: [FrequentFlyer],
        example: [
            { frequentFlyerAirlineCode: '6E', frequentFlyerNumber: '123456789' },
            { frequentFlyerAirlineCode: 'AI', frequentFlyerNumber: '987654321' },
        ],
    })
    @IsOptional()
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => FrequentFlyer)
    frequentFlyers?: FrequentFlyer[];
}

export class ContactInfo {
    @ApiPropertyOptional({
        description: 'Contact person title',
        example: 'Mr',
        enum: ['Mr', 'Mrs', 'Ms', 'Dr', 'Prof'],
    })
    @IsOptional()
    @IsString()
    title: string;

    @ApiProperty({
        description: 'Contact person name',
        example: 'John',
    })
    @IsNotEmpty()
    @IsString()
    firstName: string;

    @ApiProperty({
        description: 'Contact person middle name',
        example: 'Doe',
    })
    @IsOptional()
    @IsString()
    middleName?: string;

    @ApiProperty({
        description: 'Contact person last name',
        example: 'Doe',
    })
    @IsNotEmpty()
    @IsString()
    lastName: string;

    @ApiProperty({
        description: 'Contact person gender',
        example: 'M',
        enum: ['M', 'F'],
    })
    @IsNotEmpty()
    @IsString()
    gender: string;

    @ApiProperty({
        description: 'Contact email address',
        example: 'john.doe@example.com',
        format: 'email',
    })
    @IsNotEmpty()
    @IsEmail()
    email: string;

    @ApiProperty({
        description: 'Contact mobile number',
        example: '1234567890',
    })
    @IsNotEmpty()
    @IsString()
    mobile: string;

    @ApiProperty({
        description: 'Mobile country code',
        example: '+1',
    })
    @IsNotEmpty()
    @IsString()
    mobileCountryCode: string;

    /** Optional and not type-checked; the TBO mapper stringifies it and skips it when blank. */
    @ApiPropertyOptional({
        description: 'Postal/ZIP code (optional)',
        example: '10001',
    })
    @IsOptional()
    postalCode?: string | number;
}

/** Values are not type-checked so older app builds never get rejected; the TBO mapper stringifies them. */
export class BillingDetails {
    @ApiPropertyOptional({ description: 'Billing address, sent to TBO as AddressLine1', example: '12, MG Road' })
    @IsOptional()
    address?: string;

    @ApiPropertyOptional({ description: 'Billing city, sent to TBO as City', example: 'Bengaluru' })
    @IsOptional()
    city?: string;

    @ApiPropertyOptional({ description: 'Billing state', example: 'Karnataka' })
    @IsOptional()
    state?: string;

    @ApiPropertyOptional({ description: 'Billing pincode', example: '560001' })
    @IsOptional()
    pincode?: string | number;
}

export class GSTDetails {
    @ApiPropertyOptional({
        description: 'GST company address',
        example: '123 Main Street',
    })
    @IsOptional()
    @IsString()
    gstCompanyAddress?: string;

    @ApiPropertyOptional({
        description: 'GST company contact number',
        example: '1234567890',
    })
    @IsOptional()
    @IsString()
    gstCompanyContactNumber?: string;

    @ApiPropertyOptional({
        description: 'GST company name',
        example: 'ABC Company Ltd.',
    })
    @IsOptional()
    @IsString()
    gstCompanyName?: string;

    @ApiPropertyOptional({
        description: 'GST number',
        example: '27AAAAA0000A1Z5',
    })
    @IsOptional()
    @IsString()
    gstNumber?: string;

    @ApiPropertyOptional({
        description: 'GST company email',
        example: 'company@example.com',
        format: 'email',
    })
    @IsOptional()
    @Transform(({ value }) => (value === '' || value == null ? undefined : value))
    @IsEmail()
    gstCompanyEmail?: string;
}

export class BookDto {
    @ApiProperty({
        description: 'Solution ID for booking',
        example: '7e3294817ad26fe6a885ca3b57312dbd',
    })
    @IsNotEmpty()
    @IsString()
    solutionId: string;

    @ApiProperty({
        description: 'Search request ID',
        example: 'efc080e1-3989-427d-abd4-edc7c04d27ab',
        format: 'uuid',
    })
    @IsNotEmpty()
    @IsString()
    searchReqId: string;

    @ApiProperty({
        description: 'Tracking ID',
        example: 'bdd3ff73-5ee7-49fc-bafa-34ba0666bfb7',
    })
    @IsNotEmpty()
    @IsString()
    trackingId: string;

    @ApiProperty({
        description: 'Provider code',
        example: 'PK',
    })
    @IsNotEmpty()
    @IsString()
    providerCode: string;

    @ApiProperty({
        description: 'Fare type',
        example: 'PUBLIC',
        enum: ['PUBLIC', 'PRIVATE', 'CORPORATE'],
    })
    @IsString()
    fareType: string;

    @ApiProperty({
        description: 'airTripType needed here.',
        example: 'oneway',
    })
    @IsNotEmpty()
    airTripType: string;

    @ApiProperty({
        description: 'airlineType received in search result, could be LCC, Non-LCC GDS etc.',
        example: 'LCC',
    })
    @IsNotEmpty()
    airlineType: string;

    @ApiProperty({
        description: 'Passenger information',
        type: [Passenger],
        example: [
            {
                passengerType: 'ADT',
                gender: 'M',
                passengerDetail: {
                    title: 'Mr',
                    firstName: 'John',
                    lastName: 'Doe',
                },
                dateOfBirth: '1990-01-15',
                document: {
                    documentType: 'P',
                    documentNumber: 'A1234567',
                    expiryDate: '2030-12-31',
                    country: 'US',
                },
                nationality: 'US',
                mobile: '1234567890',
                mobileCountryCode: '+1',
            },
            {
                passengerType: 'ADT',
                gender: 'F',
                passengerDetail: {
                    title: 'Ms',
                    firstName: 'Jane',
                    lastName: 'Doe',
                },
                dateOfBirth: '1992-03-20',
                document: {
                    documentType: 'P',
                    documentNumber: 'B7654321',
                    expiryDate: '2030-12-31',
                    country: 'US',
                },
                nationality: 'US',
                mobile: '1234567891',
                mobileCountryCode: '+1',
            },
        ],
    })
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => Passenger)
    passengers: Passenger[];

    @ApiProperty({
        description: 'Contact information',
        type: ContactInfo,
        example: {
            title: 'Mr',
            firstName: 'John',
            lastName: 'Doe',
            gender: 'M',
            email: 'john.doe@example.com',
            mobile: '1234567890',
            mobileCountryCode: '+1',
            postalCode: '10001',
        },
    })
    @ValidateNested()
    @Type(() => ContactInfo)
    contact: ContactInfo;

    @ApiProperty({
        description: 'Route information - array of flight segments for each leg of the journey',
        type: [RouteDetails],
        isArray: true,
        example: [
            [
                {
                    airline: 'AA',
                    departureCode: 'LGA',
                    departureDate: '2026-01-15',
                    departureTime: '09:29 AM',
                    arrivalCode: 'ORD',
                    arrivalDate: '2026-01-15',
                    arrivalTime: '11:10 AM',
                    bookingCode: 'Q',
                    flightNum: '3234',
                },
                {
                    airline: 'AA',
                    departureCode: 'ORD',
                    departureDate: '2026-01-15',
                    departureTime: '02:14 PM',
                    arrivalCode: 'LAX',
                    arrivalDate: '2026-01-15',
                    arrivalTime: '04:52 PM',
                    bookingCode: 'Q',
                    flightNum: '1204',
                },
            ],
        ],
    })
    @IsArray({ each: true })
    @ValidateNested({ each: true })
    @Type(() => RouteDetails)
    routes: RouteDetails[][];

    @ApiPropertyOptional({
        description:
            'Segments for the current split-RT booking leg (TBO). When set, SSR is restricted to these flights so return baggage is not sent on the outbound Ticket request.',
        type: [RouteDetails],
    })
    @IsOptional()
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => RouteDetails)
    selectedSegment?: RouteDetails[];

    @ApiPropertyOptional({
        description:
            'GST details (optional; may be required for some fares/suppliers). Blank strings are normalized before TBO.',
        type: GSTDetails,
        example: {
            gstNumber: '27AAAAA0000A1Z5',
            gstCompanyName: 'ABC Company Ltd.',
            gstCompanyEmail: 'company@example.com',
            gstCompanyContactNumber: '1234567890',
            gstCompanyAddress: '123 Main Street',
        },
    })
    @IsOptional()
    @ValidateNested()
    @Type(() => GSTDetails)
    gst?: GSTDetails;

    @ApiPropertyOptional({
        description: 'Billing details; address and city are sent to TBO for every passenger',
        type: BillingDetails,
    })
    @IsOptional()
    @ValidateNested()
    @Type(() => BillingDetails)
    billing_details?: BillingDetails;

    @ApiPropertyOptional({
  description: 'SSR data (Seat, Meal, Baggage)',
  example: {
    "0": {
      MealDynamic: [{ Code: "ML1", Price: 200 }],
      SeatDynamic: [{ Code: "S1", Price: 300 }],
    },
  },
})
@IsOptional()
ssr?: any;

    @ApiPropertyOptional({
        description:
            'Deprecated / ignored for IndiGo: when FareQuote `IsBookableIfSeatNotAvailable` is true, the API always sends `IsAllowBookingWithoutSeat: true` on Book/Ticket. Non-IndiGo: field has no effect.',
        example: true,
    })
    @IsOptional()
    @IsBoolean()
    isAllowBookingWithoutSeat?: boolean;
}

/**
 * Trim GST strings; blank strings become undefined so TBO gets clean fields.
 * Older booking logs may still have only `gst_details`; treat it as `gst` for confirmation.
 */
export function normalizeBookRequestGst(bookReq: BookDto): void {
    const raw = bookReq as BookDto & { gst_details?: GSTDetails };
    if (!bookReq.gst && raw.gst_details && typeof raw.gst_details === 'object') {
        bookReq.gst = raw.gst_details;
    }

    if (!bookReq.gst) {
        return;
    }

    const g = bookReq.gst;
    const pick = (s?: string) => {
        if (s == null) {
            return undefined;
        }
        const t = String(s).trim();
        return t === '' ? undefined : t;
    };

    bookReq.gst = {
        gstCompanyAddress: pick(g.gstCompanyAddress),
        gstCompanyContactNumber: pick(g.gstCompanyContactNumber),
        gstCompanyName: pick(g.gstCompanyName),
        gstNumber: pick(g.gstNumber),
        gstCompanyEmail: pick(g.gstCompanyEmail),
    };
}

export class BookConfirmationDto {
    @ApiProperty({
        description: 'Booking ID',
        example: '1234567890',
    })
    @IsNotEmpty()
    @IsString()
    bookingId: string;

    @ApiProperty({
        description: 'Booking log ID',
        example: '1234567890',
    })
    @IsNotEmpty()
    @IsString()
    bookingLogId: string;
}

// Passengers?: any[];
