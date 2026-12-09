import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsOptional, ValidateNested } from 'class-validator';
import { FiltersDto, HotelSearchFiltrationDto } from '../../search/dtos/hotel-search-filtration.dto';
import { MapBoundsDto } from './map-bounds.dto';

/** v1 filters + optional map bounds (v2 only) */
export class FiltersV2Dto extends FiltersDto {
    @ApiPropertyOptional({
        type: MapBoundsDto,
        description: 'Map view: only hotels of this searchReqId inside the visible map rectangle (no new supplier call)',
    })
    @IsOptional()
    @ValidateNested()
    @Type(() => MapBoundsDto)
    bounds?: MapBoundsDto;
}

export class HotelSearchFiltrationV2Dto extends HotelSearchFiltrationDto {
    @ApiPropertyOptional({ type: FiltersV2Dto })
    @IsOptional()
    @ValidateNested()
    @Type(() => FiltersV2Dto)
    declare filters?: FiltersV2Dto;
}
