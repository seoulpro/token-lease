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
  "PostgreSQL persists state, survives faults, and serializes competing ledgers",
  { skip: databaseUrl === undefined, timeout: 30_000 },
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

      await left.openBucket({ bucket: "idempotent", limit: 100 });
      const repeated = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          (index % 2 === 0 ? left : right).reserve({
            bucket: "idempotent",
            requestKey: "one-request",
            fingerprint: "one-payload",
            tokens: 40,
          })
        )
      );
      assert.equal(new Set(repeated.map(({ lease }) => lease.id)).size, 1);
      assert.equal(repeated.at(-1)?.bucket.reservedTokens, 40);

      const submitted = { bucket: "idempotent", leaseId: repeated[0].lease.id };
      const held = await left.markUnresolved(submitted);
      assert.deepEqual(await createLedger().markUnresolved(submitted), held);
      assert.equal(held.bucket.reservedTokens, 40);

      const idempotentCommits = await Promise.all([
        left.commit({
          bucket: "idempotent",
          leaseId: repeated[0].lease.id,
          actualTokens: 35,
        }),
        right.commit({
          bucket: "idempotent",
          leaseId: repeated[0].lease.id,
          actualTokens: 35,
        }),
      ]);
      assert.deepEqual(idempotentCommits[0], idempotentCommits[1]);

      await left.openBucket({ bucket: "settlement-race", limit: 20 });
      const racingLease = await left.reserve({
        bucket: "settlement-race",
        requestKey: "race",
        fingerprint: "race",
        tokens: 10,
      });
      const settlements = await Promise.allSettled([
        left.commit({
          bucket: "settlement-race",
          leaseId: racingLease.lease.id,
          actualTokens: 7,
        }),
        right.release({
          bucket: "settlement-race",
          leaseId: racingLease.lease.id,
        }),
      ]);
      assert.equal(
        settlements.filter(({ status }) => status === "fulfilled").length,
        1
      );
      const settlementSnapshot = await left.inspect({
        bucket: "settlement-race",
      });
      assert.equal(settlementSnapshot.reservedTokens, 0);
      assert.equal(
        settlementSnapshot.usedTokens + settlementSnapshot.reservedTokens <=
          settlementSnapshot.limit,
        true
      );

      await left.openBucket({ bucket: "limit-race", limit: 100 });
      const limitRace = await Promise.allSettled([
        left.reserve({
          bucket: "limit-race",
          requestKey: "reserve",
          fingerprint: "reserve",
          tokens: 80,
        }),
        right.setLimit({
          bucket: "limit-race",
          expectedLimit: 100,
          limit: 50,
        }),
      ]);
      assert.equal(
        limitRace.filter(({ status }) => status === "fulfilled").length,
        1
      );
      const limitSnapshot = await left.inspect({ bucket: "limit-race" });
      assert.equal(
        limitSnapshot.usedTokens + limitSnapshot.reservedTokens <=
          limitSnapshot.limit,
        true
      );

      await assert.rejects(
        pool.query(
          "UPDATE token_lease_buckets SET revision = revision + 1 " +
            "WHERE bucket_key = $1",
          ["shared"]
        ),
        (error) => error?.code === "23514"
      );
      assert.equal(
        (await left.inspect({ bucket: "shared" })).revision,
        persisted.revision
      );

      await left.openBucket({
        bucket: "numeric-corruption",
        limit: Number.MAX_SAFE_INTEGER,
      });
      await pool.query(
        "UPDATE token_lease_buckets " +
          "SET state = jsonb_set(state, '{limit}', " +
          "'9007199254740991.1'::jsonb) WHERE bucket_key = $1",
        ["numeric-corruption"]
      );
      await assert.rejects(
        left.inspect({ bucket: "numeric-corruption" }),
        (error) =>
          error instanceof TokenLeaseError && error.code === "state_corrupt"
      );

      await left.openBucket({ bucket: "timestamps", limit: 10 });
      const beforeLock = Promise.withResolvers();
      const continueLock = Promise.withResolvers();
      let delayLock = true;
      const delayedPool = {
        async connect() {
          const client = await pool.connect();
          return {
            async query(sql, values) {
              if (delayLock && sql.includes("pg_advisory_xact_lock")) {
                delayLock = false;
                beforeLock.resolve();
                await continueLock.promise;
              }
              return client.query(sql, values);
            },
            release(error) {
              client.release(error);
            },
            on(event, listener) {
              client.on(event, listener);
            },
            removeListener(event, listener) {
              client.removeListener(event, listener);
            },
          };
        },
      };
      const delayedLedger = new TokenLeaseLedger({
        store: new PostgresTokenLeaseStore(delayedPool),
        clock: () => 1_000,
      });
      const delayedChange = delayedLedger.setLimit({
        bucket: "timestamps",
        expectedLimit: 11,
        limit: 12,
      });
      try {
        await beforeLock.promise;
        await right.setLimit({
          bucket: "timestamps",
          expectedLimit: 10,
          limit: 11,
        });
        const laterTimestamp = await pool.query(
          "SELECT updated_at FROM token_lease_buckets WHERE bucket_key = $1",
          ["timestamps"]
        );
        continueLock.resolve();
        await delayedChange;
        const finalTimestamp = await pool.query(
          "SELECT updated_at FROM token_lease_buckets WHERE bucket_key = $1",
          ["timestamps"]
        );
        assert.ok(
          finalTimestamp.rows[0].updated_at >=
            laterTimestamp.rows[0].updated_at
        );
      } finally {
        continueLock.resolve();
        await delayedChange.catch(() => {});
      }

      const beforeFaultWrite = Promise.withResolvers();
      const continueFaultWrite = Promise.withResolvers();
      const clientErrored = Promise.withResolvers();
      let backendPid;
      let listenerAttached = false;
      let pauseWrite = true;
      const listenerWrappers = new Map();
      const faultPool = {
        async connect() {
          const client = await pool.connect();
          return {
            async query(sql, values) {
              const result = await client.query(sql, values);
              if (sql === "BEGIN") {
                const pid = await client.query(
                  "SELECT pg_backend_pid() AS pid"
                );
                backendPid = pid.rows[0].pid;
              }
              if (pauseWrite && sql.includes("INSERT INTO token_lease_buckets")) {
                pauseWrite = false;
                beforeFaultWrite.resolve();
                await continueFaultWrite.promise;
              }
              return result;
            },
            release(error) {
              client.release(error);
            },
            on(event, listener) {
              listenerAttached = true;
              const wrapped = (error) => {
                clientErrored.resolve(error);
                listener(error);
              };
              listenerWrappers.set(listener, wrapped);
              client.on(event, wrapped);
            },
            removeListener(event, listener) {
              const wrapped = listenerWrappers.get(listener) ?? listener;
              client.removeListener(event, wrapped);
              listenerWrappers.delete(listener);
            },
          };
        },
      };
      const faultLedger = new TokenLeaseLedger({
        store: new PostgresTokenLeaseStore(faultPool),
        clock: () => 1_000,
      });
      const interrupted = faultLedger.openBucket({
        bucket: "connection-fault",
        limit: 10,
      });
      try {
        await beforeFaultWrite.promise;
        assert.equal(listenerAttached, true);
        const terminated = await admin.query(
          "SELECT pg_terminate_backend($1) AS terminated",
          [backendPid]
        );
        assert.equal(terminated.rows[0].terminated, true);
        await clientErrored.promise;
        continueFaultWrite.resolve();
        await assert.rejects(interrupted);
      } finally {
        continueFaultWrite.resolve();
        await interrupted.catch(() => {});
      }

      const recovered = await createLedger().openBucket({
        bucket: "connection-fault",
        limit: 10,
      });
      assert.equal(recovered.revision, 1);
    } finally {
      if (pool !== undefined) await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
      await admin.end();
    }
  }
);
