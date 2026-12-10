import { ConfigService } from "@nestjs/config";
import axios from "axios";
import { Readable } from "node:stream";
import { KcellClient, isPublicKcellRecordingAddress } from "./kcell.client";

describe("Kcell transport boundaries", () => {
  const config = new ConfigService({
    KCELL_ENABLED: "true",
    KCELL_BASE_URL: "https://pbx.example.test",
    KCELL_API_KEY: "fixture-provider-key",
    KCELL_RECORDING_ORIGINS: "https://records.example.test",
  });
  afterEach(() => jest.restoreAllMocks());
  it.each(["127.0.0.1", "10.2.3.4", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "224.0.0.1", "::1", "::ffff:127.0.0.1", "fd00::1", "fe80::1"])(
    "blocks a nonpublic recording address: %s",
    ip => expect(isPublicKcellRecordingAddress(ip)).toBe(false),
  );
  it.each(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"])("accepts a public address: %s", ip => expect(isPublicKcellRecordingAddress(ip)).toBe(true));
  it.each([
    "http://records.example.test/file",
    "https://evil.example/file",
    "https://user:key@records.example.test/file",
    "https://records.example.test:444/file",
    "https://records.example.test/file#secret",
  ])("never requests unapproved recording URL %s", async url => {
    const request = jest.spyOn(axios, "request");
    await expect(new KcellClient(config).recording(url, undefined, new AbortController().signal)).rejects.toMatchObject({ status: 503 });
    expect(request).not.toHaveBeenCalled();
  });
  it("keeps API credentials off recording requests and disables redirects with a checked DNS lookup", async () => {
    const request = jest
      .spyOn(axios, "request")
      .mockResolvedValue({ status: 200, headers: { "content-type": "audio/mpeg", "content-length": "3" }, data: Readable.from(Buffer.from("ID3")) });
    const result = await new KcellClient(config).recording("https://records.example.test/file?signature=private", undefined, new AbortController().signal);
    const options = request.mock.calls[0][0];
    expect(options.headers).not.toHaveProperty("X-API-KEY");
    expect(options.headers).not.toHaveProperty("Authorization");
    expect(options.maxRedirects).toBe(0);
    expect(options.httpsAgent.options.lookup).toBeInstanceOf(Function);
    result.stream.destroy();
  });
  it.each(["https://127.0.0.1", "https://[::1]"])("rejects a private IP literal even when mistakenly allowlisted: %s", async origin => {
    const request = jest.spyOn(axios, "request").mockRejectedValue(new Error("No network in this test"));
    const client = new KcellClient(
      new ConfigService({
        KCELL_ENABLED: "true",
        KCELL_BASE_URL: "https://pbx.example.test",
        KCELL_API_KEY: "fixture-provider-key",
        KCELL_RECORDING_ORIGINS: origin,
      }),
    );
    await expect(client.recording(origin + "/file", undefined, new AbortController().signal)).rejects.toMatchObject({ status: 503 });
    expect(request).not.toHaveBeenCalled();
  });
  it("does not retry ambiguous call initiation even when the provider rejects or returns a malformed ID", async () => {
    const request = jest.spyOn(axios, "request").mockResolvedValue({ data: { callid: null } });
    await expect(new KcellClient(config).makeCall("+77000000001", "alice")).rejects.toMatchObject({ response: { code: "KCELL_CALL_RESULT_UNKNOWN" } });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("does no network requests when disabled", async () => {
    const request = jest.spyOn(axios, "request");
    await expect(new KcellClient(new ConfigService({ KCELL_ENABLED: "false" })).makeCall("+77000000001", "alice")).rejects.toMatchObject({ status: 503 });
    expect(request).not.toHaveBeenCalled();
  });
});
