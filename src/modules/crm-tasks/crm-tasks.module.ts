import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { AuditLogModule } from "src/modules/audit-log/audit-log.module";
import { MinioModule } from "src/common/utils/minio/minio.module";
import { CrmTasksController } from "./crm-tasks.controller";
import { TaskStaffGuard } from "./task-access";
import { TaskReadService } from "./task-read.service";
import { TaskWriteService } from "./task-write.service";
import { TaskFilesService } from "./task-files.service";
import { TaskObjectStorage } from "./task-object-storage";
import { TaskNotifications } from "./task-notifications";
import { TaskGiphyService } from "./task-giphy.service";
import { TaskDiscussionService } from "./task-discussion.service";
@Module({
  imports: [JwtModule, AuditLogModule, MinioModule],
  controllers: [CrmTasksController],
  providers: [TaskStaffGuard, TaskReadService, TaskWriteService, TaskDiscussionService, TaskFilesService, TaskObjectStorage, TaskNotifications, TaskGiphyService],
})
export class CrmTasksModule {}
