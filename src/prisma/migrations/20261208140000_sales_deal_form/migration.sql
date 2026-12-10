BEGIN;

CREATE TYPE "LeadStudyAbroadPlan" AS ENUM ('PREPARING', 'NEEDS_GUIDANCE', 'CONSIDERING', 'NOT_PLANNING');

ALTER TABLE "Lead"
  ADD COLUMN "dealName" TEXT,
  ADD COLUMN "studyAbroadPlan" "LeadStudyAbroadPlan",
  ADD COLUMN "originalSourceText" TEXT,
  ADD COLUMN "sourceDetails" TEXT,
  ADD COLUMN "utmTags" TEXT,
  ADD COLUMN "sourceId" INTEGER;

ALTER TABLE "Lead" ADD CONSTRAINT "Lead_sourceId_fkey"
  FOREIGN KEY ("sourceId") REFERENCES "LeadSource"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The known historical source initializes the editable field without changing provenance.
UPDATE "Lead" SET "sourceId" = "originSourceId";

INSERT INTO "LeadSource" ("code", "name", "isActive", "createdAt", "updatedAt")
VALUES ('instagram', 'Instagram', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('web-form', 'Заявки с формы', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('email', 'Электронная почта', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('website', 'Веб-сайт', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('advertising', 'Реклама', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('existing-customer', 'Существующий клиент', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('referral', 'По рекомендации', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('exhibition', 'Выставка', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('crm-form', 'CRM-форма', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('callback', 'Обратный звонок', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('sales-generator', 'Генератор продаж', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('online-store', 'Интернет-магазин', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('other', 'Другое', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('online-booking', 'Онлайн-запись', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

COMMIT;
