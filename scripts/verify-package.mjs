import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temporaryDirectory = mkdtempSync(join(tmpdir(), "token-lease-package-"));

try {
  const packed = run("npm", [
    "pack",
    "--json",
    "--ignore-scripts",
    "--pack-destination",
    temporaryDirectory,
  ]);
  const packResult = JSON.parse(packed);
  assert.ok(Array.isArray(packResult) && packResult.length === 1);

  const packageEntry = packResult[0];
  assert.equal(packageEntry.name, "token-lease");
  const files = new Set(packageEntry.files.map(({ path }) => path));
  for (const expected of [
    "CHANGELOG.md",
    "CODE_OF_CONDUCT.md",
    "CONTRIBUTING.md",
    "LICENSE",
    "README.md",
    "SECURITY.md",
    "package.json",
    "postgres-schema.d.ts",
    "postgres-schema.js",
    "schema/postgres.sql",
    "src/errors.js",
    "src/index.d.ts",
    "src/index.js",
    "src/ledger.js",
    "src/memory-store.js",
    "src/postgres-store.js",
    "src/state.js",
    "src/store-contract.js",
  ]) {
    assert.ok(files.has(expected), `packed package is missing ${expected}`);
  }
  for (const path of files) {
    assert.doesNotMatch(path, /(^|\/)(?:test|test-types|scripts|\.github)\//u);
  }

  const tarball = join(temporaryDirectory, packageEntry.filename);
  const consumer = join(temporaryDirectory, "consumer");
  run("npm", [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--no-package-lock",
    "--prefix",
    consumer,
    tarball,
  ]);

  const smokeProgram = `
    import { readFile } from "node:fs/promises";
    import { TokenLeaseLedger } from "token-lease";
    import { postgresSchemaUrl } from "token-lease/postgres-schema";
    const schema = await readFile(new URL(postgresSchemaUrl), "utf8");
    if (!schema.includes("CREATE TABLE token_lease_buckets")) {
      throw new Error("packed package schema export is unreadable");
    }
    const ledger = new TokenLeaseLedger({
      clock: () => 1_000,
      idFactory: () => "smoke-lease"
    });
    await ledger.openBucket({ bucket: "smoke", limit: 10 });
    const reserved = await ledger.reserve({
      bucket: "smoke",
      requestKey: "request",
      fingerprint: "payload",
      tokens: 4
    });
    const committed = await ledger.commit({
      bucket: "smoke",
      leaseId: reserved.lease.id,
      actualTokens: 3
    });
    if (committed.bucket.usedTokens !== 3) {
      throw new Error("packed package returned unexpected usage");
    }
  `;
  const smoke = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", smokeProgram],
    {
      cwd: consumer,
      encoding: "utf8",
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    }
  );
  assert.equal(smoke.status, 0, smoke.stderr || smoke.stdout);

  const packageJson = JSON.parse(
    readFileSync(join(consumer, "node_modules/token-lease/package.json"), "utf8")
  );
  assert.deepEqual(packageJson.dependencies, undefined);
} finally {
  rmSync(temporaryDirectory, { recursive: true, force: true });
}

function run(command, arguments_) {
  const result = spawnSync(command, arguments_, {
    encoding: "utf8",
    env: { ...process.env, npm_config_update_notifier: "false" },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}
