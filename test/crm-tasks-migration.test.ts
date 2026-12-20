import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, cp, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { Client } from "pg";
import { localTestDatabaseUrl, testChildEnvironment, runCommand, withDisposableDatabase } from "./runner-utils.mjs";
const migration = "20261220120000_crm_tasks";
test("CRM Tasks migration preserves populated Sales, LeadTask and student Tasks records", async () => {
  const base = localTestDatabaseUrl(process.env.DATABASE_URL);
  const admin = new Client({ connectionString: base.toString() });
  await admin.connect();
  try {
    await withDisposableDatabase(admin, base, "crm_tasks_upgrade", async (url: string) => {
      const env = testChildEnvironment(url),
        dir = await mkdtemp(join(tmpdir(), "crm-tasks-migrate-"));
      const db = new Client({ connectionString: url });
      await db.connect();
      try {
        const source = resolve("src/prisma/migrations");
        for (const entry of await readdir(source)) if (entry === "migration_lock.toml" || entry < migration) await cp(join(source, entry), join(dir, entry), { recursive: true });
        const config = join(dir, "baseline.mjs");
        await writeFile(
          config,
          "import { defineConfig } from " +
            JSON.stringify(pathToFileURL(resolve("node_modules/prisma/config.js")).href) +
            "; export default defineConfig(" +
            JSON.stringify({ datasource: { url }, schema: resolve("src/prisma/schema.prisma"), migrations: { path: dir } }) +
            ");",
        );
        runCommand(["node_modules/prisma/build/index.js", "migrate", "deploy", "--config", config], env);
        assert.equal((await db.query(`SELECT to_regclass('"CrmTask"') name`)).rows[0].name, null);
        await db.query(`INSERT INTO "Role"(code,name) VALUES ('MIGRATION_TASKS','Tasks migration')`);
        const user = (
          await db.query(
            `INSERT INTO "User"(firstname,lastname,email,password,"roleId","updatedAt") SELECT 'Before','Migration','seed@example.test','unused',id,now() FROM "Role" WHERE code='MIGRATION_TASKS' RETURNING id`,
          )
        ).rows[0].id;
        const lead = (await db.query(`INSERT INTO "Lead"("displayName","updatedAt") VALUES ('Before',now()) RETURNING id`)).rows[0].id;
        await db.query(`INSERT INTO "LeadTask"("leadId",title,"dueAt","updatedAt") VALUES ($1,'Legacy sale',now(),now())`, [lead]);
        await db.query(`INSERT INTO "Task"(title,description,type,"expertId","studentId",deadline,"updatedAt") VALUES ('Legacy student','Text','TEXT_ANSWER',$1,$1,now(),now())`, [
          user,
        ]);
        await db.query(`INSERT INTO "AuditLog"(action,"entityType","entityId","userId") VALUES ('Prior action','Lead',$1,$2)`, [lead, user]);
        async function snapshot() {
          return (await Promise.all(["Lead", "LeadTask", "Task", "AuditLog"].map(name => db.query('SELECT * FROM "' + name + '" ORDER BY id')))).map(r => r.rows);
        }
        const before = await snapshot();
        assert(before.every(rows => rows.length > 0));
        runCommand(["node_modules/prisma/build/index.js", "migrate", "deploy"], env);
        assert.deepEqual(await snapshot(), before);
        assert.equal((await db.query('SELECT count(*)::int count FROM "CrmTask"')).rows[0].count, 0);
        const definition = (await db.query("SELECT indexdef FROM pg_indexes WHERE indexname='AuditLog_crm_task_history_idx'")).rows[0].indexdef;
        assert.match(definition, /\("entityId", "createdAt" DESC, id DESC\) WHERE \("entityType" = 'CrmTask'::text\)/);
        await db.query(
          `INSERT INTO "AuditLog"(action,"entityType","entityId","userId","createdAt")
          SELECT 'Plan fixture',CASE WHEN i%1000=0 THEN 'CrmTask' ELSE 'Lead' END,1,$1,now()-i*interval '1 second' FROM generate_series(1,240000) i`,
          [user],
        );
        await db.query('ANALYZE "AuditLog"');
        for (const next of [false, true]) {
          const boundary = next ? 'WHERE ("createdAt",rank,id)<($2::timestamp,0,$3::int)' : "";
          const plan = await db.query(
            `EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT id,kind,"createdAt",rank FROM (
            SELECT id,"createdAt",'event' kind,0 rank FROM "AuditLog" WHERE "entityType"='CrmTask' AND "entityId"=$1
            UNION ALL SELECT id,"createdAt",'comment' kind,1 rank FROM "CrmTaskComment" WHERE "taskId"=$1 AND "parentId" IS NULL
          ) feed ${boundary} ORDER BY "createdAt" DESC,rank DESC,id DESC LIMIT 31`,
            next ? [1, new Date(Date.now() - 31000000), 2147483647] : [1],
          );
          const result = plan.rows[0]["QUERY PLAN"][0];
          assert.match(JSON.stringify(result.Plan), /"Index Name":"AuditLog_crm_task_history_idx"/);
          assert.equal(result.Plan["Actual Rows"], 31);
          console.log("CRM Tasks history", next ? "next" : "first", "page ms", result["Execution Time"], "shared hits", result.Plan["Shared Hit Blocks"]);
        }
        runCommand(["node_modules/prisma/build/index.js", "migrate", "diff", "--from-config-datasource", "--to-schema", "src/prisma/schema.prisma", "--exit-code"], env);
      } finally {
        await db.end();
        await rm(dir, { recursive: true, force: true });
      }
    });
  } finally {
    await admin.end();
  }
});
