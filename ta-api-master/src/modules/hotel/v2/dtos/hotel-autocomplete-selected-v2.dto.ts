import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, Length, MaxLength } from 'class-validator';

const trim = ({ value }) => (typeof value === 'string' ? value.trim() : value);
const trimUpper = ({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value);

/** The user picked a city suggestion of the v2 hotel autocomplete */
export class HotelAutocompleteSelectedV2Dto {
    @ApiProperty({ description: 'cityName of the picked city suggestion', example: 'bangalore' })
    @Transform(trim)
    @IsString()
    @IsNotEmpty()
    @MaxLength(150)
    cityName: string;

    @ApiProperty({ description: 'countryCode of the picked city suggestion (ISO 2 letter)', example: 'IN' })
    @Transform(trimUpper)
    @IsString()
    @Length(2, 2)
    countryCode: string;

    @ApiProperty({ description: 'Country of the user (ISO 2 letter). Same value as `user_location` of the autocomplete call', example: 'IN' })
    @Transform(trimUpper)
    @IsString()
    @Length(2, 2)
    user_location: string;
}
