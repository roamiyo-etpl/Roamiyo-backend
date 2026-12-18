import { Injectable, BadRequestException } from '@nestjs/common';
import { ProviderCancellationService } from '../providers/provider-cancellation.service';
import { GenericCancelDto, GenericGetCancellationChargesDto } from 'src/modules/cancel/dto/cancel.dto';
import { CancelResponse } from 'src/modules/cancel/interfaces/cancel.interface';
import { CancelRepository } from './cancel.repository';

@Injectable()
export class CancelService {
    constructor(
        private readonly providerCancellationService: ProviderCancellationService,
        private readonly cancelRepository: CancelRepository,
    ) { }

    /**
     * Cancel flight booking
     * @param reqParams - Request parameters including DTO and headers
     * @returns Promise<CancelFlightResponse>
     */
    // async cancelFlight(reqParams): Promise<CancelResponse> {
    //     const { cancelReq, headers } = reqParams;

    //     try {
    //         // Validate request
    //         this.validateCancelRequest(cancelReq);

    //         // Fetch booking details to validate status and get provider code
    //         const booking = await this.cancelRepository.findOne({
    //             where: { supplier_reference_id: cancelReq.bookingId.toString() },
    //         });

    //         if (!booking) {
    //             throw new BadRequestException('Booking not found');
    //         }

    //         // Get provider code from booking details instead of request
    //         cancelReq.supplierParams = {
    //             ...(cancelReq.supplierParams || {}),
    //             providerCode: booking.supplier_name,
    //         };

    //         // Pass booking details to provider service
    //         const result = await this.providerCancellationService.providerCancel({
    //             cancelReq,
    //             headers,
    //             booking, // Pass booking details
    //         });

    //         // Save cancellation details to database
    //         if (result.success) {
    //             try {
    //                 await this.cancelRepository.createCancellationRecord({
    //                     bookingId: cancelReq.bookingId.toString(),
    //                     cancellationResponse: result,
    //                     cancellationStatus: result.cancellationStatus === true,
    //                     requestType: cancelReq.requestType, 
    //                     cancellationType: cancelReq.cancellationType,
    //                     ticketIds: cancelReq.ticketIds || undefined,
    //                 });
    //             } catch (dbError) {
    //                 // Log error but don't fail the cancellation response
    //                 // The cancellation was successful from provider, even if DB update failed
    //                 console.error('Error saving cancellation record:', dbError);
    //             }
    //         }

    //         return result;
    //     } catch (error) {
    //         throw new BadRequestException({
    //             message: error.message || 'Cancellation failed',
    //             error: error.message,
    //         });
    //     }
    // }

