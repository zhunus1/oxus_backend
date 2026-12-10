import { KcellClient } from "./telephony/kcell.client";
import { KcellService } from "./telephony/kcell.service";
import { KcellController, KcellCallbackController } from "./telephony/kcell.controller";
import { SalesCommentController } from "./api/sales-comment.controller";
import { SalesCommentService } from "./service/sales-comment.service";
import { SalesPaymentControlService } from "./service/sales-payment-control.service";
import { SalesContractPriceChangeController } from "./api/sales-contract-price-change.controller";
import { SalesContractPriceChangeService } from "./service/sales-contract-price-change.service";
import { SalesRefundController } from "./api/sales-refund.controller";
import { SalesRefundService } from "./service/sales-refund.service";
import { SalesContractAuthorizationController, SalesPaymentController } from "./api/sales-contract-authorization.controller";
import { SalesPaymentService } from "./service/sales-payment.service";
import { LeadStudentInvitationService, LeadStudentInvitationProcessor } from "./service/lead-student-invitation.service";
import { LeadGuestMeetingService } from "./service/lead-guest-meeting.service";
import { LeadContractService } from "./service/lead-contract.service";
import { ExpertLeadService } from "./service/expert-lead.service";
import { LeadAvailabilityService } from "./service/lead-availability.service";
import { ManualLeadV2Service } from "./service/manual-lead-v2.service";
import { CalculatorQuestionnaireService } from "./service/calculator-questionnaire.service";
import { PublicLeadAccessController } from "./api/public-lead-access.controller";
import { ExpertLeadController } from "./api/expert-lead.controller";
import { ExpertTaskController } from "./api/expert-task.controller";
import { SalesV2Controller } from "./api/sales-v2.controller";
import { Module } from "@nestjs/common";
import { PrismaModule } from "src/database/prisma.module";
import { LeadController } from "./api/lead.controller";
import { LeadService } from "./service/lead.service";
import { LeadRepository } from "./repository/lead.repository";
import { JwtModule } from "@nestjs/jwt";
import { BullModule } from "@nestjs/bullmq";
import { ThrottlerModule } from "@nestjs/throttler";
import { PublicLeadController } from "./api/public-lead.controller";
import { SalesLeadController } from "./api/sales-lead.controller";
import { SalesContactController } from "./api/sales-contact.controller";
import { SalesContactService } from "./service/sales-contact.service";
import { SalesDealActionsController } from "./api/sales-deal-actions.controller";
import { SalesDealActionsService } from "./service/sales-deal-actions.service";
import { ExpertConsultationBriefController, SalesConsultationMaterialsController } from "./api/consultation-brief.controller";
import { ConsultationBriefService } from "./service/consultation-brief.service";
import { OwnWorkCalendarController, WorkCalendarController } from "./api/work-calendar.controller";
import { WorkCalendarService } from "./service/work-calendar.service";
import { SalesSlaController } from "./api/sales-sla.controller";
import { SalesSlaService } from "./service/sales-sla.service";
import { SalesReportsController } from "./api/sales-reports.controller";
import { SalesReportsService } from "./service/sales-reports.service";
import { SalesPrepaymentController } from "./api/sales-prepayment.controller";
import { ExpertSupportHandoffController, SalesHandoffController, SalesManagerHandoffController } from "./api/sales-handoff.controller";
import { SalesHandoffService } from "./service/sales-handoff.service";
import { SalesConsultationController } from "./api/sales-consultation.controller";
import { SalesConsultationService } from "./service/sales-consultation.service";
import { SalesResponsibleController } from "./api/sales-responsible.controller";
import { SalesResponsibleService } from "./service/sales-responsible.service";
import { ContractPreparerController, SalesContractAssignmentController } from "./api/sales-contract-preparation.controller";
import { SalesContractPreparationService } from "./service/sales-contract-preparation.service";
import { ExpertLeadCallController } from "./api/expert-lead-call.controller";
import { NotificationController } from "./api/notification.controller";
import { LeadIngestionRepository } from "./repository/lead-ingestion.repository";
import { SalesLeadRepository } from "./repository/sales-lead.repository";
import { LeadIngestionService } from "./service/lead-ingestion.service";
import { LandingCalculatorAdapter } from "./service/landing-calculator.adapter";
import { OfficeManualAdapter } from "./service/office-manual.adapter";
import { LegacyContactFormAdapter } from "./service/legacy-contact-form.adapter";
import { ExpressAdapter } from "./service/express.adapter";
import { SalesLeadService } from "./service/sales-lead.service";
import { LeadExpertCallService } from "./service/lead-expert-call.service";
import { LeadRealtimeModule } from "./realtime/lead-realtime.module";
import { MeetingModule } from "../meeting/meeting.module";
import { MailModule } from "../mail/mail.module";
import { WazzupModule } from "../wazzup/wazzup.module";
import { ConfigModule } from "@nestjs/config";
import { MinioModule } from "src/common/utils/minio/minio.module";
import { ContractPreparerFileController, ExpertContractDraftFileController, SalesContractFileReviewController } from "./api/sales-contract-file.controller";
import { SalesContractFileService } from "./service/sales-contract-file.service";
import { SchoolLeadImportController } from "./api/school-lead-import.controller";
import { SchoolLeadImportService } from "./service/school-lead-import.service";
import { SchoolLeadAssignmentService } from "./service/school-lead-assignment.service";
import { LeadNotificationService } from "./service/lead-notification.service";
import { LeadNotificationProcessor } from "./service/lead-notification.processor";
import { LEAD_CALL_NOTIFICATION_QUEUE, LeadCallNotificationService, LeadCallNotificationProcessor } from "./service/lead-call-notification.service";

