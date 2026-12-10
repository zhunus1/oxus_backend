CREATE UNIQUE INDEX "LeadTask_active_payment_control_lead_idx"
ON "LeadTask" ("leadId")
WHERE "automationKey" LIKE 'PAYMENT!_CONTROL:%' ESCAPE '!' AND "completedAt" IS NULL AND "cancelledAt" IS NULL;
