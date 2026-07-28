CREATE TABLE token_lease_buckets (
  bucket_key text PRIMARY KEY,
  revision bigint NOT NULL DEFAULT 1,
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT token_lease_revision_range
    CHECK (revision BETWEEN 1 AND 9007199254740991),
  CONSTRAINT token_lease_state_object
    CHECK (jsonb_typeof(state) = 'object'),
  CONSTRAINT token_lease_state_bucket
    CHECK (
      state ? 'bucket'
      AND jsonb_typeof(state -> 'bucket') = 'string'
      AND state ->> 'bucket' = bucket_key
    ),
  CONSTRAINT token_lease_state_revision
    CHECK (
      state ? 'revision'
      AND jsonb_typeof(state -> 'revision') = 'number'
      AND state ->> 'revision' ~ '^(0|[1-9][0-9]*)$'
      AND (state ->> 'revision')::numeric = revision
    )
);
