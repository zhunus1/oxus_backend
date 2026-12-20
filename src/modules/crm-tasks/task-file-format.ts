import { BadRequestException, PayloadTooLargeException } from "@nestjs/common";
import { open, readFile } from "node:fs/promises";
import { CFB } from "xlsx";
import { validateStudentDocumentFile } from "src/common/utils/minio/student-document-file";

const limits: Record<string, { mime: string; mb: number }> = {
  pdf: { mime: "application/pdf", mb: 150 },
  png: { mime: "image/png", mb: 25 },
  jpg: { mime: "image/jpeg", mb: 25 },
  jpeg: { mime: "image/jpeg", mb: 25 },
  docx: { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", mb: 50 },
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", mb: 50 },
  xls: { mime: "application/vnd.ms-excel", mb: 50 },
  mp3: { mime: "audio/mpeg", mb: 100 },
  mp4: { mime: "video/mp4", mb: 250 },
};
// Inspect the ZIP directory without expanding workbook contents.
function spreadsheetPackage(bytes: Buffer) {
  const end = bytes.lastIndexOf(Buffer.from([80, 75, 5, 6]));
  if (end < 0 || end + 22 > bytes.length || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length) return false;
  const entries = bytes.readUInt16LE(end + 10);
  if (entries > 4096 || bytes.readUInt32LE(0) !== 0x04034b50) return false;
  let cursor = bytes.readUInt32LE(end + 16);
  const names = new Set<string>();
  for (let n = 0; n < entries; n++) {
    if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50) return false;
    const length = bytes.readUInt16LE(cursor + 28);
    names.add(bytes.toString("utf8", cursor + 46, cursor + 46 + length));
    cursor += 46 + length + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32);
  }
  return cursor === end && names.has("xl/workbook.xml") && names.has("[Content_Types].xml") && !names.has("xl/vbaProject.bin");
}
export async function validateFile(file: Express.Multer.File) {
  const raw = file.originalname;
  const decoded = Buffer.from(raw, "latin1").toString("utf8");
  const name = (Buffer.from(decoded, "utf8").toString("latin1") === raw ? decoded : raw).normalize("NFC"),
    ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase(),
    rule = Object.hasOwn(limits, ext) ? limits[ext] : undefined;
  if (!rule || rule.mime !== file.mimetype || !file.size || name.length > 255 || /[\\/]/.test(name) || Array.from(name).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
    throw new BadRequestException("Unsupported file");
  if (file.size > rule.mb * 1024 ** 2) throw new PayloadTooLargeException();
  const handle = await open(file.path, "r");
  try {
    const head = Buffer.alloc(16),
      tail = Buffer.alloc(Math.min(1024, file.size));
    await handle.read(head, 0, 16, 0);
    await handle.read(tail, 0, tail.length, file.size - tail.length);
    let valid = false;
    if (ext === "pdf") valid = /^%PDF-(1\.[0-7]|2\.0)[\r\n]/.test(head.toString("latin1")) && /%%EOF\s*$/.test(tail.toString("latin1"));
    else if (ext === "mp4") valid = head.toString("ascii", 4, 8) === "ftyp" && head.readUInt32BE(0) >= 16 && head.readUInt32BE(0) <= file.size;
    else if (ext === "mp3") valid = head.toString("ascii", 0, 3) === "ID3" || (head[0] === 255 && (head[1] & 0xe0) === 0xe0);
    else {
      const buffer = await readFile(file.path);
      if (ext === "xlsx") valid = spreadsheetPackage(buffer);
      else if (ext === "xls") {
        if (buffer.subarray(0, 8).equals(Buffer.from("d0cf11e0a1b11ae1", "hex"))) {
          try {
            const cfb = CFB.read(buffer, { type: "buffer" });
            valid = !!(CFB.find(cfb, "Workbook") || CFB.find(cfb, "Book"));
          } catch {
            valid = false;
          }
        }
      } else {
        validateStudentDocumentFile({ ...file, buffer });
        valid = true;
      }
    }
    if (!valid) throw new BadRequestException("File content does not match format");
    return name;
  } finally {
    await handle.close();
  }
}
