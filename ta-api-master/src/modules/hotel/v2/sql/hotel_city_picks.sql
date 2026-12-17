-- Run manually where DATABASE_SYNC is false. With DATABASE_SYNC=true TypeORM creates the same table.
CREATE TABLE IF NOT EXISTS hotel_city_picks (
    city_key      varchar(200) NOT NULL,
    user_country  varchar(10)  NOT NULL,
    pick_count    integer      NOT NULL DEFAULT 0,
    updated_at    timestamptz  NOT NULL DEFAULT now(),
    PRIMARY KEY (city_key, user_country)
);
