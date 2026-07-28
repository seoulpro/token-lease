CREATE TABLE token_lease_buckets (
  bucket_key text PRIMARY KEY,
  revision bigint NOT NULL DEFAULT 1,
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(state) = 'object')
);
