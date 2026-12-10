/** Real baseline -> additive migration; no synthetic historical outbound messages or sender attribution. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { Client } from "pg";
import { localTestDatabaseUrl, testChildEnvironment, runCommand, withDisposableDatabase } from "./runner-utils.mjs";

const migration = "20261208170000_wazzup_message_history";
const fields = ["direction", "senderId", "senderName", "sentFromApp"];

test("Wazzup migration preserves every existing row, phone, timestamp and message ID and marks only known incoming facts", async () => {
  const base = localTestDatabaseUrl(process.env.DATABASE_URL);
  const admin = new Client({ connectionString: base.toString() });
  await admin.connect();
  try {
    await withDisposableDatabase(admin, base.toString(), "oxus_wazzup_migration", async (url: string) => {
      const directory = await mkdtemp(join(tmpdir(), "oxus-wazzup-migration-"));
      const db = new Client({ connectionString: url });
      await db.connect();
      try {
        const env = testChildEnvironment(url);
        const migrations = resolve("src/prisma/migrations");
        await cp(migrations, join(directory, "migrations"), { recursive: true });
        await rm(join(directory, "migrations", migration), { recursive: true });
        const config = join(directory, "prisma.config.mjs");
        await writeFile(
          config,
          `import { defineConfig } from ${JSON.stringify(pathToFileURL(resolve("node_modules/prisma/config.js")).href)};\nexport default defineConfig(${JSON.stringify({ schema: resolve("src/prisma/schema.prisma"), migrations: { path: join(directory, "migrations") }, datasource: { url } })});\n`,
        );
        const migrate = () => runCommand(["node_modules/prisma/build/index.js", "migrate", "deploy", "--config", config], env);
        migrate();
        assert.equal(
          (await db.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='WazzupInboundMessage' AND column_name=ANY($1)`, [fields])).rows[0].n,
          0,
        );
        const channel = randomUUID();
        const ids = [randomUUID(), randomUUID(), randomUUID()];
        const at = new Date("2026-01-01T00:00:00.000Z");
        for (const [index, id] of ids.entries()) {
          await db.query(
            `INSERT INTO "WazzupInboundMessage" ("messageId","channelId","phoneNumber","occurredAt","type","text","contentUri","receivedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [
              id,
              channel,
              "+77000000001",
              at,
              index === 0 ? "text" : "document",
              index === 0 ? "Original private message" : null,
              index === 0
                ? null
                : index === 1
                  ? "https://store.wazzup24.com/e51159999e0046d628b3924161d411e5812d2546/?filename=original.pdf"
                  : "https://legacy.example.test/private?token=old-secret",
              new Date(+at + 60000),
            ],
          );
        }
        // Historical contacts are not assigned to a particular child by the migration.
        await db.query(`INSERT INTO "Lead" ("originSourceId","phone_number","studentName","updatedAt") SELECT id,$1,$2,$3 FROM "LeadSource" WHERE code='whatsapp'`, [
          "+77000000001",
          "Child one",
          at,
        ]);
        await db.query(`INSERT INTO "Lead" ("originSourceId","phone_number","studentName","updatedAt") SELECT id,$1,$2,$3 FROM "LeadSource" WHERE code='whatsapp'`, [
          "+77000000001",
          "Child two",
          at,
        ]);
        const tables = (await db.query(`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'_prisma_migrations' ORDER BY tablename`)).rows.map(
          r => r.tablename as string,
        );
        const snapshot = async () => {
          const result: Record<string, string[]> = {};
          for (const table of tables) {
            result[table] = (
              await db.query(
                `SELECT (to_jsonb(t) ${table === "WazzupInboundMessage" ? "- $1::text[]" : ""})::text AS content FROM "${table}" t ORDER BY 1`,
                table === "WazzupInboundMessage" ? [fields] : [],
              )
            ).rows.map(r => r.content as string);
          }
          return result;
        };
        const before = await snapshot();
        await cp(join(migrations, migration), join(directory, "migrations", migration), { recursive: true });
        migrate();
        const after = await snapshot();
        assert.deepEqual(after, before, "All existing fields, rows and relationships remain identical");
        const messages = (await db.query(`SELECT * FROM "WazzupInboundMessage" ORDER BY "messageId"`)).rows;
        assert.equal(messages.length, 3);
        assert.deepEqual(messages.map(m => m.messageId).sort(), ids.sort());
        for (const message of messages) {
          assert.equal(message.direction, "INBOUND");
          for (const key of fields.slice(1)) assert.equal(message[key], null);
        }
        migrate();
        assert.deepEqual(await snapshot(), after);
        assert.equal(
          (await db.query(`SELECT count(*)::int AS n FROM "_prisma_migrations" WHERE finished_at IS NOT NULL`)).rows[0].n,
          (await readdir(migrations, { withFileTypes: true })).filter(e => e.isDirectory()).length,
        );
        runCommand(
          ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-config-datasource", "--to-schema", "src/prisma/schema.prisma", "--exit-code", "--config", config],
          env,
        );
        const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
        console.log(JSON.stringify({ tablesChecked: tables.length, legacyMessagesChecked: messages.length, sha256Before: digest(before), sha256After: digest(after) }));
      } finally {
        await db.end();
        await rm(directory, { recursive: true, force: true });
      }
    });
  } finally {
    await admin.end();
  }
});
