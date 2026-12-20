// Own a loopback-only MinIO and per-suite PostgreSQL databases. No project .env or remote services.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { localTestDatabaseUrl, testChildEnvironment, withDisposableDatabase, runCommand } from "./runner-utils.mjs";
const base = localTestDatabaseUrl(process.env.DATABASE_URL);
const owner = randomUUID(),
  image = "oxus-student-documents-minio-test:2025-10-15";
const suites = process.argv.slice(2);
assert(
  suites.length && suites.every(path => /^test\/(?:crm-tasks-http|sales-comments-http|student-document-storage|document-private-api|document-staff-api)\.test\.ts$/.test(path)),
  "Choose an allowed storage suite",
);
const docker = args => {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const key = `test-${randomUUID()}`,
  secret = randomUUID();
let container;
const admin = new Client({ connectionString: base.toString() });
try {
  docker(["build", "-f", "test/minio.Dockerfile", "-t", image, "test"]);
  container = docker([
    "create",
    "--name",
    `oxus-comment-test-${owner}`,
    "--label",
    `oxus.storage-test-owner=${owner}`,
    "--publish",
    "127.0.0.1::9000",
    "--tmpfs",
    "/data:rw,uid=1000,gid=1000",
    "--env",
    `MINIO_ROOT_USER=${key}`,
    "--env",
    `MINIO_ROOT_PASSWORD=${secret}`,
    image,
  ]);
  assert(/^[a-f0-9]{64}$/.test(container));
  docker(["start", container]);
  const binding = docker(["port", container, "9000/tcp"]);
  assert(/^127\.0\.0\.1:\d+$/.test(binding));
  const endpoint = `http://${binding}`;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${endpoint}/minio/health/ready`, { signal: AbortSignal.timeout(1000) });
      await r.body?.cancel();
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      /* The owned MinIO may still be starting. */
    }
    await delay(200);
  }
  assert(ready, "Test MinIO did not start");
  await admin.connect();
  for (const suite of suites) {
    console.log(`Storage integration: ${suite}`);
    await withDisposableDatabase(admin, base, "oxus_comments", async url => {
      const env = { ...testChildEnvironment(url), MINIO_TEST_ENDPOINT: endpoint, MINIO_TEST_ACCESS_KEY: key, MINIO_TEST_SECRET_KEY: secret, MINIO_TEST_RUN_ID: owner };
      runCommand(["node_modules/prisma/build/index.js", "migrate", "deploy"], env);
      runCommand(["--import", "tsx", "--test", "--test-concurrency=1", suite], env);
    });
  }
} finally {
  await admin.end();
  if (container) {
    assert.equal(docker(["inspect", "--format", '{{index .Config.Labels "oxus.storage-test-owner"}}', container]), owner);
    docker(["rm", "--force", "--volumes", container]);
  }
}
