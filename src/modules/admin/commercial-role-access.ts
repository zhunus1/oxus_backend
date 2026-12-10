import { ForbiddenException } from "@nestjs/common";
import { ACCOUNTANT_ROLE, COMPANY_DIRECTOR_ROLE, CONTRACT_PREPARER_ROLE, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "src/modules/lead/domain/lead.constants";

const commercialRoles = new Set([ACCOUNTANT_ROLE, COMPANY_DIRECTOR_ROLE, CONTRACT_PREPARER_ROLE, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE]);

export function forbidCommercialRoleGrant(code: string | undefined) {
  if (code && commercialRoles.has(code)) throw new ForbiddenException("Commercial roles require controlled staff provisioning");
}