    async cancelFlight(reqParams): Promise<CancelResponse> {
        const { cancelReq, headers } = reqParams;

        console.log("════════════════ CANCEL FLIGHT START ════════════════");
        console.log("[CANCEL-FLIGHT] Incoming cancelReq:",
            JSON.stringify(cancelReq, null, 2)
        );

        try {
            // STEP 1: VALIDATE REQUEST
            console.log("[CANCEL-FLIGHT][STEP-1] Validating request");

            this.validateCancelRequest(cancelReq);

            console.log("[CANCEL-FLIGHT][STEP-1] Validation success");

            // STEP 2: FETCH BOOKING
            console.log("[CANCEL-FLIGHT][STEP-2] Fetching booking from DB");
            console.log("[CANCEL-FLIGHT][STEP-2] supplier_reference_id:",
                cancelReq.bookingId.toString()
            );

            const booking = await this.resolveBooking(cancelReq);

            console.log("[CANCEL-FLIGHT][STEP-2] Booking DB response:",
                JSON.stringify(booking, null, 2)
            );

            const providerCancelReq = this.toProviderCancelReq(cancelReq, booking.supplier_name);

            console.log("[CANCEL-FLIGHT][STEP-3] Provider cancelReq:",
                JSON.stringify(providerCancelReq, null, 2)
            );

            // STEP 4: CALL PROVIDER SERVICE
            console.log("[CANCEL-FLIGHT][STEP-4] Calling providerCancellationService.providerCancel");

            const result = await this.providerCancellationService.providerCancel({
                cancelReq: providerCancelReq,
                headers,
                booking,
            });

            console.log("[CANCEL-FLIGHT][STEP-4] Provider cancellation response:",
                JSON.stringify(result, null, 2)
            );

            // STEP 5: SAVE CANCELLATION RECORD
            if (result.success) {
                console.log("[CANCEL-FLIGHT][STEP-5] Saving cancellation record in DB");

                try {
                    const dbPayload = {
                        bookingId: cancelReq.bookingId.toString(),
                        booking_id: cancelReq.booking_id,
                        cancellationResponse: result,
                        cancellationStatus: result.cancellationStatus === true,
                        requestType: cancelReq.requestType,
                        cancellationType:
                            cancelReq.supplierParams?.cancellationType,
                        ticketIds:
                            cancelReq.supplierParams?.ticketIds ?? undefined,
                    };

                    console.log("[CANCEL-FLIGHT][STEP-5] DB payload:",
                        JSON.stringify(dbPayload, null, 2)
                    );

                    const savedCancellation =
                        await this.cancelRepository.createCancellationRecord(dbPayload);

                    result.cancellationId = savedCancellation.cancellation_id;

                    console.log("[CANCEL-FLIGHT][STEP-5] Cancellation record saved successfully");
                    console.log("[CANCEL-FLIGHT][STEP-5] cancellationId:",
                        savedCancellation.cancellation_id
                    );

                } catch (dbError) {
                    console.error("[CANCEL-FLIGHT][STEP-5] Error saving cancellation record");
                    console.error(dbError);
                }
            } else {
                console.log("[CANCEL-FLIGHT][STEP-5] Skipping DB save because result.success=false");
            }

            console.log("[CANCEL-FLIGHT] Final response:",
                JSON.stringify(result, null, 2)
            );

            console.log("════════════════ CANCEL FLIGHT END ════════════════");

            return result;

        } catch (error) {
            console.error("[CANCEL-FLIGHT] ERROR OCCURRED");
            console.error(error);

            throw new BadRequestException({
                message: error.message || 'Cancellation failed',
                error: error.message,
            });
        }
    }

    /**
     * Re-check a submitted flight cancellation (TBO GetChangeRequestStatus only).
     * Body: booking_id (internal UUID), bookingId (TBO), changeRequestId and/or changeRequestIds.
     */
    async getCancelStatus(reqParams: {
        statusReq: {
            booking_id: string;
            bookingId: number | string;
            changeRequestId?: number;
            changeRequestIds?: number[];
        };
        headers: any;
    }): Promise<CancelResponse> {
        const { statusReq, headers } = reqParams;

        if (!statusReq?.booking_id) {
            throw new BadRequestException('booking_id is required');
        }
        if (!statusReq?.bookingId) {
            throw new BadRequestException('bookingId is required');
        }

        const booking = await this.cancelRepository.findBookingByInternalIdAndTboRef({
            booking_id: statusReq.booking_id,
            bookingId: statusReq.bookingId,
        });
        if (!booking) {
            throw new BadRequestException(
                'Booking not found or bookingId does not match supplier reference',
            );
        }

        return this.providerCancellationService.providerCancelStatus({
            statusReq,
            headers,
            booking,
        });
    }

