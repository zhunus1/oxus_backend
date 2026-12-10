import { ConflictException } from "@nestjs/common";
import type { Lead, LeadSubmission } from "generated/prisma/client";
import { leadCityFromSubmission } from "./lead-city";
import { salesStudentName } from "./sales-lead-display";

type LeadBookingQualification = Pick<
  Lead,
  "studentName" | "role" | "displayName" | "cityOverride" | "admissionYear" | "decisionParticipants" | "inquiryRequest" | "qualification" | "familyInterestConfirmed"
>;

export function assertLeadBookingQualification(lead: LeadBookingQualification, submission?: Pick<LeadSubmission, "rawPayload" | "normalizedPayload">) {
  const fields: string[] = [];
  if (!salesStudentName(lead)) fields.push("studentName");
  if (!(lead.cityOverride?.trim() || leadCityFromSubmission(submission))) fields.push("city");
  if (!lead.admissionYear || lead.admissionYear < 1900 || lead.admissionYear > 9999) fields.push("admissionYear");
  if (!lead.decisionParticipants?.trim()) fields.push("decisionParticipants");
  if (!lead.inquiryRequest?.trim()) fields.push("inquiryRequest");
  if (lead.qualification !== "QUALIFIED") fields.push("qualification");
  if (lead.familyInterestConfirmed !== true) fields.push("familyInterestConfirmed");
  if (fields.length) {
    throw new ConflictException({
      statusCode: 409,
      error: "Conflict",
      code: "LEAD_QUALIFICATION_INCOMPLETE",
      message: "Complete qualification before booking a consultation",
      fields,
    });
  }
}
