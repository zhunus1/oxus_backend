import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { GetObjectAclCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { StudentDocumentStorageService } from "src/common/utils/minio/student-document-storage.service";
import { MinioService } from "src/common/utils/minio/minio.service";

@Injectable()
export class TaskObjectStorage extends StudentDocumentStorageService {
  protected readonly bucketSuffix = "crm-tasks";
  protected readonly keyPrefix = "tasks";
  constructor(private readonly transport: MinioService) {
    super(transport);
  }
  async put(id: string, file: Express.Multer.File) {
    await this.ensurePrivateBucket();
    const body = createReadStream(file.path);
    try {
      await this.transport
        .getS3Client()
        .send(new PutObjectCommand({ Bucket: this.bucket, Key: "tasks/" + id, Body: body, ContentLength: file.size, ContentType: file.mimetype, IfNoneMatch: "*" }), {
          abortSignal: AbortSignal.timeout(120000),
        });
    } catch {
      throw new ServiceUnavailableException("Private storage unavailable");
    } finally {
      body.destroy();
    }
  }
  async download(file: { id: string; name: string; size: number; mime: string }) {
    await this.ensurePrivateBucket();
    const client = this.transport.getS3Client(),
      target = { Bucket: this.bucket, Key: "tasks/" + file.id };
    try {
      this.assertPrivateAcl(await client.send(new GetObjectAclCommand(target)));
      const result = await client.send(new GetObjectCommand(target));
      if (!(result.Body instanceof Readable)) throw new Error();
      if (result.ContentLength !== file.size || result.ContentType !== file.mime) {
        result.Body.destroy();
        throw new Error();
      }
      return result.Body;
    } catch {
      throw new ServiceUnavailableException("File temporarily unavailable");
    }
  }
}
