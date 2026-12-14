-- Index used by the v2 autocomplete hotel lookup for very common words ("the", "hotel"):
-- it reads the best-rated hotels first (5 stars, then 4, ...) and stops at 20, instead of ranking every match.
-- Run manually where DATABASE_SYNC is false. With DATABASE_SYNC=true TypeORM creates it (declared on TboHotelListEntity).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tbo_hotel_list_star_rating ON tbo_hotel_list (star_rating);
ANALYZE tbo_hotel_list;
