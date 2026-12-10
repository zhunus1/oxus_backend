/** Applies the actual baseline and new migration to synthetic data in an owned PostgreSQL database. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { Client } from "pg";
import { localTestDatabaseUrl, testChildEnvironment, runCommand, withDisposableDatabase } from "./runner-utils.mjs";

const migration = "20261208150000_sales_deal_task_reminders";
const newColumns = ["requestId", "reminderOffsets"];

test("deal-task migration preserves tasks, callbacks, deadlines, sent/pending notifications and all related data", async () => {
  const base = localTestDatabaseUrl(process.env.DATABASE_URL);
  const admin = new Client({ connectionString: base.toString() });
  await admin.connect();
  try {
    await withDisposableDatabase(admin, base.toString(), "oxus_task_migration", async (url: string) => {
      const directory = await mkdtemp(join(tmpdir(), "oxus-deal-migration-"));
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
          (await db.query(`SELECT count(*)::int AS count FROM information_schema.columns WHERE table_name='LeadTask' AND column_name=ANY($1)`, [newColumns])).rows[0].count,
          0,
        );
        const insert = async (table: string, data: Record<string, unknown>) => {
          const keys = Object.keys(data);
          return (
            await db.query(
              `INSERT INTO "${table}" (${keys.map(key => `"${key}"`).join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING *`,
              Object.values(data),
            )
          ).rows[0];
        };
        const at = new Date("2026-01-12T06:30:00.000Z");
        const future = new Date("2027-01-12T06:30:00.000Z");
        const user = async (code: string) => {
          await db.query(`INSERT INTO "Role" (code,name) VALUES ($1,$1) ON CONFLICT (code) DO NOTHING`, [code]);
          const roleId = (await db.query(`SELECT id FROM "Role" WHERE code=$1`, [code])).rows[0].id;
          return insert("User", { firstname: "Migration", lastname: "Fixture", email: `${randomUUID()}@example.test`, password: "unused", roleId, updatedAt: at });
        };
        const manager = await user("SALES_MANAGER"),
          expert = await user("EXPERT"),
          student = await user("STUDENT");
        const source = (await db.query(`SELECT id FROM "LeadSource" WHERE code='school-base'`)).rows[0].id;
        const contract = await insert("Contract", {
          id: randomUUID(),
          contractNumber: randomUUID(),
          studentId: student.id,
          subscriptionTier: "EXPERT_MENTORSHIP",
          status: "SIGNED",
          price: 1000,
          currency: "KZT",
          studentSignedAt: at,
          expertSignedAt: at,
          paidAt: at,
          supportStartedAt: at,
          scanFileKey: "private/historical.pdf",
          updatedAt: at,
        });
        const paid = await insert("Lead", {
          phone_number: "+77000000001",
          displayName: "Parent",
          studentName: "First child",
          studentId: student.id,
          originSourceId: source,
          assignedSalesManagerId: manager.id,
          assignedExpertUserId: expert.id,
          acceptedAt: at,
          status: "CONVERTED",
          salesStage: "PREPAYMENT_RECEIVED",
          contractId: contract.id,
          expertStartedAt: at,
          targetCountriesOverride: "[1,2]",
          updatedAt: at,
        });
        const booked = await insert("Lead", {
          phone_number: "+77000000001",
          studentName: "Second child",
          originSourceId: source,
          assignedSalesManagerId: manager.id,
          assignedExpertUserId: expert.id,
          salesStage: "CONSULTATION_SCHEDULED",
          status: "CALL_SCHEDULED",
          updatedAt: at,
        });
        await insert("Lead", { phone_number: "+77000000002", salesStage: null, originSourceId: source, deletedAt: at, updatedAt: at });
        await insert("LeadSubmission", {
          leadId: paid.id,
          sourceId: source,
          externalSubmissionId: "school-pupil-17",
          rawPayload: JSON.stringify({ countryIds: [1, 2], school: "Original school", source: "historical" }),
          normalizedPayload: JSON.stringify({ questionnaire: { countryIds: [1, 2] } }),
          receivedAt: at,
        });
        await insert("LeadActivity", { leadId: paid.id, actorUserId: manager.id, type: "HISTORICAL_EVENT", metadata: JSON.stringify({ old: true }), createdAt: at });
        await insert("LeadTask", { leadId: paid.id, assigneeId: manager.id, title: "Completed", dueAt: at, completedAt: at, updatedAt: at });
        await insert("LeadTask", { leadId: booked.id, assigneeId: manager.id, title: "Future", dueAt: future, updatedAt: at });
        await insert("LeadExpertCall", {
          leadId: booked.id,
          salesManagerId: manager.id,
          expertUserId: expert.id,
          status: "CONFIRMED",
          startTime: future,
          endTime: new Date(+future + 3600000),
          reservedUntil: new Date(+future + 4500000),
          questionnaire: JSON.stringify({ original: true }),
          updatedAt: at,
        });
        await insert("LeadContractDraft", { leadId: paid.id, data: JSON.stringify({ original: true }), signedAt: at, updatedAt: at });
        await insert("LeadContractFile", {
          id: randomUUID(),
          leadId: paid.id,
          draftRevision: 1,
          fileKey: "private/original.pdf",
          sizeBytes: 8192,
          status: "APPROVED",
          reviewedAt: at,
        });
        const receipt = await insert("LeadPaymentReceipt", {
          id: randomUUID(),
          leadId: paid.id,
          reference: randomUUID(),
          amount: "700.10",
          currency: "KZT",
          paidAt: at,
          registeredById: manager.id,
          confirmedAt: at,
          confirmedById: manager.id,
        });
        await insert("LeadPaymentRefund", {
          id: randomUUID(),
          leadId: paid.id,
          receiptId: receipt.id,
          reference: randomUUID(),
          amount: "100.05",
          currency: "KZT",
          reason: "Historical refund",
          evidenceReference: "old-confirmation",
          refundedAt: at,
          registeredById: manager.id,
          companyApprovedAt: at,
          companyApprovedById: manager.id,
          confirmedAt: at,
          confirmedById: manager.id,
        });
        await insert("ContractInstallment", {
          id: randomUUID(),
          contractId: contract.id,
          number: 1,
          amount: "700.10",
          dueDate: at,
          paidAt: at,
          confirmedAt: at,
          confirmedByUserId: manager.id,
        });
        await insert("LeadSupportHandoff", {
          leadId: paid.id,
          contractId: contract.id,
          expertUserId: expert.id,
          materials: "Historical materials",
          nextSteps: "Historical next steps",
          submittedAt: at,
          approvedAt: at,
          acceptedAt: at,
        });
        await insert("LeadCallback", { leadId: booked.id, salesManagerId: manager.id, scheduledFor: future, comment: "Existing callback", updatedAt: at });
        await db.query(`UPDATE "NotificationLog" SET status='SENT', "sentAt"=$1 WHERE id=(SELECT min(id) FROM "NotificationLog")`, [at]);
        await db.query(`UPDATE "LeadSource" SET name='Historical custom name', "isActive"=false WHERE code='instagram'`);
        const tables = (await db.query(`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'_prisma_migrations' ORDER BY tablename`)).rows.map(
          row => row.tablename as string,
        );
        const snapshot = async () => {
          const result: Record<string, string[]> = {};
          for (const table of tables) {
            const rows = (
              await db.query(
                `SELECT (to_jsonb(t) ${table === "LeadTask" || table === "LeadCallback" ? "- $1::text[]" : ""})::text AS content FROM "${table}" t ORDER BY 1`,
                table === "LeadTask" ? [newColumns] : table === "LeadCallback" ? [["requestId"]] : [],
              )
            ).rows;
            result[table] = rows.map(row => row.content as string);
          }
          return result;
        };
        const before = await snapshot();
        await cp(join(migrations, migration), join(directory, "migrations", migration), { recursive: true });
        migrate();
        const after = await snapshot();
        for (const table of tables) assert.deepEqual(after[table], before[table], `${table}: historical content and IDs`);
        const tasks = (await db.query(`SELECT * FROM "LeadTask" ORDER BY id`)).rows;
        for (const task of tasks) {
          assert.equal(task.requestId, null);
          assert.deepEqual(task.reminderOffsets, []);
        }
        for (const callback of (await db.query(`SELECT * FROM "LeadCallback"`)).rows) assert.equal(callback.requestId, null);
        const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
        const unchanged = tables;
        console.log(
          JSON.stringify({
            tablesChecked: tables.length,
            tasksChecked: tasks.length,
            historicalSha256Before: digest(unchanged.map(table => before[table])),
            historicalSha256After: digest(unchanged.map(table => after[table])),
          }),
        );
        migrate(); // Deployment replay must be a no-op.
        assert.deepEqual(await snapshot(), after);
        const count = (await readdir(migrations, { withFileTypes: true })).filter(entry => entry.isDirectory()).length;
        assert.equal((await db.query(`SELECT count(*)::int AS count FROM "_prisma_migrations" WHERE finished_at IS NOT NULL`)).rows[0].count, count);
        runCommand(
          ["node_modules/prisma/build/index.js", "migrate", "diff", "--from-config-datasource", "--to-schema", "src/prisma/schema.prisma", "--exit-code", "--config", config],
          env,
        );
      } finally {
        await db.end();
        await rm(directory, { recursive: true, force: true });
      }
    });
  } finally {
    await admin.end();
  }
});
