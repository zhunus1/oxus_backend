import { SalesCommentStorageService } from "./sales-comment-storage.service";
import { Module } from "@nestjs/common";
import { MinioService } from "./minio.service";
import { UploadService } from "./upload.service";
import { ConfigModule } from "@nestjs/config";
import { StudentDocumentStorageService } from "./student-document-storage.service";
import { ContractDraftStorageService } from "./contract-draft-storage.service";

@Module({
  providers: [MinioService, UploadService, StudentDocumentStorageService, ContractDraftStorageService, SalesCommentStorageService],
  imports: [ConfigModule],
  exports: [MinioService, UploadService, StudentDocumentStorageService, ContractDraftStorageService, SalesCommentStorageService],
})
export class MinioModule {}
