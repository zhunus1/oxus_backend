import { Injectable } from "@nestjs/common";
import { MinioService } from "./minio.service";
import { StudentDocumentStorageService } from "./student-document-storage.service";

/** Reuses the private document transport and validation, isolated from student document cleanup. */
@Injectable()
export class SalesCommentStorageService extends StudentDocumentStorageService {
  protected readonly bucketSuffix = "sales-comments";
  protected readonly keyPrefix = "comments";

  constructor(minio: MinioService) {
    super(minio);
  }
}
