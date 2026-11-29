CREATE TABLE "SalesMigrationReview" (
    "leadId" INTEGER PRIMARY KEY REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "originalStatus" "LeadStatus" NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "assignedToId" INTEGER REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    "resolvedAt" TIMESTAMP(3),
    "resolvedById" INTEGER REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    "resolvedStage" "SalesStage",
    "resolutionNote" TEXT
);

CREATE INDEX "SalesMigrationReview_resolvedAt_leadId_idx" ON "SalesMigrationReview"("resolvedAt", "leadId");
CREATE INDEX "SalesMigrationReview_reviewer_status_idx" ON "SalesMigrationReview"("assignedToId", "resolvedAt", "leadId");

INSERT INTO "Permission" ("name", "code", "description")
VALUES ('Review Sales migration', 'SALES_LEADS_REVIEW_MIGRATION', 'Проверка переноса исторических сделок')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p.id, r.id FROM "Permission" p CROSS JOIN "Role" r
WHERE p.code = 'SALES_LEADS_REVIEW_MIGRATION' AND r.code IN ('SALES_DIRECTOR', 'SALES_MANAGER')
ON CONFLICT DO NOTHING;

-- The batch and the review API use the same criteria. This function only reads evidence.
CREATE FUNCTION public.sales_historical_lead_stage(lead_id integer, as_of timestamp without time zone)
RETURNS TABLE(stage public."SalesStage", reason text)
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $function$
    WITH facts AS (
        SELECT l.*,
            s.code IN ('legacy-contact-form', 'landing-calculator', 'office-manual', 'express') AS direct_source,
            manager.id IS NOT NULL AND manager."deletedAt" IS NULL AND manager_role.code = 'SALES_MANAGER'
                AND manager_role."deletedAt" IS NULL AS has_manager,
            l.status = 'CONVERTED' OR l."convertedAt" IS NOT NULL OR c."supportStartedAt" IS NOT NULL AS has_support,
            c.id IS NOT NULL OR d."leadId" IS NOT NULL OR l.status = 'CONTRACT_PENDING' AS has_contract,
            COALESCE(c.status IN ('SIGNED', 'PAID') AND c."studentSignedAt" <= as_of AND c."expertSignedAt" <= as_of, false)
                OR COALESCE(d."signedAt" <= as_of AND NULLIF(d.data->>'subscriptionTier', '') IS NOT NULL, false) AS signed,
            c."paidAt" IS NOT NULL OR c.status IS NOT DISTINCT FROM 'PAID'::public."ContractStatus"
                OR c."manualConfirmedAt" IS NOT NULL OR EXISTS (
                    SELECT 1 FROM public."ContractInstallment" i WHERE i."contractId" = c.id
                        AND (i."paidAt" IS NOT NULL OR i."confirmedAt" IS NOT NULL)
                ) AS payment_indicated,
            EXISTS (
                SELECT 1 FROM public."ContractInstallment" i WHERE i."contractId" = c.id
                    AND i.amount > 0 AND i.amount < 'Infinity'::numeric AND i."paidAt" <= i."confirmedAt"
                    AND i."confirmedAt" <= as_of AND i."confirmedByUserId" IS NOT NULL
            ) AS paid,
            EXISTS (
                SELECT 1 FROM public."LeadExpertCall" e WHERE e."leadId" = l.id
                    AND e."expertUserId" = l."assignedExpertUserId" AND e."startTime" > as_of AND e."endTime" > e."startTime"
                    AND (e.status = 'CONFIRMED' OR (e.status = 'REQUESTED' AND NOT e."shortNotice"))
            ) AS booked,
            EXISTS (
                SELECT 1 FROM public."LeadExpertCall" e WHERE e."leadId" = l.id
                    AND e.status = 'COMPLETED' AND e.outcome = 'FOLLOW_UP' AND e."endTime" > e."startTime"
                    AND e."completedAt" >= e."startTime" AND e."completedAt" <= as_of
            ) AS held,
            EXISTS (SELECT 1 FROM public."LeadExpertCall" e WHERE e."leadId" = l.id AND e.status IN ('REQUESTED', 'CONFIRMED')) AS active_call,
            EXISTS (SELECT 1 FROM public."LeadExpertCall" e WHERE e."leadId" = l.id) AS call_history,
            EXISTS (
                SELECT 1 FROM public."LeadCallback" b WHERE b."leadId" = l.id AND b.status = 'COMPLETED'
            ) AS callback_history,
            EXISTS (
                SELECT 1 FROM public."LeadCallback" b WHERE b."leadId" = l.id AND b."salesManagerId" = l."assignedSalesManagerId"
                    AND b.status = 'COMPLETED' AND b.reason = 'NO_ANSWER' AND b."completedAt" <= as_of
            ) AS missed_attempt,
            COALESCE(offer.metadata->>'to' = 'POTENTIAL_CLIENT' AND offer.metadata->>'reason' = 'OFFER_ACCEPTED'
                AND NULLIF(btrim(offer.metadata#>>'{evidence,offer,packageName}'), '') IS NOT NULL, false) AS agreed_offer,
            COALESCE(l."familyInterestConfirmed" AND NULLIF(btrim(l."inquiryRequest"), '') IS NOT NULL
                AND l.qualification IN ('QUALIFIED', 'NEEDS_CLARIFICATION'), false) AS qualified,
            NULLIF(btrim(l.phone_number), '') IS NOT NULL OR NULLIF(btrim(l.email), '') IS NOT NULL AS has_contact
        FROM public."Lead" l
        JOIN public."LeadSource" s ON s.id = l."originSourceId"
        LEFT JOIN public."User" manager ON manager.id = l."assignedSalesManagerId"
        LEFT JOIN public."Role" manager_role ON manager_role.id = manager."roleId"
        LEFT JOIN public."Contract" c ON c.id = l."contractId"
        LEFT JOIN public."LeadContractDraft" d ON d."leadId" = l.id
        LEFT JOIN LATERAL (
            SELECT a.metadata FROM public."LeadActivity" a
            WHERE a."leadId" = l.id AND a.type = 'LEAD_SALES_STAGE_CHANGED' AND a."createdAt" <= as_of
            ORDER BY a."createdAt" DESC, a.id DESC LIMIT 1
        ) offer ON true
        WHERE l.id = lead_id AND l."deletedAt" IS NULL
    ), classified AS (
        SELECT CASE
            WHEN status = 'REJECTED' THEN CASE
                WHEN has_manager AND NOT (has_support OR payment_indicated OR signed OR active_call)
                    AND "rejectedAt" <= as_of AND NULLIF(btrim("rejectionReason"), '') IS NOT NULL THEN 'CLOSED_LOST'
                END
            WHEN has_manager AND paid THEN 'PREPAYMENT_RECEIVED'
            WHEN has_support OR payment_indicated THEN NULL
            WHEN has_manager AND (signed OR agreed_offer) THEN 'POTENTIAL_CLIENT'
            WHEN has_contract THEN NULL
            WHEN has_manager AND booked THEN 'CONSULTATION_SCHEDULED'
            WHEN active_call OR status IN ('CALL_SCHEDULED', 'OFFICE_INVITED') THEN NULL
            WHEN has_manager AND held THEN 'CONSULTATION_COMPLETED'
            WHEN has_manager AND qualified THEN 'IN_PROGRESS'
            WHEN has_manager AND missed_attempt AND NOT call_history AND "familyInterestConfirmed" IS DISTINCT FROM true THEN 'NO_ANSWER'
            WHEN status = 'NEW' AND "inquiryType" = 'SCHOOL_BASE' AND "familyInterestConfirmed" IS DISTINCT FROM true
                AND NOT call_history AND (has_manager OR "assignedSalesManagerId" IS NULL)
                AND has_contact AND NULLIF(btrim("schoolName"), '') IS NOT NULL
                AND ("studentId" IS NOT NULL OR NULLIF(btrim("studentName"), '') IS NOT NULL) THEN 'SCHOOL_BASE'
            WHEN status = 'NEW' AND NOT call_history AND NOT callback_history AND NOT "isContacted" AND "contactedAt" IS NULL
                AND "familyInterestConfirmed" IS DISTINCT FROM true AND "inquiryType" IS DISTINCT FROM 'SCHOOL_BASE' THEN CASE
                WHEN has_manager THEN 'ASSIGNED'
                WHEN "assignedSalesManagerId" IS NULL AND "acceptedAt" IS NULL AND has_contact
                    AND (direct_source OR "inquiryType" = 'INBOUND') THEN 'UNPROCESSED'
                END
            END::public."SalesStage" AS stage,
            CASE
                WHEN status = 'REJECTED' AND (has_support OR payment_indicated OR signed OR active_call) THEN 'CONFLICTING_EVIDENCE'
                WHEN has_support AND NOT paid THEN 'SUPPORT_HISTORY_UNVERIFIED'
                WHEN payment_indicated AND NOT paid THEN 'PAYMENT_UNVERIFIED'
                WHEN NOT has_manager AND ("assignedSalesManagerId" IS NOT NULL OR "acceptedAt" IS NOT NULL OR status <> 'NEW') THEN 'MANAGER_UNVERIFIED'
                WHEN status = 'REJECTED' THEN 'REJECTION_UNVERIFIED'
                WHEN has_contract THEN 'AGREEMENT_UNVERIFIED'
                WHEN call_history OR status IN ('CALL_SCHEDULED', 'OFFICE_INVITED') THEN 'CONSULTATION_UNVERIFIED'
                ELSE 'INSUFFICIENT_EVIDENCE'
            END AS reason
        FROM facts
    )
    SELECT classified.stage, CASE WHEN classified.stage IS NULL THEN classified.reason END FROM classified;
$function$;
