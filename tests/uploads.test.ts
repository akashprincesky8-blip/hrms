import { describe, expect, it } from "vitest";
import { boundedFormData } from "../src/lib/uploads";

function streamed(parts: Uint8Array[], headers: Record<string, string> = {}) {
  let cancelled = false;
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < parts.length) controller.enqueue(parts[i++]);
      else controller.close();
    },
    cancel() { cancelled = true; },
  });
  return { req: new Request("http://localhost/upload", { method: "POST", headers, body, duplex: "half" } as RequestInit), cancelled: () => cancelled };
}

describe("bounded multipart uploads", () => {
  it("accepts a valid upload without Content-Length", async () => {
    const form = new FormData(); form.set("category", "Identity"); form.set("file", new File(["%PDF-test"], "test.pdf"));
    const req = new Request("http://localhost/upload", { method: "POST", body: form });
    expect(req.headers.has("content-length")).toBe(false);
    const result = await boundedFormData(req, 4096);
    expect(result.get("category")).toBe("Identity");
    expect((result.get("file") as File).size).toBe(9);
  });
  it("rejects declared oversized bodies without reading", async () => {
    const { req } = streamed([], {"content-length":"9999"});
    await expect(boundedFormData(req, 10)).rejects.toMatchObject({status:413});
  });
  it("cancels an oversized chunked stream even with a false length", async () => {
    for (const headers of [{}, {"content-length":"1"}] as Record<string, string>[]) {
      const upload = streamed([new Uint8Array(8), new Uint8Array(8), new Uint8Array(8)], headers);
      await expect(boundedFormData(upload.req, 10)).rejects.toMatchObject({status:413});
      expect(upload.cancelled()).toBe(true);
    }
  });
  it("counts non-file fields in the limit", async () => {
    const form = new FormData(); form.set("oversized", "x".repeat(5000));
    await expect(boundedFormData(new Request("http://localhost/upload", {method:"POST",body:form}), 1000)).rejects.toMatchObject({status:413});
  });
  it("rejects empty and malformed multipart requests", async () => {
    await expect(boundedFormData(new Request("http://localhost/upload", {method:"POST"}), 100)).rejects.toMatchObject({status:400});
    await expect(boundedFormData(new Request("http://localhost/upload", {method:"POST",body:"invalid"}), 100)).rejects.toMatchObject({status:400});
  });
});
