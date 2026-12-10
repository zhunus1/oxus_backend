import { BadGatewayException, HttpException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import axios from "axios";
import { Agent } from "node:https";
import { lookup } from "node:dns";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import { parseKcellHistory } from "./kcell.payload";

const unavailable = () => new ServiceUnavailableException({ code: "KCELL_UNAVAILABLE", message: "Kcell is unavailable" });
// Recording URLs originate outside our database. Pin DNS lookup to public addresses at connection time.
export function isPublicKcellRecordingAddress(ip: string) {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  return isIP(ip) === 6 && /^2[0-9a-f]{3}:/i.test(ip) && !/^2001:db8:/i.test(ip);
}
const recordingAgent = new Agent({
  lookup: (host, options, callback) =>
    lookup(host, { all: true }, (error, addresses) => {
      if (error || !addresses.length || addresses.some(item => !isPublicKcellRecordingAddress(item.address))) return callback(new Error("Recording host is unavailable"), []);
      if ((options as { all?: boolean }).all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    }),
});

@Injectable()
export class KcellClient {
  constructor(private readonly config: ConfigService) {}
  configured() {
    return this.config.get<string>("KCELL_ENABLED", "false") === "true" && !!this.config.get<string>("KCELL_BASE_URL", "") && !!this.config.get<string>("KCELL_API_KEY", "");
  }
  assertConfigured() {
    if (!this.configured()) throw new ServiceUnavailableException({ code: "KCELL_NOT_CONFIGURED", message: "Kcell is not configured" });
    this.origin();
  }
  private origin() {
    let u: URL;
    try {
      u = new URL(this.config.get<string>("KCELL_BASE_URL", ""));
    } catch {
      throw unavailable();
    }
    if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || u.pathname !== "/" || u.port) throw unavailable();
    return u.origin;
  }
  async makeCall(phone: string, user: string) {
    this.assertConfigured();
    try {
      const r = await axios.request({
        method: "POST",
        url: this.origin() + "/crmapi/v1/makecall",
        headers: { "X-API-KEY": this.config.get<string>("KCELL_API_KEY"), "Content-Type": "application/json" },
        data: { phone: phone.slice(1), user },
        timeout: 10000,
        maxRedirects: 0,
        maxContentLength: 1024 * 1024,
        proxy: false,
      });
      if (!r.data || typeof r.data.callid !== "string" || !r.data.callid || r.data.callid.length > 256) throw new Error();
      return r.data.callid as string;
    } catch {
      throw new BadGatewayException({ code: "KCELL_CALL_RESULT_UNKNOWN", message: "Call initiation result is unknown; do not retry with a new request ID" });
    }
  }
  async history(uid: string) {
    this.assertConfigured();
    try {
      const r = await axios.request({
        method: "GET",
        url: this.origin() + "/crmapi/v1/history/json",
        headers: { "X-API-KEY": this.config.get<string>("KCELL_API_KEY") },
        params: { uid },
        timeout: 10000,
        maxRedirects: 0,
        maxContentLength: 2 * 1024 * 1024,
        proxy: false,
      });
      if (!Array.isArray(r.data)) throw new Error();
      const rows = r.data.map(parseKcellHistory).filter(row => row.providerCallId === uid);
      if (rows.length > 1) throw new Error();
      return rows[0] ?? null;
    } catch {
      throw unavailable();
    }
  }
  async recording(value: string, range: string | undefined, signal: AbortSignal) {
    this.assertConfigured();
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw unavailable();
    }
    const origins = [
      this.origin(),
      ...this.config
        .get<string>("KCELL_RECORDING_ORIGINS", "")
        .split(",")
        .map(v => v.trim())
        .filter(Boolean),
    ];
    if (url.protocol !== "https:" || url.username || url.password || url.hash || url.port || !origins.includes(url.origin)) throw unavailable();
    const literalAddress = url.hostname.replace(/^\[|\]$/g, "");
    // HTTPS bypasses DNS lookup for IP literals, so validate these before connecting.
    if (isIP(literalAddress) && !isPublicKcellRecordingAddress(literalAddress)) throw unavailable();
    if (range && !/^bytes=\d+-\d*$/.test(range)) throw new HttpException("Only a single audio byte range is supported", 416);
    try {
      const r = await axios.request<Readable>({
        method: "GET",
        url: url.href,
        headers: { Accept: "audio/mpeg", "Accept-Encoding": "identity", ...(range ? { Range: range } : {}) },
        httpsAgent: recordingAgent,
        responseType: "stream",
        timeout: 30000,
        maxRedirects: 0,
        proxy: false,
        signal,
        validateStatus: s => [200, 206, 403, 404, 410, 416].includes(s),
        decompress: false,
      });
      if ([403, 404, 410].includes(r.status)) {
        r.data.destroy();
        throw new NotFoundException({ code: "KCELL_RECORDING_NOT_AVAILABLE", message: "Recording is not available" });
      }
      const rawType = r.headers["content-type"],
        rawLength = r.headers["content-length"],
        rawRange = r.headers["content-range"];
      const type = typeof rawType === "string" ? rawType.split(";")[0].trim() : null;
      const length = typeof rawLength === "string" ? rawLength : undefined;
      const contentRange = typeof rawRange === "string" ? rawRange : undefined;
      if (
        r.status !== 416 &&
        (type !== "audio/mpeg" ||
          (r.headers["content-encoding"] && r.headers["content-encoding"] !== "identity") ||
          (rawLength !== undefined && (length === undefined || !/^\d+$/.test(length))) ||
          (r.status === 206 && !/^bytes \d+-\d+\/\d+$/.test(contentRange ?? "")))
      ) {
        r.data.destroy();
        throw unavailable();
      }
      r.data.on("error", () => undefined);
      return { stream: r.data, status: r.status, length, contentRange: r.status === 416 && !/^bytes \*\/\d+$/.test(contentRange ?? "") ? undefined : contentRange };
    } catch (error) {
      if (axios.isAxiosError(error)) {
        const body = error.response?.data as Readable | undefined;
        if (body && typeof body.destroy === "function") body.destroy();
      }
      if (error instanceof NotFoundException || error instanceof ServiceUnavailableException) throw error;
      throw unavailable();
    }
  }
}
