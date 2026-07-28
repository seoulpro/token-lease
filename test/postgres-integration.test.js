import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { Pool } from "pg";

import {
  PostgresTokenLeaseStore,
  TokenLeaseError,
  TokenLeaseLedger,
} from "../src/index.js";

const databaseUrl = process.env.TOKEN_LEASE_DATABASE_URL;

test(
  "PostgreSQL persists state and serializes competing ledgers",
  { skip: databaseUrl === undefined, timeout: 20_000 },
  async () => {
    const schema = `token_lease_test_${randomUUID().replaceAll("-", "")}`;
    const quotedSchema = `"${schema}"`;
    const admin = new Pool({ connectionString: databaseUrl, max: 1 });
    let pool;

    try {
      await admin.query(`CREATE SCHEMA ${quotedSchema}`);
      pool = new Pool({
        connectionString: databaseUrl,
        max: 4,
        options: `-c search_path=${schema}`,
      });
      const schemaSql = await readFile(
        new URL("../schema/postgres.sql", import.meta.url),
        "utf8"
      );
      await pool.query(schemaSql);

      let nextId = 0;
      const createLedger = () =>
        new TokenLeaseLedger({
          store: new PostgresTokenLeaseStore(pool),
          clock: () => 1_000,
          idFactory: () => `lease-${++nextId}`,
        });
      const left = createLedger();
      const right = createLedger();
      await left.openBucket({ bucket: "shared", limit: 100 });

      const attempts = await Promise.allSettled([
        left.reserve({
          bucket: "shared",
          requestKey: "left",
          fingerprint: "left",
          tokens: 60,
        }),
        right.reserve({
          bucket: "shared",
          requestKey: "right",
          fingerprint: "right",
          tokens: 60,
        }),
      ]);
      assert.equal(
        attempts.filter(({ status }) => status === "fulfilled").length,
        1
      );
      const rejected = attempts.find(({ status }) => status === "rejected");
      assert.equal(rejected?.status, "rejected");
      assert.ok(rejected.reason instanceof TokenLeaseError);
      assert.equal(rejected.reason.code, "budget_exceeded");

      const persisted = await createLedger().inspect({ bucket: "shared" });
      assert.equal(persisted.reservedTokens, 60);
      assert.equal(persisted.availableTokens, 40);
      assert.equal(persisted.leases.length, 1);

      const row = await pool.query(
        "SELECT revision, state FROM token_lease_buckets WHERE bucket_key = $1",
        ["shared"]
      );
      assert.equal(row.rowCount, 1);
      assert.equal(Number(row.rows[0].revision), persisted.revision);
      assert.equal(row.rows[0].state.bucket, "shared");
    } finally {
      if (pool !== undefined) await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
      await admin.end();
    }
  }
);