    /**
     * Get cancellation charges
     */
    async getCancellationCharges(reqParams) {
        const { cancelReq, headers } = reqParams;

        console.log('================ FLIGHT CANCEL SERVICE ================');
        console.log('Headers =>', JSON.stringify(headers, null, 2));
        console.log('Cancel Request =>', JSON.stringify(cancelReq, null, 2));

        if (!cancelReq?.booking_id) {
            throw new BadRequestException('booking_id is required');
        }

        if (!cancelReq?.bookingId) {
            console.log('Validation Failed => bookingId missing');

            throw new BadRequestException('bookingId is required');
        }

        if (!cancelReq?.requestType) {
            throw new BadRequestException('requestType is required');
        }

        this.normalizeCancellationChargesRequest(cancelReq);
        this.validatePartialCancellationParams(cancelReq);

        console.log(
            'Finding booking => booking_id:',
            cancelReq.booking_id,
            'TBO bookingId:',
            cancelReq.bookingId.toString(),
        );

        const booking = await this.resolveBooking(cancelReq);

        console.log('DB Query Executed');

        console.log('Booking Found =>', JSON.stringify(booking, null, 2));

        const providerCancelReq = this.toProviderCancelReq(cancelReq, booking.supplier_name);

        console.log('Provider cancelReq =>', JSON.stringify(providerCancelReq, null, 2));

        console.log('Calling providerCancellationService.providerCancellationCharges');

        return this.providerCancellationService.providerCancellationCharges({
            cancelReq: providerCancelReq,
            headers,
            booking,
        });
    }

    /**
     * Validate cancellation request
     * @param cancelReq - Cancellation request DTO
     */
    private validateCancelRequest(cancelReq: GenericCancelDto): void {
        if (!cancelReq.booking_id) {
            throw new BadRequestException('booking_id is required');
        }

        if (!cancelReq.bookingId) {
            throw new BadRequestException('Booking ID is required');
        }

        if (!cancelReq.requestType) {
            throw new BadRequestException('Request type is required');
        }

        this.normalizeCancellationChargesRequest(cancelReq);
        this.validatePartialCancellationParams(cancelReq);
    }

    /**
     * Maps top-level `segments` into supplierParams.sectors for TBO partial flows.
     */
    private normalizeCancellationChargesRequest(
        cancelReq: GenericGetCancellationChargesDto | GenericCancelDto,
    ): void {
        const segments = cancelReq.segments;
        if (!segments?.length) {
            return;
        }
        cancelReq.supplierParams = {
            ...(cancelReq.supplierParams || {}),
            sectors: cancelReq.supplierParams?.sectors?.length
                ? cancelReq.supplierParams.sectors
                : segments,
        };
    }

    private async resolveBooking(
        cancelReq: GenericGetCancellationChargesDto | GenericCancelDto,
    ) {
        const booking = await this.cancelRepository.findBookingByInternalIdAndTboRef({
            booking_id: cancelReq.booking_id,
            bookingId: cancelReq.bookingId,
        });

        if (!booking) {
            throw new BadRequestException(
                'Booking not found or bookingId does not match supplier reference',
            );
        }

        return booking;
    }

    /** TBO-facing payload — excludes internal booking_id. */
    private toProviderCancelReq(
        cancelReq: GenericGetCancellationChargesDto | GenericCancelDto,
        supplierName: string,
    ) {
        return {
            bookingId: cancelReq.bookingId,
            requestType: cancelReq.requestType,
            supplierParams: {
                ...(cancelReq.supplierParams || {}),
                providerCode: supplierName,
            },
        };
    }

    private validatePartialCancellationParams(
        cancelReq: { requestType?: string; supplierParams?: { sectors?: unknown[]; ticketIds?: unknown[] } },
        context: 'cancellation' | 'cancellation charges' = 'cancellation',
    ): void {
        if ((cancelReq.requestType || '').toString().toLowerCase() !== 'partialcancellation') {
            return;
        }
        const sp = cancelReq.supplierParams || {};
        const hasSectors = Array.isArray(sp.sectors) && sp.sectors.length > 0;
        const hasTicketIds = Array.isArray(sp.ticketIds) && sp.ticketIds.length > 0;
        if (!hasSectors && !hasTicketIds) {
            throw new BadRequestException(
                `Sectors or ticket IDs are required for partial ${context}`,
            );
        }
    }
}

