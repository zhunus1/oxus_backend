import { Injectable } from "@nestjs/common";
import { MinioService } from "./minio.service";
import { StudentDocumentStorageService } from "./student-document-storage.service";

@Injectable()
export class ContractDraftStorageService extends StudentDocumentStorageService {
  protected readonly bucketSuffix = "contract-drafts";
  protected readonly keyPrefix = "contract-drafts";

  constructor(minio: MinioService) {
    super(minio);
  }
}
