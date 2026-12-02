import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsNotEmpty, IsNumber, Max, Min, ValidateNested } from 'class-validator';

export class MapPointDto {
    @ApiProperty({ description: 'Latitude', example: 28.76 })
    @Type(() => Number)
    @IsNumber()
    @Min(-90)
    @Max(90)
    lat: number;

    @ApiProperty({ description: 'Longitude', example: 77.2 })
    @Type(() => Number)
    @IsNumber()
    @Min(-180)
    @Max(180)
    lng: number;
}

/**
 * Visible map rectangle: ne = top-right corner, sw = bottom-left corner.
 * A hotel is inside when sw.lat <= lat <= ne.lat and sw.lng <= lng <= ne.lng.
 */
export class MapBoundsDto {
    @ApiProperty({ type: MapPointDto, description: 'Top-right (north-east) corner', example: { lat: 28.76, lng: 77.2 } })
    @IsNotEmpty()
    @ValidateNested()
    @Type(() => MapPointDto)
    ne: MapPointDto;

    @ApiProperty({ type: MapPointDto, description: 'Bottom-left (south-west) corner', example: { lat: 28.715, lng: 77.14 } })
    @IsNotEmpty()
    @ValidateNested()
    @Type(() => MapPointDto)
    sw: MapPointDto;
}
