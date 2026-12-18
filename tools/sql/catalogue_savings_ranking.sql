BEGIN;

CREATE TABLE IF NOT EXISTS catalogue_savings_refresh (
    id integer PRIMARY KEY CHECK (id = 1),
    version bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS catalogue_savings_snapshot (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at timestamptz NOT NULL,
    valid_until_utc timestamptz NOT NULL,
    request_version bigint NOT NULL,
    total integer NOT NULL CHECK (total >= 0),
    ranked_count integer NOT NULL CHECK (ranked_count BETWEEN 0 AND total)
);

CREATE TABLE IF NOT EXISTS catalogue_savings_entry (
    snapshot_id bigint NOT NULL REFERENCES catalogue_savings_snapshot (id) ON DELETE CASCADE,
    position integer NOT NULL CHECK (position > 0),
    product_id uuid NOT NULL,
    other_product_id uuid,
    other_product_name text,
    other_shop_type integer CHECK (other_shop_type IN (0, 1)),
    own_price_cents integer,
    other_price_cents integer,
    own_catalogue_region text,
    other_catalogue_region text,
    CHECK (other_product_id IS NULL OR other_product_id <> product_id),
    CHECK ((own_price_cents IS NULL AND other_price_cents IS NULL AND other_product_id IS NULL)
           OR (own_price_cents > 0 AND other_price_cents > own_price_cents AND other_product_id IS NOT NULL)),
    PRIMARY KEY (snapshot_id, position),
    UNIQUE (snapshot_id, product_id)
);

ALTER TABLE catalogue_savings_refresh ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalogue_savings_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalogue_savings_entry ENABLE ROW LEVEL SECURITY;

COMMIT;
