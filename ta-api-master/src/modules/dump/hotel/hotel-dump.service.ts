import { BadRequestException, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { Http } from 'src/shared/utilities/flight/http.utility';
import { AmenityMasterEntity } from './entities/amenity-master.entity';
import { AmenityMappingEntity } from './entities/amenity-mapping.entity';
import { BoardCodeMasterEntity } from './entities/board-code-master.entity';
import { BoardCodeMappingEntity } from './entities/board-code-mapping.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, ILike, FindOptionsWhere } from 'typeorm';
import { HotelAutocompleteDto } from './dtos/hotel-autocomplete.dto';
import { HotelAutocompleteInterface, HotelAutocompleteResponse } from './interfaces/hotel-response.interface';
import { CommonResponse } from 'src/shared/interfaces/common-response.interface';
import { HotelAmenity, HotelDetailResponse, HotelImageSizes, HotelPoi } from './interfaces/hotel-detail.interface';
import { TransferDataToHotelContent } from './dtos/transfer-data-to-hotel-content.dto';
import { SupplierCredService } from 'src/modules/generic/supplier-credientials/supplier-cred.service';
import { CountryEntity } from 'src/shared/entities/country.entity';
import { CityEntity } from 'src/shared/entities/city.entity';
import { HotelMasterEntity, HotelSourceEnum, StarRatingEnum } from 'src/shared/entities/hotel-master.entity';
import { TboHotelImagesEntity } from './entities/tbo-hotel-images.entity';
import { TboHotelAdditionalDetailsEntity } from './entities/tbo-hotel-additional-details.entity';
import { TboHotelContentEntity } from './entities/tbo-hotel-content.entity';
import { TboHotelRoomContentEntity } from './entities/tbo-hotel-room-content.entity';
import { EntityManager } from 'typeorm';
import { Cron } from '@nestjs/schedule';
import { parser } from 'stream-json';
import { streamArray } from 'stream-json/streamers/StreamArray';
import { pick } from 'stream-json/filters/Pick';
import { hasRoomContent, parseTboRoomDetails } from 'src/shared/utilities/hotel/tbo-room-content.utility';
import { classifyTboHotelDetailResponse, TBO_BLOCKED_STATUSES } from './utils/tbo-hotel-detail-response.util';

/**
 * update-hotel-details options: refresh = re-fetch COMPLETE hotels too (all countries when no countryCode),
 * limit = max hotels this run, city = only hotels whose city contains this text (e.g. "delhi")
 */
export interface HotelInfoDumpOptions {
    refresh?: boolean;
    limit?: number;
    city?: string;
}

/**
 * Hotel dump service - handles hotel data dump operations
 * @author Prashant - TBO Integration
 */
@Injectable()
export class HotelDumpService {
    private readonly logger = new Logger(HotelDumpService.name);
    /* TBO Hoteldetails: parallel calls per group and pause between groups (50 = whole chunk at once, same as before) */
    private static readonly TBO_DETAIL_CONCURRENCY = 50;
    private static readonly TBO_DETAIL_PAUSE_MS = 0;
    /* Rows per INSERT for room content (one hotel can have ~1000 TBO rooms) */
    private static readonly ROOM_INSERT_CHUNK = 500;
    private terminalsCache: Map<string, any> = new Map();

    constructor(
        @InjectRepository(AmenityMasterEntity)
        private readonly amenityMasterRepository: Repository<AmenityMasterEntity>,
        @InjectRepository(AmenityMappingEntity)
        private readonly amenityMappingRepository: Repository<AmenityMappingEntity>,
        @InjectRepository(BoardCodeMasterEntity)
        private readonly boardCodeMasterRepository: Repository<BoardCodeMasterEntity>,
        @InjectRepository(BoardCodeMappingEntity)
        private readonly boardCodeMappingRepository: Repository<BoardCodeMappingEntity>,
        @InjectRepository(TboHotelAdditionalDetailsEntity)
        private readonly hotelDetailsRepository: Repository<TboHotelAdditionalDetailsEntity>,
        @InjectRepository(TboHotelImagesEntity)
        private readonly hotelImagesRepository: Repository<TboHotelImagesEntity>,
        @InjectRepository(TboHotelContentEntity)
        private readonly hotelContentRepository: Repository<TboHotelContentEntity>,
        @InjectRepository(TboHotelRoomContentEntity)
        private readonly hotelRoomContentRepository: Repository<TboHotelRoomContentEntity>,
        @InjectRepository(CountryEntity)
        private readonly countryRepository: Repository<CountryEntity>,
        @InjectRepository(CityEntity)
        private readonly cityRepository: Repository<CityEntity>,
        @InjectRepository(HotelMasterEntity)
        private readonly hotelMasterRepository: Repository<HotelMasterEntity>,
        private readonly supplierCredService: SupplierCredService,
    ) { }

    /**
     * Get hotel autocomplete suggestions
     * @param hotelAutocompleteDto - Search criteria
     * @returns Promise<HotelAutocompleteResponse> - Autocomplete suggestions
     */
    async getHotelAutocomplete(hotelAutocompleteDto: HotelAutocompleteDto): Promise<HotelAutocompleteResponse> {
        try {
            const { query: search, lat, long } = hotelAutocompleteDto;

            if (!search || search.trim().length < 2) {
                throw new BadRequestException('Search term must be at least 2 characters long');
            }

            const searchTerm = search.trim().toLowerCase();

            // Search hotels by name, city, or country
            const hotels = await this.hotelContentRepository
                .createQueryBuilder('hotel')
                .where('(LOWER(hotel.hotelName) LIKE :search OR LOWER(hotel.city) LIKE :search OR LOWER(hotel.country) LIKE :search)', { search: `%${searchTerm}%` })
                .orderBy('hotel.hotelName', 'ASC')
                .limit(10)
                .getMany();

            const suggestions: HotelAutocompleteInterface[] = hotels.map((hotel) => ({
                hotelCode: hotel.hotelCode,
                hotelName: hotel.hotelName,
                city: hotel.city,
                state: hotel.state,
                country: hotel.country,
                rating: hotel.rating,
                address: hotel.address,
                heroImage: hotel.heroImage,
            }));

            return {
                success: true,
                message: 'Hotel autocomplete suggestions retrieved successfully',
                data: suggestions,
                totalCount: suggestions.length,
            };
        } catch (error) {
            this.logger.error('Error in getHotelAutocomplete:', error);
            if (error instanceof BadRequestException) {
                throw error;
            }
            throw new InternalServerErrorException('Failed to get hotel autocomplete suggestions');
        }
    }

    /**
     * Get hotel details by hotel code
     * @param hotelCode - Hotel code
     * @returns Promise<HotelDetailResponse> - Hotel details
     */
    async getHotelDetails(hotelCode: string): Promise<HotelDetailResponse> {
        try {
            if (!hotelCode) {
                throw new BadRequestException('Hotel code is required');
            }

            // Get basic hotel information


            const hotel = await this.hotelMasterRepository.findOne({
                where: { hotelCode },
            });

            const hotelContent = await this.hotelContentRepository.findOne({
                where: { hotelCode },
            });

            if (!hotel || !hotelContent) {
                throw new BadRequestException('Hotel not found');
            }



            // Get additional hotel details
            const additionalDetails = await this.hotelDetailsRepository.findOne({
                where: { hotelCode },
            });


            // Get hotel images (simplified for now)
            const images = await this.hotelImagesRepository.find({
                where: { hotelCode },
            });


            // ✅ Properly map DB HotelPoi records into HotelPoi objects
            const hotelPois: HotelPoi[] =
                additionalDetails?.interestPoints?.length
                    ? additionalDetails.interestPoints.map(poi => ({
                        name: poi,
                        distance: '',
                    }))
                    : [];


            // Get hotel amenities (simplified - return empty for now)

            const hotelAmenities: HotelAmenity[] =
                additionalDetails?.amenities?.length
                    ? additionalDetails.amenities.map(poi => ({
                        code: this.createAmenitiesCode(poi),
                        title: poi,
                        isPaid: false,
                    }))
                    : [];

            // ✅ Transform single heroImage string into HotelImageSizes format
            const hotelImages: HotelImageSizes[] = images.length > 0
            ? images.map(img => ({
                thumbnail: '',
                small: '',
                bigger: '',  // map DB column to interface property
                standard: img.url || '',         // map DB column to interface property
                xl: '',       // numeric order
                xxl: '',       // numeric order
                original: '', // convert to string if needed
            }))
            : [];




            // Get board codes (simplified - return empty for now)
            const boardCodes = [];

            // Process images (simplified for now)
            const processedImages: HotelImageSizes[] = [];

            return {
                hotelId: hotel.hotelCode,
                name: hotel.hotelName,
                address: hotelContent.address,
                phones: [],
                description: (hotel?.highlightText as unknown as string) || '',
                rating: {
                    stars: hotelContent.rating,
                    reviewScore: ''

                },
                location: {
                    geoLocation: {
                        latitude: hotelContent.latitude,
                        longitude: hotelContent.longitude,
                    },
                    city: hotelContent.city,
                    state: hotelContent.state,
                    country: additionalDetails?.country || '',
                    countryCode: hotelContent.countryCode,
                },
                images: hotelImages || [],
                amenities: hotelAmenities || [],
                poi: hotelPois || [],
                neighbourhoods: [],
            }
        } catch (error) {
            this.logger.error('Error in getHotelDetails:', error);
            if (error instanceof BadRequestException) {
                throw error;
            }
            throw new InternalServerErrorException('Failed to get hotel details');
        }
    }

    /**
     * Transfer data to hotel content table
     * @param transferData - Data transfer request
     * @returns Promise<CommonResponse> - Transfer result
     */
    async transferDataToHotelContent(transferData: TransferDataToHotelContent): Promise<CommonResponse> {
        try {
            const { from, to } = transferData;

            if (!from || !to) {
                throw new BadRequestException('From and to values are required');
            }

            // This is a placeholder implementation
            // In a real scenario, you would implement the actual data transfer logic
            this.logger.log(`Transferring data from ${from} to ${to}`);

            return {
                success: true,
                message: `Data transfer from ${from} to ${to} completed successfully`,
            };
        } catch (error) {
            this.logger.error('Error in transferDataToHotelContent:', error);
            if (error instanceof BadRequestException) {
                throw error;
            }
            throw new InternalServerErrorException('Failed to transfer data');
        }
    }

    /**
     * Get hotel room content by hotel code
     * @param hotelCode - Hotel code
     * @returns Promise<any> - Room content
     */
    async getHotelRoomContent(hotelCode: string): Promise<any> {
        try {
            if (!hotelCode) {
                throw new BadRequestException('Hotel code is required');
            }

            const roomContent = await this.hotelRoomContentRepository.find({
                where: { hotelCode },
            });

            return {
                success: true,
                message: 'Hotel room content retrieved successfully',
                data: roomContent,
            };
        } catch (error) {
            this.logger.error('Error in getHotelRoomContent:', error);
            if (error instanceof BadRequestException) {
                throw error;
            }
            throw new InternalServerErrorException('Failed to get hotel room content');
        }
    }

    /**
     * Bulk insert hotel content
     * @param hotelData - Array of hotel data
     * @returns Promise<CommonResponse> - Insert result
     */
    async bulkInsertHotelContent(hotelData: any[]): Promise<CommonResponse> {
        try {
            if (!hotelData || hotelData.length === 0) {
                throw new BadRequestException('Hotel data is required');
            }

            // Process and insert hotel data
            const processedData = hotelData.map((hotel) => ({
                hotelCode: hotel.hotelCode,
                hotelName: hotel.hotelName,
                rating: hotel.rating,
                latitude: hotel.latitude,
                longitude: hotel.longitude,
                address: hotel.address,
                city: hotel.city,
                state: hotel.state,
                country: hotel.country,
                cityCode: hotel.cityCode,
                stateCode: hotel.stateCode,
                countryCode: hotel.countryCode,
                pincode: hotel.pincode,
                heroImage: hotel.heroImage,
                hotelNameNormalized: hotel.hotelName?.toLowerCase().replace(/[^a-z0-9]/g, ''),
            }));

            await this.hotelContentRepository.save(processedData);

            return {
                success: true,
                message: `${processedData.length} hotel records inserted successfully`,
            };
        } catch (error) {
            this.logger.error('Error in bulkInsertHotelContent:', error);
            if (error instanceof BadRequestException) {
                throw error;
            }
            throw new InternalServerErrorException('Failed to insert hotel content');
        }
    }

    /**
     * Add country list dump from TBO API
     * @param headers - Request headers
     * @returns Promise<CommonResponse> - Dump result
     */

    async addCountryList(headers: Headers): Promise<any> {
        this.logger.log(`Initiating country dump check...`);

        // Trigger background process
        this.processCountriesInBackground(headers).catch(err =>
            this.logger.error(`Background country dump failed: ${err.message}`, err.stack)
        );

        return {
            status: 202,
            message: "Country dump initiated. Check server logs for progress.",
            timestamp: new Date().toISOString(),
        };
    }

    private async processCountriesInBackground(headers: Headers) {
        const startTime = Date.now();
        this.logger.log(`Starting background recursive country dump from CountryList API (Streaming).`);

        let processed = 0;
        let failed = 0;

        try {

            const providersData = await this.supplierCredService.getActiveProviders(headers);
            const tboProvider = providersData.find((p) => p.code === 'TBO');

            if (!tboProvider) {
                throw new BadRequestException('TBO provider not found');
            }
            

            const providerCredentials = JSON.parse(tboProvider.provider_credentials);
            const auth = {
                username: providerCredentials.dump_username,
                password: providerCredentials.dump_password,
            };

            const endpoint = `${providerCredentials?.dump_url}/CountryList`;          

            this.logger.debug(`Fetching countries from ${endpoint}`);

            // Streaming implementation
            const stream = await Http.httpRequestTBOHotelStream('GET', endpoint, null, auth);

            const pipeline = stream
                .pipe(parser())
                .pipe(pick({ filter: 'CountryList' }))
                .pipe(streamArray());

            await new Promise((resolve, reject) => {
                const batchSize = 1000;
                let batch: any[] = [];

                pipeline.on('data', async (data: any) => {
                    const country = data.value;
                    batch.push(country);

                    if (batch.length >= batchSize) {
                        pipeline.pause(); // Pause stream
                        try {
                            await this.saveCountryBatch(batch);
                            processed += batch.length;
                            batch = []; // Clear batch
                            this.logger.log(`[CountryDump] Processed ${processed} countries...`);
                            pipeline.resume(); // Resume stream
                        } catch (err) {
                            this.logger.error(`Error saving country batch: ${err.message}`);
                            failed += batch.length; // Approximate
                            batch = [];
                            pipeline.resume();
                        }
                    }
                });

                pipeline.on('end', async () => {
                    // Process remaining
                    if (batch.length > 0) {
                        try {
                            await this.saveCountryBatch(batch);
                            processed += batch.length;
                        } catch (err) {
                            this.logger.error(`Error saving final country batch: ${err.message}`);
                            failed += batch.length;
                        }
                    }
                    resolve({ processed, failed });
                });

                pipeline.on('error', (err) => {
                    this.logger.error(`Stream error during country dump: ${err.message}`);
                    reject(err);
                });
            });

            const duration = Date.now() - startTime;
            this.logger.log(`Background Country dump completed in ${duration}ms. Processed: ${processed}, Failed: ${failed}`);

        } catch (error: any) {
            const duration = Date.now() - startTime;
            this.logger.error(`Error during background country dump: ${error.message}`, error.stack);
        }
    }

    private async saveCountryBatch(countries: any[]) {
        for (const country of countries) {
            try {
                const countryCode = country.Code;
                const countryName = country.Name;

                const existing = await this.countryRepository.findOne({ where: { iso2: countryCode } });

                if (existing) {
                    existing.iso2 = countryCode;
                    existing.countryName = countryName;
                    await this.countryRepository.save(existing);
                } else {
                    const newCountry = this.countryRepository.create({
                        iso2: countryCode,
                        countryName: countryName,
                    });
                    await this.countryRepository.save(newCountry);
                }
            } catch (e) {
                this.logger.error(`Error saving country struct: ${e.message}`);
                throw e;
            }
        }
    }



    async addCityList(headers: Headers, countryCode?: string): Promise<any> {
        this.logger.log(`Initiating destination dump check...`);

        // Determine countries count
        let countriesCount = 0;
        if (countryCode) {
            countriesCount = 1;
        } else {
            countriesCount = await this.countryRepository.count();
        }

        // Trigger background process
        this.processDestinationsInBackground(headers, countryCode).catch(err =>
            this.logger.error(`Background destination dump failed: ${err.message}`, err.stack)
        );

        return {
            status: 202,
            message: `Destination dump initiated. Processing destinations for approximately ${countriesCount} countries. Check server logs for progress.`,
            totalCountries: countriesCount,
            timestamp: new Date().toISOString(),
        };
    }

    private async processDestinationsInBackground(headers: Headers, countryCode?: string) {
        const startTime = Date.now();
        this.logger.log(`Starting background recursive destination dump from CityList API (Streaming).`);

        let processed = 0;
        let failed = 0;
        let totalRecords = 0;

        try {

            const providersData = await this.supplierCredService.getActiveProviders(headers);
            const tboProvider = providersData.find((p) => p.code === 'TBO');

            if (!tboProvider) {
                throw new BadRequestException('TBO provider not found');
            }
           

            const providerCredentials = JSON.parse(tboProvider.provider_credentials);
            const auth = {
                username: providerCredentials.dump_username,
                password: providerCredentials.dump_password,
            };

            const endpoint = `${providerCredentials?.dump_url}/CityList`;

            // Determine countries to process
            let countriesToProcess: {  iso2: string, countryId: number, countryName: string }[] = [];

            if (countryCode) {
                const selectCountry = await this.countryRepository.findOne({
                    where: { iso2: countryCode },
                    select: ['iso2', 'countryId', 'countryName']
                    });
                    if (selectCountry) {
                countriesToProcess.push({  iso2: countryCode, countryId: selectCountry?.countryId , countryName: selectCountry?.countryName });
                    }
            } else {
                const allCountries = await this.countryRepository.find({ select: ['iso2', 'countryId', 'countryName'] });
                countriesToProcess = allCountries.map((c) => ({ iso2: c.iso2 , countryId: c.countryId, countryName: c.countryName}));
            }

            this.logger.log(`Processing destinations for ${countriesToProcess.length} countries`);

            // Loop through countries
            for (const country of countriesToProcess) {
                try {
                    const existingCityCount = await this.cityRepository.count({ where: { countryCode: country.iso2 } });
                    if (existingCityCount > 0 && !countryCode) {
                        this.logger.log(`[DestinationDump] Skipping country ${country.iso2} as cities already exist.`);
                        continue;
                    }

                    const payload = {
                        CountryCode: country.iso2,
                    };

                    this.logger.debug(`Fetching cities for country: ${country.iso2}`);

                    const stream = await Http.httpRequestTBOHotelStream('POST', endpoint, payload, auth);

                    const pipeline = stream
                        .pipe(parser())
                        .pipe(pick({ filter: 'CityList' }))
                        .pipe(streamArray());

                    await new Promise((resolve, reject) => {
                        const batchSize = 1000;
                        let batch: any[] = [];

                        pipeline.on('data', async (data: any) => {
                            const city = data.value;
                            batch.push(city);
                            totalRecords++;

                            if (batch.length >= batchSize) {
                                pipeline.pause();
                                try {
                                    await this.saveCityBatch(batch, country);
                                    processed += batch.length;
                                    this.logger.log(`[DestinationDump] Country ${country.iso2}: Processed ${processed} destinations...`);
                                    batch = [];
                                    pipeline.resume();
                                } catch (err) {
                                    this.logger.error(`Error saving city batch for ${country.iso2}: ${err.message}`);
                                    failed += batch.length;
                                    batch = [];
                                    pipeline.resume();
                                }
                            }
                        });

                        pipeline.on('end', async () => {
                            if (batch.length > 0) {
                                try {
                                    await this.saveCityBatch(batch, country);
                                    processed += batch.length;
                                } catch (err) {
                                    this.logger.error(`Error saving final city batch for ${country.iso2}: ${err.message}`);
                                    failed += batch.length;
                                }
                            }
                            resolve(true);
                        });

                        pipeline.on('error', (err) => {
                            this.logger.error(`Stream error during city dump for ${country.iso2}: ${err.message}`);
                            // Don't reject the main loop, just log and resolve to continue to next country
                            resolve(false);
                        });
                    });

                } catch (err) {
                    this.logger.error(`Error processing country ${country.iso2}: ${err.message}`);
                    failed++;
                }
            }

            const duration = Date.now() - startTime;
            this.logger.log(`Background Destination dump completed in ${duration}ms. Processed: ${processed}, Failed: ${failed}`);

        } catch (error: any) {
            const duration = Date.now() - startTime;
            this.logger.error(`Error during background destination dump: ${error.message}`, error.stack);
        }
    }

    private async saveCityBatch(cities: any[], country: {countryId: number,countryName: string, iso2: string }) {
        for (const city of cities) {
            try {
                const cityCode = city.Code;
                const cityName = city.Name;

                const existing = await this.cityRepository.findOne({ where: { cityCodeTbo: cityCode } });

                if (existing) {
                    existing.cityName = cityName;
                    existing.countryCode = country.iso2;
                    existing.countryCode = country.iso2;
                    await this.cityRepository.save(existing);
                } else {
                    const newCity = this.cityRepository.create({
                        cityName : cityName,
                        cityCodeTbo : cityCode,
                        countryId : country.countryId,
                        countryCode : country.iso2|| '',
                        countryName : country.countryName,
                        stateId : 0,
                        stateCode : '', 
                        stateName : '', 
                        latitude : 0, 
                        longitude: 0,
                    });
                    await this.cityRepository.save(newCity);
                }
            } catch (innerErr) {
                this.logger.error(`Error saving city ${city.Code}: ${innerErr.message}`);
            }
        }
    }


    /**
     * Dumps hotel basic details from TBOHotelCodeList API
     * @param headers - HTTP headers
     * @param cityCode - Optional city code to filter hotels
     * @returns Promise with dump results
     */
    async dumpHotelBasicDetails(headers: Headers, cityCode?: string, countryCode?: string): Promise<any> {
        this.logger.log(`Initiating hotel basic details dump check...`);

        try {
            // Determine cities count
            let citiesCount = 0;
            if (cityCode) {
                citiesCount = 1;
            } else if (countryCode) {
                citiesCount = await this.cityRepository.count({ where: { countryCode: countryCode.toUpperCase() } });
            } else {
                citiesCount = await this.cityRepository.count();
            }

            // Trigger background process
            this.processHotelBasicDetailsInBackground(headers, cityCode, countryCode).catch(err =>
                this.logger.error(`Background hotel basic details dump failed: ${err.message}`, err.stack)
            );

            return {
                status: 202,
                message: `Hotel basic details dump initiated. Processing hotels for approximately ${citiesCount} cities. Check server logs for progress.`,
                totalCities: citiesCount,
                timestamp: new Date().toISOString(),
            };
        } catch (error: any) {
            this.logger.error(`Error initiating hotel basic details dump: ${error.message}`, error.stack);
            throw new BadRequestException(`Failed to initiate dump: ${error.message}`);
        }
    }

    private async processHotelBasicDetailsInBackground(headers: Headers, cityCode?: string, countryCode?: string) {
        const startTime = Date.now();
        this.logger.log(`Starting background hotel basic details dump from TBOHotelCodeList API (Streaming).`);

        let processed = 0;
        let failed = 0;
        let totalRecords = 0;

        try {          

            const providersData = await this.supplierCredService.getActiveProviders(headers);
            const tboProvider = providersData.find((p) => p.code === 'TBO');

            if (!tboProvider) {
                throw new BadRequestException('TBO provider not found');
            }

            const providerCredentials = JSON.parse(tboProvider.provider_credentials);
            const auth = {
                username: providerCredentials.dump_username,
                password: providerCredentials.dump_password,
            };

            const endpoint = `${providerCredentials?.dump_url}/TBOHotelCodeList`;

            // Determine cities to process
            let citiesToProcess: { code: string, hotelDumpUpdatedAt?: Date | null }[] = [];

            if (cityCode) {
                const specificCity = await this.cityRepository.findOne({ where: { cityCodeTbo: cityCode }, select: ['cityCodeTbo', 'hotelDumpUpdatedAt'] });
                if (specificCity) {
                   citiesToProcess.push({ code: specificCity.cityCodeTbo, hotelDumpUpdatedAt: specificCity.hotelDumpUpdatedAt });
                } else {
                   citiesToProcess.push({ code: cityCode });
                }
            } else {
                this.logger.log(countryCode ? `Fetching destinations for country ${countryCode.toUpperCase()} from database...` : 'Fetching all destinations from database...');
                const allCities = await this.cityRepository.find({
                    where: countryCode ? { countryCode: countryCode.toUpperCase() } : {},
                    select: ['cityCodeTbo', 'hotelDumpUpdatedAt'],
                });
                citiesToProcess = allCities.map((c) => ({ code: c.cityCodeTbo, hotelDumpUpdatedAt: c.hotelDumpUpdatedAt }));
            }

            this.logger.log(`Processing hotels for ${citiesToProcess.length} cities`);

            // Loop through cities
            for (const city of citiesToProcess) {
                try {
                    if (city.hotelDumpUpdatedAt && !cityCode) {
                        const oneWeekAgo = new Date();
                        oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);
                        if (city.hotelDumpUpdatedAt > oneWeekAgo) {
                            this.logger.log(`[HotelBasicDump] Skipping city ${city.code} as it was dumped within the last 1 week.`);
                            continue;
                        }
                    }

                    const payload = {
                        CityCode: city.code,
                    };

                    this.logger.debug(`Fetching hotels for city: ${city.code}`);

                    const stream = await Http.httpRequestTBOHotelStream('POST', endpoint, payload, auth);

                    const pipeline = stream
                        .pipe(parser())
                        .pipe(pick({ filter: 'Hotels' }))
                        .pipe(streamArray());

                    await new Promise((resolve, reject) => {
                        const batchSize = 1000;
                        let batch: any[] = [];

                        pipeline.on('data', async (data: any) => {
                            const hotel = data.value;
                            batch.push(hotel);
                            totalRecords++;

                            if (batch.length >= batchSize) {
                                pipeline.pause();
                                try {
                                    await this.saveHotelBasicBatch(batch, city.code);
                                    processed += batch.length;
                                    this.logger.log(`[HotelBasicDump] City ${city.code}: Processed ${processed} hotels...`);
                                    batch = [];
                                    pipeline.resume();
                                } catch (err) {
                                    this.logger.error(`Error saving hotel batch for city ${city.code}: ${err.message}`);
                                    failed += batch.length;
                                    batch = [];
                                    pipeline.resume();
                                }
                            }
                        });

                        pipeline.on('end', async () => {
                            if (batch.length > 0) {
                                try {
                                    await this.saveHotelBasicBatch(batch, city.code);
                                    processed += batch.length;
                                } catch (err) {
                                    this.logger.error(`Error saving final hotel batch for city ${city.code}: ${err.message}`);
                                    failed += batch.length;
                                }
                            }
                            
                            try {
                                await this.cityRepository.update({ cityCodeTbo: city.code }, { hotelDumpUpdatedAt: new Date() });
                            } catch (updateErr) {
                                this.logger.error(`Error updating hotelDumpUpdatedAt for city ${city.code}: ${updateErr.message}`);
                            }

                            resolve(true);
                        });

                        pipeline.on('error', (err) => {
                            this.logger.error(`Stream error during hotel dump for city ${city.code}: ${err.message}`);
                            resolve(false);
                        });
                    });

                } catch (err) {
                    this.logger.error(`Error processing city ${city.code}: ${err.message}`);
                    failed++;
                }
            }

            const duration = Date.now() - startTime;
            this.logger.log(`Background Hotel dump completed in ${duration}ms. Processed: ${processed}, Failed: ${failed}`);

        } catch (error: any) {
            const duration = Date.now() - startTime;
            this.logger.error(`Error during background hotel dump: ${error.message}`, error.stack);
        }
    }


    private async saveHotelBasicBatch(hotels: any[], cityCode: string) {
        const hotelCodes = hotels.map(h => String(h.HotelCode));

        // Check each table separately: older imports left hotels in content/additional details without a hotel_master row
        const [existingMaster, existingContent, existingDetails] = await Promise.all([
            this.hotelMasterRepository.find({ where: { hotelCode: In(hotelCodes) }, select: ['hotelCode'] }),
            this.hotelContentRepository.find({ where: { hotelCode: In(hotelCodes) }, select: ['hotelCode'] }),
            this.hotelDetailsRepository.find({ where: { hotelCode: In(hotelCodes) }, select: ['hotelCode'] }),
        ]);
        const existingMasterSet = new Set(existingMaster.map(e => e.hotelCode));
        const existingContentSet = new Set(existingContent.map(e => e.hotelCode));
        const existingDetailsSet = new Set(existingDetails.map(e => e.hotelCode));

        const hotelEntities: HotelMasterEntity[] = [];
        const hotelContentEntities: TboHotelContentEntity[] = [];
        const hotelAdditionalDetailsEntities: TboHotelAdditionalDetailsEntity[] = [];

        for (const hotel of hotels) {
            try {
                const hotelCode = String(hotel.HotelCode);

                const needMaster = !existingMasterSet.has(hotelCode);
                const needContent = !existingContentSet.has(hotelCode);
                const needDetails = !existingDetailsSet.has(hotelCode);

                if (needMaster || needContent || needDetails) {
                    const hotelName = hotel.HotelName || '';
                    const lat = hotel.Latitude || null;
                    const lng = hotel.Longitude || null;
                    const address = hotel.Address || '';
                    const rating = this.parseHotelRating(hotel.HotelRating);
                    const country = hotel.CountryName || '';
                    const countryCode = hotel.CountryCode || '';
                    const city = hotel.CityName || '';

                    const master = new HotelMasterEntity();
                    master.hotelCode = hotelCode;
                    master.hotelSource = HotelSourceEnum.TBO;
                    master.providerCode = 'TBO';
                    master.hotelName = hotelName;
                    master.address = address;
                    master.city = city;
                    master.countryCode = countryCode;
                    master.latitude = lat;
                    master.longitude = lng;
                    master.starRating = (rating ? String(rating) : null) as any;
                    master.isActive = true;
                    master.isDeleted = false;
                    master.createdAt = new Date();
                    if (needMaster) hotelEntities.push(master);

                    const content = new TboHotelContentEntity();
                    content.hotelCode = hotelCode;
                    content.hotelName = hotelName;
                    content.address = address;
                    content.city = city;
                    content.cityCode = cityCode;
                    content.countryCode = countryCode;
                    content.latitude = lat;
                    content.longitude = lng;
                    content.rating = (rating ? String(rating) : null) as any;
                    if (needContent) hotelContentEntities.push(content);

                    const detail = new TboHotelAdditionalDetailsEntity();
                    detail.hotelCode = hotelCode;
                    detail.supplierCode = 'TBO';
                    detail.hotelName = hotelName;
                    detail.latitude = lat;
                    detail.longitude = lng;
                    detail.rating = (rating ? String(rating) : null) as any;
                    detail.address = address;
                    detail.country = country;
                    detail.countryCode = countryCode;
                    detail.city = city;
                    detail.cityCode = cityCode;
                    detail.status = 'PENDING';
                    if (needDetails) hotelAdditionalDetailsEntities.push(detail);

                    existingMasterSet.add(hotelCode);
                    existingContentSet.add(hotelCode);
                    existingDetailsSet.add(hotelCode);
                }
            } catch (innerErr) {
                this.logger.error(`Error processing hotel basic batch for code ${hotel?.HotelCode}: ${innerErr.message}`);
            }
        }

        if (hotelEntities.length > 0 || hotelContentEntities.length > 0 || hotelAdditionalDetailsEntities.length > 0) {
            try {
                const entityManager: EntityManager = this.hotelMasterRepository.manager;
                await entityManager.transaction(async (transactionalEntityManager) => {
                    if (hotelEntities.length > 0) await transactionalEntityManager.save(HotelMasterEntity, hotelEntities);
                    if (hotelContentEntities.length > 0) await transactionalEntityManager.save(TboHotelContentEntity, hotelContentEntities);
                    if (hotelAdditionalDetailsEntities.length > 0) await transactionalEntityManager.save(TboHotelAdditionalDetailsEntity, hotelAdditionalDetailsEntities);
                });
            } catch (err) {
                 this.logger.error(`Error in bulk save transaction for basic details: ${err.message}`);
            }
        }
    }


    async dumpHotelInfo(headers: Headers, countryCode?: string, options: HotelInfoDumpOptions = {}): Promise<any> {
        this.logger.log(`Initiating hotel details dump check...`);

        if (options.refresh && !countryCode && !options.city) {
            this.logger.warn('[HotelDetailDump] refresh=true without countryCode/city: re-fetching hotels of ALL countries');
        }

        try {
            // Check pending count (refresh: every hotel of the country)
            const matching = await this.hotelDetailsRepository.count({
                where: this.hotelsToProcessWhere(countryCode, options.refresh, options.city),
            });
            const totalPending = options.limit ? Math.min(matching, options.limit) : matching;

            if (totalPending === 0) {
                return {
                    status: 200,
                    message: "No pending hotels found. All hotels are already processed.",
                    totalPending: 0,
                    timestamp: new Date().toISOString()
                };
            }

            // Trigger background process
            this.processHotelInfoInBackground(headers, countryCode, options).catch(err =>
                this.logger.error(`Background hotel info dump failed: ${err.message}`, err.stack)
            );

            return {
                status: 202,
                message: `Hotel details dump initiated. ${totalPending} hotels ${options.refresh ? 'to refresh' : 'remaining to process'}. Check server logs for progress.`,
                totalPending: totalPending,
                timestamp: new Date().toISOString(),
            };
        } catch (error: any) {
            this.logger.error(`Error initiating hotel details dump: ${error.message}`, error.stack);
            throw new BadRequestException(`Failed to initiate dump: ${error.message}`);
        }
    }


    private async processHotelInfoInBackground(headers: Headers, countryCode?: string, options: HotelInfoDumpOptions = {}) {
        const startTime = Date.now();
        this.logger.log(`Starting background hotel details dump from TBOHotelDetails API.`);

        let processed = 0;
        let failed = 0;
        let notFound = 0;

        try {

            const providersData = await this.supplierCredService.getActiveProviders(headers);
            const tboProvider = providersData.find((p) => p.code === 'TBO');

            if (!tboProvider) {
                throw new BadRequestException('TBO provider not found');
            }

            const providerCredentials = JSON.parse(tboProvider.provider_credentials);
            const auth = {
                username: providerCredentials.dump_username,
                password: providerCredentials.dump_password,
            };

            const endpoint = `${providerCredentials?.dump_url}/Hoteldetails`;

            //  Fetch PENDING hotels (refresh: all hotels of the country, least recently updated first) - only codes
            const pendingHotels = await this.hotelDetailsRepository.find({
                where: this.hotelsToProcessWhere(countryCode, options.refresh, options.city),
                select: ['hotelCode', 'supplierCode'],
                order: { updatedAt: { direction: 'ASC', nulls: 'FIRST' } },
                ...(options.limit ? { take: options.limit } : {}),
            });

            this.logger.log(`Found ${pendingHotels.length} pending hotels to process`);

            let blockedStatus: number | undefined;
            let blockedMessage = '';

            // Process in chunks of 50
            const chunkSize = 50; // Using 50 to avoid overloading TBO with concurrent requests
            const retryChunkSize = 10;

            for (let i = 0; i < pendingHotels.length; i += chunkSize) {
                const chunk = pendingHotels.slice(i, i + chunkSize);

                // Try processing large batch
                const result = await this.fetchAndProcessHotels(chunk, endpoint, auth);

                if (result.blockedStatus) {
                    blockedStatus = result.blockedStatus;
                    blockedMessage = result.blockedMessage || `HTTP ${result.blockedStatus}`;
                    this.logger.error(
                        `[HotelDetailDump] TBO refused the request (${blockedMessage}). Bad credentials, or our IP is blocked / rate-limited by TBO. ` +
                            `Stopping the run; ${pendingHotels.length - i} hotels not processed. Contact TBO, then call update-hotel-details again.`,
                    );
                    break;
                }

                if (!result.success) {
                    this.logger.warn(`Batch starting at ${i} failed. Retrying in smaller chunks of ${retryChunkSize}...`);

                    // Retry in smaller chunks
                    for (let j = 0; j < chunk.length; j += retryChunkSize) {
                        const subChunk = chunk.slice(j, j + retryChunkSize);
                        const subResult = await this.fetchAndProcessHotels(subChunk, endpoint, auth);

                        if (subResult.blockedStatus) {
                            blockedStatus = subResult.blockedStatus;
                            blockedMessage = subResult.blockedMessage || `HTTP ${subResult.blockedStatus}`;
                            break;
                        }

                        if (subResult.success) {
                            processed += subResult.processed;
                            failed += subResult.failed;
                            notFound += subResult.notFound;
                        } else {
                            this.logger.error(`Sub-chunk starting at ${i + j} failed. Skipping.`);
                            failed += subChunk.length;
                        }
                    }
                    if (blockedStatus) {
                        this.logger.error(
                            `[HotelDetailDump] TBO refused the request (${blockedMessage}). Bad credentials, or our IP is blocked / rate-limited by TBO. ` +
                                `Stopping the run; remaining hotels not processed. Contact TBO, then call update-hotel-details again.`,
                        );
                        break;
                    }
                } else {
                    processed += result.processed;
                    failed += result.failed;
                    notFound += result.notFound;
                }

                this.logger.log(
                    `[HotelDetailDump] Saved ${processed}, not found at TBO ${notFound}, failed ${failed} of ${pendingHotels.length} hotels. (Chunk ${i + 1}-${Math.min(i + chunkSize, pendingHotels.length)})`,
                );
            }

            const duration = Date.now() - startTime;
            this.logger.log(
                `Background Hotel details dump ${blockedStatus ? `STOPPED (TBO: ${blockedMessage})` : 'completed'} in ${duration}ms. Processed: ${processed}, Not found at TBO: ${notFound}, Failed: ${failed}`,
            );

        } catch (error: any) {
            const duration = Date.now() - startTime;
            this.logger.error(`Error during background hotel details dump: ${error.message}`, error.stack);
        }
    }


    private async fetchAndProcessHotels(
        hotels: any[],
        endpoint: string,
        auth: any,
    ): Promise<{ success: boolean; processed: number; failed: number; notFound: number; blockedStatus?: number; blockedMessage?: string }> {
        let localProcessed = 0;
        let localFailed = 0;
        try {
            const requestedCodes = hotels.map((h) => String(h.hotelCode));

            // Throttled: a burst of 50 parallel calls got our IP blocked by TBO (403 Access Denied)
            const batchResponses: any[] = [];
            let blockedStatus: number | undefined;
            for (let k = 0; k < requestedCodes.length; k += HotelDumpService.TBO_DETAIL_CONCURRENCY) {
                const group = requestedCodes.slice(k, k + HotelDumpService.TBO_DETAIL_CONCURRENCY);
                const groupResponses = await Promise.all(
                    group.map((code) =>
                        // IsRoomDetailRequired: TBO adds RoomDetails[] (room name, size, description, images)
                        Http.httpRequestTBOHotel('POST', endpoint, { Hotelcodes: code, Language: 'en', IsRoomDetailRequired: true }, auth).catch((e) => {
                            const status = e?.response?.status;
                            if (TBO_BLOCKED_STATUSES.includes(status)) {
                                blockedStatus = status;
                            }
                            return null;
                        }),
                    ),
                );
                batchResponses.push(...groupResponses);
                if (blockedStatus) {
                    return { success: false, processed: 0, failed: requestedCodes.length, notFound: 0, blockedStatus, blockedMessage: `HTTP ${blockedStatus}` };
                }
                await new Promise((resolve) => setTimeout(resolve, HotelDumpService.TBO_DETAIL_PAUSE_MS));
            }

            // Sort each answer: hotel found / TBO has no content for it / TBO refuses us (error inside a 200 body) / call failed
            const allDetails: any[] = [];
            const notFoundCodes: string[] = [];
            const noResponseCodes: string[] = [];
            let notFoundMessage = '';
            for (let k = 0; k < requestedCodes.length; k++) {
                const outcome = classifyTboHotelDetailResponse(batchResponses[k]);
                if (outcome.kind === 'blocked') {
                    return { success: false, processed: 0, failed: requestedCodes.length, notFound: 0, blockedStatus: outcome.status, blockedMessage: outcome.message };
                }
                if (outcome.kind === 'found') allDetails.push(outcome.details);
                if (outcome.kind === 'notFound') {
                    notFoundCodes.push(requestedCodes[k]);
                    notFoundMessage = notFoundMessage || outcome.message;
                }
                if (outcome.kind === 'noResponse') noResponseCodes.push(requestedCodes[k]);
            }

            if (notFoundCodes.length > 0) {
                // Keep the status, but move these hotels to the back of the queue so limit/refresh runs reach other hotels
                await this.hotelDetailsRepository.update({ hotelCode: In(notFoundCodes) }, { updatedAt: new Date() });
                this.logger.warn(
                    `[HotelDetailDump] ${notFoundCodes.length} hotels not found at TBO (TBO: "${notFoundMessage}"), e.g. ${notFoundCodes.slice(0, 5).join(', ')}`,
                );
            }
            if (noResponseCodes.length > 0) {
                this.logger.warn(`[HotelDetailDump] ${noResponseCodes.length} hotels got no answer from TBO (will be tried again next run), e.g. ${noResponseCodes.slice(0, 5).join(', ')}`);
            }

            if (allDetails.length === 0) {
                // Nothing to save. Only a batch where every call failed is worth retrying
                const allCallsFailed = noResponseCodes.length === requestedCodes.length;
                return { success: !allCallsFailed, processed: 0, failed: noResponseCodes.length, notFound: notFoundCodes.length };
            }

            localFailed += noResponseCodes.length;

            const codes = allDetails.map(d => String(d.HotelCode));
            const existingMasters = await this.hotelMasterRepository.find({ where: { hotelCode: In(codes) } });
            const existingContents = await this.hotelContentRepository.find({ where: { hotelCode: In(codes) } });
            const existingDetails = await this.hotelDetailsRepository.find({ where: { hotelCode: In(codes) } });

            const mastersMap = new Map(existingMasters.map(e => [e.hotelCode, e]));
            const contentsMap = new Map(existingContents.map(e => [e.hotelCode, e]));
            const detailsMap = new Map(existingDetails.map(e => [e.hotelCode, e]));

            const hotelEntities: HotelMasterEntity[] = [];
            const hotelContentEntities: TboHotelContentEntity[] = [];
            const hotelAdditionalDetailsEntities: TboHotelAdditionalDetailsEntity[] = [];
            const hotelImagesEntities: TboHotelImagesEntity[] = [];
            const roomContentEntities: Partial<TboHotelRoomContentEntity>[] = [];

            for (const details of allDetails) {
                try {
                    const hotelCode = String(details.HotelCode);
                    
                    const master = mastersMap.get(hotelCode) || new HotelMasterEntity();
                    const content = contentsMap.get(hotelCode) || new TboHotelContentEntity();
                    const additional = detailsMap.get(hotelCode) || new TboHotelAdditionalDetailsEntity();

                    // 1. HotelMasterEntity
                    master.hotelCode = hotelCode;
                    master.hotelName = details.HotelName || '';
                    master.highlightText = details.Description || '';
                    master.address = details.Address || '';
                    master.city = details.CityName || '';
                    master.countryCode = details.CountryCode || '';
                    master.latitude = details.Map ? details.Map.split('|')[0] : null;
                    master.longitude = details.Map ? details.Map.split('|')[1] : null;
                    master.starRating = details.HotelRating || null;
                    master.providerCode = 'TBO';
                    master.hotelSource = HotelSourceEnum.TBO;
                    master.isActive = true;
                    master.isDeleted = false;
                    if (!master.createdAt) master.createdAt = new Date();
                    master.updatedAt = new Date();
                    hotelEntities.push(master);

                    // 2. TboHotelContentEntity
                    content.hotelCode = hotelCode;
                    content.hotelName = details.HotelName || '';
                    content.address = details.Address || '';
                    content.city = details.CityName || '';
                    if (!content.cityCode) content.cityCode = additional.cityCode || '';
                    content.countryCode = details.CountryCode || '';
                    content.latitude = details.Map ? details.Map.split('|')[0] : null;
                    content.longitude = details.Map ? details.Map.split('|')[1] : null;
                    content.rating = details.HotelRating || null;
                    hotelContentEntities.push(content);

                    // 3. TboHotelAdditionalDetailsEntity
                    additional.hotelCode = hotelCode;
                    additional.supplierCode = 'TBO';
                    additional.hotelName = details.HotelName || '';
                    additional.rating = details.HotelRating || null;
                    additional.latitude = details.Map ? details.Map.split('|')[0] : null;
                    additional.longitude = details.Map ? details.Map.split('|')[1] : null;
                    additional.address = details.Address || '';
                    additional.city = details.CityName || '';
                    additional.country = details.CountryName || '';
                    additional.countryCode = details.CountryCode || '';
                    additional.pincode = details.PinCode || '';
                    additional.heroImage = details.Image || '';
                    additional.amenities = details.HotelFacilities || [];
                    additional.description = details.Description || '';
                    additional.hotelEmail = details.Email || '';
                    additional.hotelPhones = details.PhoneNumber ? [details.PhoneNumber] : [];
                    if (details.FaxNumber) {
                        additional.hotelPhones.push(details.FaxNumber);
                    }
                    additional.websiteUrl = details.HotelWebsiteUrl || '';
                    additional.interestPoints = details.Attractions ? Object.values(details.Attractions) : [];
                    additional.checkInTime = details.CheckInTime ? String(details.CheckInTime).slice(0, 20) : null;
                    additional.checkOutTime = details.CheckOutTime ? String(details.CheckOutTime).slice(0, 20) : null;
                    additional.hotelFees = details.HotelFees || null;
                    additional.status = 'COMPLETE';
                    additional.updatedAt = new Date();
                    additional.hotelNameNormalized = details.HotelName?.toLowerCase() || null;
                    hotelAdditionalDetailsEntities.push(additional);

                    // 4. TboHotelImagesEntity
                    if (details.Images && Array.isArray(details.Images)) {
                        let order = 1;
                        for (const imgUrl of details.Images) {
                            const img = new TboHotelImagesEntity();
                            img.hotelCode = hotelCode;
                            img.supplierCode = 'TBO';
                            img.typeCode = 'EXTERIOR';
                            img.url = imgUrl;
                            img.order = order++;
                            img.visualOrder = order++;
                            img.createdAt = new Date();
                            img.updatedAt = new Date();
                            hotelImagesEntities.push(img);
                        }
                    }

                    // 5. TboHotelRoomContentEntity - one row per TBO room; junk/duplicate rooms and rooms with only a name are skipped
                    for (const room of parseTboRoomDetails(details.RoomDetails).filter(hasRoomContent)) {
                        roomContentEntities.push({
                            hotelCode,
                            supplierCode: 'TBO',
                            roomCode: room.roomCode.slice(0, 50),
                            roomName: room.roomName.slice(0, 255),
                            description: room.description,
                            roomSizeSqft: room.roomSizeSqft,
                            roomSizeSqm: room.roomSizeSqm,
                            bedType: room.bedType?.slice(0, 255) ?? null,
                            roomView: room.roomView?.slice(0, 255) ?? null,
                            maxAdults: room.maxAdults,
                            maxPax: room.maxPax,
                            roomImages: room.roomImages,
                        });
                    }

                    localProcessed++;
                } catch (innerErr) {
                    this.logger.error(`Error processing details for hotel ${details.HotelCode}: ${innerErr.message}`);
                    localFailed++;
                }
            }

            const entityManager: EntityManager = this.hotelMasterRepository.manager;
            await entityManager.transaction(async (transactionalEntityManager) => {
                if (codes.length > 0) {
                    await transactionalEntityManager.delete(TboHotelImagesEntity, { hotelCode: In(codes) });
                    // Rooms are re-written from this response
                    await transactionalEntityManager.delete(TboHotelRoomContentEntity, { hotelCode: In(codes), supplierCode: 'TBO' });
                }
                for (let r = 0; r < roomContentEntities.length; r += HotelDumpService.ROOM_INSERT_CHUNK) {
                    await transactionalEntityManager.insert(
                        TboHotelRoomContentEntity,
                        roomContentEntities.slice(r, r + HotelDumpService.ROOM_INSERT_CHUNK) as any[],
                    );
                }

                if (hotelEntities.length > 0) {
                     await transactionalEntityManager.save(HotelMasterEntity, hotelEntities);
                }
                if (hotelContentEntities.length > 0) {
                     await transactionalEntityManager.save(TboHotelContentEntity, hotelContentEntities);
                }
                if (hotelAdditionalDetailsEntities.length > 0) {
                     await transactionalEntityManager.save(TboHotelAdditionalDetailsEntity, hotelAdditionalDetailsEntities);
                }
                if (hotelImagesEntities.length > 0) {
                     await transactionalEntityManager.save(TboHotelImagesEntity, hotelImagesEntities);
                }
            });

            return { success: true, processed: localProcessed, failed: localFailed, notFound: notFoundCodes.length };
        } catch (e) {
            this.logger.warn(`API call failed for batch: ${e.message}`);
            return { success: false, processed: 0, failed: 0, notFound: 0 };
        }
    }

    /**
     * PENDING hotels, optionally limited to one country (country codes are stored in mixed case).
     * refresh: every hotel (of that country, if given), PENDING or COMPLETE. city: only hotels whose city contains this text.
     */
    private hotelsToProcessWhere(countryCode?: string, refresh = false, city?: string): FindOptionsWhere<TboHotelAdditionalDetailsEntity> {
        const where: FindOptionsWhere<TboHotelAdditionalDetailsEntity> = refresh ? {} : { status: 'PENDING' };
        if (countryCode) {
            where.countryCode = In([countryCode.toUpperCase(), countryCode.toLowerCase()]);
        }
        // City names are stored in many spellings ("New Delhi", "NEW DELHI", "Delhi"), so match case-insensitively on a part
        const cityText = city?.trim().replace(/[%_\\]/g, '');
        if (cityText) {
            where.city = ILike(`%${cityText}%`);
        }
        return where;
    }

    private parseHotelRating(rating: string): number {
        switch (rating) {
            case 'OneStar':
                return 1;
            case 'TwoStar':
                return 2;
            case 'ThreeStar':
                return 3;
            case 'FourStar':
                return 4;
            case 'FiveStar':
                return 5;
            default:
                return 0;
        }
    } 

 


    private createAmenitiesCode(name) {
        return name
            .trim()                // remove spaces at start/end
            .toLowerCase()         // make it lowercase
            .replace(/\s+/g, '_')  // replace spaces with underscores
            .replace(/[^a-z0-9_]/g, ''); // remove non-alphanumeric characters
    }
}




