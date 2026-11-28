export type LeaseState = "reserved" | "unresolved" | "committed" | "released" | "expired";

export interface LeaseSnapshot {
  id: string;
  state: LeaseState;
  reservedTokens: number;
  actualTokens: number | null;
  createdAt: number;
  expiresAt: number;
  unresolvedAt?: number;
  settledAt: number | null;
}

export interface BucketSnapshot {
  bucket: string;
  limit: number;
  usedTokens: number;
  reservedTokens: number;
  availableTokens: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
  leases: LeaseSnapshot[];
}

export interface LeaseResult {
  lease: LeaseSnapshot;
  bucket: BucketSnapshot;
}

export interface ReapResult {
  expiredLeaseIds: string[];
  bucket: BucketSnapshot;
}

export interface StoredLease {
  id: string;
  requestHash: string;
  fingerprintHash: string;
  state: LeaseState;
  reservedTokens: number;
  actualTokens: number | null;
  createdAt: number;
  expiresAt: number;
  unresolvedAt?: number;
  settledAt: number | null;
}

export interface StoredRequest {
  leaseId: string;
  fingerprintHash: string;
}

export interface StoredBucket {
  schemaVersion: 1;
  bucket: string;
  limit: number;
  usedTokens: number;
  reservedTokens: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
  leases: Record<string, StoredLease>;
  requests: Record<string, StoredRequest>;
}

export interface StoreMutation<T> {
  state: StoredBucket | null;
  changed: boolean;
  result: T;
}

export interface TokenLeaseStore {
  mutate<T>(
    bucket: string,
    operation: (
      current: StoredBucket | null
    ) => StoreMutation<T> | Promise<StoreMutation<T>>
  ): Promise<Awaited<T>>;
  read(bucket: string): Promise<StoredBucket | null>;
}

export interface PostgresQueryResult {
  rows: Array<Record<string, unknown>>;
}

export interface PostgresClientLike {
  query(sql: string, values?: readonly unknown[]): Promise<PostgresQueryResult>;
  release(error?: Error | boolean): void;
  on?(
    event: "error",
    listener: (error: Error) => void
  ): unknown;
  removeListener?(
    event: "error",
    listener: (error: Error) => void
  ): unknown;
}

export interface PostgresPoolLike {
  connect(): Promise<PostgresClientLike>;
}

export interface TokenLeaseLedgerOptions {
  store?: TokenLeaseStore;
  clock?: () => number;
  idFactory?: () => string;
  defaultTtlMs?: number;
  maxTtlMs?: number;
  maxLeasesPerBucket?: number;
}

export interface BucketInput {
  bucket: string;
}

export interface OpenBucketInput extends BucketInput {
  limit: number;
}

export interface SetLimitInput extends OpenBucketInput {
  expectedLimit: number;
}

export interface ReserveInput extends BucketInput {
  requestKey: string;
  fingerprint: string;
  tokens: number;
  ttlMs?: number;
}

export interface CommitInput extends BucketInput {
  leaseId: string;
  actualTokens: number;
}

export interface ReleaseInput extends BucketInput {
  leaseId: string;
}

export interface DomainSuccess<T> {
  ok: true;
  value: T;
}

export interface DomainFailure {
  ok: false;
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
  };
}

export type DomainResult<T> = DomainSuccess<T> | DomainFailure;

export class TokenLeaseError extends Error {
  constructor(code: string, message: string, details?: Record<string, unknown>);
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export class InMemoryTokenLeaseStore implements TokenLeaseStore {
  mutate<T>(
    bucket: string,
    operation: (
      current: StoredBucket | null
    ) => StoreMutation<T> | Promise<StoreMutation<T>>
  ): Promise<Awaited<T>>;
  read(bucket: string): Promise<StoredBucket | null>;
}

export class PostgresTokenLeaseStore implements TokenLeaseStore {
  constructor(pool: PostgresPoolLike);
  mutate<T>(
    bucket: string,
    operation: (
      current: StoredBucket | null
    ) => StoreMutation<T> | Promise<StoreMutation<T>>
  ): Promise<Awaited<T>>;
  read(bucket: string): Promise<StoredBucket | null>;
}

export class TokenLeaseLedger {
  constructor(options?: TokenLeaseLedgerOptions);
  openBucket(input: OpenBucketInput): Promise<BucketSnapshot>;
  setLimit(input: SetLimitInput): Promise<BucketSnapshot>;
  reserve(input: ReserveInput): Promise<LeaseResult>;
  commit(input: CommitInput): Promise<LeaseResult>;
  markUnresolved(input: ReleaseInput): Promise<LeaseResult>;
  release(input: ReleaseInput): Promise<LeaseResult>;
  reapExpired(input: BucketInput): Promise<ReapResult>;
  inspect(input: BucketInput): Promise<BucketSnapshot>;
}

export const STATE_SCHEMA_VERSION: 1;
export function assertStoredBucket(
  value: unknown,
  expectedBucket?: string
): asserts value is StoredBucket;