/** Registers lead ingestion, Sales and Expert workflows, and durable notification workers. */
@Module({
  imports: [
    PrismaModule,
    LeadRealtimeModule,
    MeetingModule,
    MailModule,
    WazzupModule,
    ConfigModule,
    MinioModule,
    BullModule.registerQueue({ name: "lead-invitations" }),
    JwtModule,
    BullModule.registerQueue({ name: "lead-notifications" }),
    BullModule.registerQueue({ name: LEAD_CALL_NOTIFICATION_QUEUE }),
    ThrottlerModule.forRoot([{ name: "public-lead-submission", ttl: 60_000, limit: 30 }]),
  ],
  controllers: [
    KcellController,
    KcellCallbackController,
    SalesCommentController,
    SalesV2Controller,
    ExpertTaskController,
    ExpertLeadController,
    PublicLeadAccessController,
    LeadController,
    PublicLeadController,
    SalesLeadController,
    SalesContactController,
    SalesDealActionsController,
    ExpertConsultationBriefController,
    WorkCalendarController,
    OwnWorkCalendarController,
    SalesSlaController,
    SalesReportsController,
    SalesConsultationMaterialsController,
    SalesPrepaymentController,
    SalesHandoffController,
    SalesManagerHandoffController,
    ExpertSupportHandoffController,
    SalesConsultationController,
    SalesResponsibleController,
    SalesContractAssignmentController,
    ContractPreparerController,
    ContractPreparerFileController,
    SalesContractFileReviewController,
    SalesContractAuthorizationController,
    SalesPaymentController,
    SalesRefundController,
    SalesContractPriceChangeController,
    ExpertContractDraftFileController,
    SchoolLeadImportController,
    ExpertLeadCallController,
    NotificationController,
  ],
  providers: [
    KcellClient,
    KcellService,
    SalesCommentService,
    LeadService,
    LeadRepository,
    LeadIngestionRepository,
    SalesLeadRepository,
    LeadIngestionService,
    LandingCalculatorAdapter,
    OfficeManualAdapter,
    LegacyContactFormAdapter,
    ExpressAdapter,
    SalesLeadService,
    SalesContactService,
    SalesDealActionsService,
    ConsultationBriefService,
    WorkCalendarService,
    SalesSlaService,
    SalesReportsService,
    SalesHandoffService,
    SalesConsultationService,
    SalesResponsibleService,
    SalesContractPreparationService,
    SalesContractFileService,
    SalesPaymentService,
    SalesPaymentControlService,
    SalesRefundService,
    SalesContractPriceChangeService,
    SchoolLeadImportService,
    SchoolLeadAssignmentService,
    LeadExpertCallService,
    CalculatorQuestionnaireService,
    ManualLeadV2Service,
    LeadAvailabilityService,
    ExpertLeadService,
    LeadContractService,
    LeadGuestMeetingService,
    LeadStudentInvitationService,
    LeadStudentInvitationProcessor,
    LeadNotificationService,
    LeadNotificationProcessor,
    LeadCallNotificationService,
    LeadCallNotificationProcessor,
  ],
})
export class LeadModule {}
