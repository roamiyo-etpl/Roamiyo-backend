import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, Index } from 'typeorm';

/**
 * Hotelbeds Hotel Room Content Entity - Stores room details and configurations from Hotelbeds Content API
 * @author Pravin Suthar - 25-09-2025
 */
@Entity('tbo_hotel_room_content')
@Index(['hotelCode', 'supplierCode'])
@Index(['hotelCode', 'roomCode'])
@Index(['roomCode', 'typeCode'])
export class TboHotelRoomContentEntity {
    @PrimaryGeneratedColumn('uuid')
    id: string;

    @Column({ name: 'hotel_code', type: 'varchar', length: 50 })
    hotelCode: string;

    @Column({ name: 'supplier_code', type: 'varchar', length: 50 })
    supplierCode: string;

    @Column({ name: 'room_code', type: 'varchar', length: 50 })
    roomCode: string;

    @Column({ name: 'is_parent_room', type: 'boolean', default: false })
    isParentRoom: boolean;

    @Column({ name: 'min_pax', type: 'int', nullable: true })
    minPax: number;

    @Column({ name: 'max_pax', type: 'int', nullable: true })
    maxPax: number | null;

    @Column({ name: 'max_adults', type: 'int', nullable: true })
    maxAdults: number | null;

    @Column({ name: 'max_children', type: 'int', nullable: true })
    maxChildren: number;

    @Column({ name: 'min_adults', type: 'int', nullable: true })
    minAdults: number;

    @Column({ name: 'description', type: 'text', nullable: true })
    description: string | null;

    @Column({ name: 'type_code', type: 'varchar', length: 50, nullable: true })
    typeCode: string;

    @Column({ name: 'type_description', type: 'varchar', length: 255, nullable: true })
    typeDescription: string;

    @Column({ name: 'characteristic_code', type: 'varchar', length: 50, nullable: true })
    characteristicCode: string;

    @Column({ name: 'characteristic_description', type: 'varchar', length: 255, nullable: true })
    characteristicDescription: string;

    @Column({ name: 'room_facilities', type: 'jsonb', nullable: true })
    roomFacilities: [];

    @Column({ name: 'room_stays', type: 'jsonb', nullable: true })
    roomStays: [];

    @Column({ name: 'pms_room_code', type: 'varchar', length: 100, nullable: true })
    pmsRoomCode: string;

    /** TBO RoomDetails[].RoomName */
    @Column({ name: 'room_name', type: 'varchar', length: 255, nullable: true })
    roomName: string;

    @Column({ name: 'room_size_sqft', type: 'int', nullable: true })
    roomSizeSqft: number | null;

    @Column({ name: 'room_size_sqm', type: 'int', nullable: true })
    roomSizeSqm: number | null;

    /** e.g. "1 King Bed or 2 Twin Beds" */
    @Column({ name: 'bed_type', type: 'varchar', length: 255, nullable: true })
    bedType: string | null;

    /** e.g. "sea view" */
    @Column({ name: 'room_view', type: 'varchar', length: 255, nullable: true })
    roomView: string | null;

    /** TBO RoomDetails[].imageURL (duplicates removed) */
    @Column({ name: 'room_images', type: 'jsonb', nullable: true })
    roomImages: string[] | null;

    @CreateDateColumn({ name: 'created_at', type: 'timestamptz', nullable: true })
    createdAt: Date;

    @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz', nullable: true })
    updatedAt: Date;
}
