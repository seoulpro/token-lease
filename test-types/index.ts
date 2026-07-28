import {
  InMemoryTokenLeaseStore,
  PostgresTokenLeaseStore,
  TokenLeaseError,
  TokenLeaseLedger,
  assertStoredBucket,
  type BucketSnapshot,
  type PostgresPoolLike,
  type StoredBucket,
  type TokenLeaseStore,
} from "token-lease";

const memory: TokenLeaseStore = new InMemoryTokenLeaseStore();
const ledger = new TokenLeaseLedger({
  store: memory,
  clock: () => Date.now(),
  idFactory: () => "lease-1",
  defaultTtlMs: 1_000,
  maxTtlMs: 60_000,
  maxLeasesPerBucket: 100,
});

const opened: Promise<BucketSnapshot> = ledger.openBucket({
  bucket: "daily",
  limit: 100,
});
void opened;
void ledger.setLimit({ bucket: "daily", expectedLimit: 100, limit: 200 });
void ledger.reserve({
  bucket: "daily",
  requestKey: "request-1",
  fingerprint: "payload-hash",
  tokens: 20,
  ttlMs: 5_000,
});
void ledger.commit({
  bucket: "daily",
  leaseId: "lease-1",
  actualTokens: 18,
});
void ledger.release({ bucket: "daily", leaseId: "lease-1" });
void ledger.reapExpired({ bucket: "daily" });
void ledger.inspect({ bucket: "daily" });

declare const pool: PostgresPoolLike;
const postgres: TokenLeaseStore = new PostgresTokenLeaseStore(pool);
void postgres;

declare const unknownState: unknown;
assertStoredBucket(unknownState);
const stored: StoredBucket = unknownState;
void stored;

const error = new TokenLeaseError("example", "Example error", { retry: false });
const code: string = error.code;
const retry = error.details.retry;
void code;
void retry;

// @ts-expect-error tokens must be numeric
void ledger.reserve({ bucket: "daily", requestKey: "x", fingerprint: "y", tokens: "20" });

// @ts-expect-error bucket is required
void ledger.inspect({});
