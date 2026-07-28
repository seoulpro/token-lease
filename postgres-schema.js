/**
 * File URL for the PostgreSQL schema shipped with this package.
 */
export const postgresSchemaUrl = new URL(
  "./schema/postgres.sql",
  import.meta.url
).href;
