import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { emailLayout, dailyReportLayout, sendEmail, inlineLogoAttachment } from "@/lib/email";
import { EMAIL_LOGO_CID, EMAIL_LOGO_PNG_BASE64 } from "@/lib/email-logo";

const layout = () =>
  emailLayout({ accent: "#dc2626", accentDark: "#991b1b", pill: "SITE DOWN", title: "Site down", subtitle: "x", introHtml: "hi", rows: [{ label: "URL", value: "https://example.com" }] });

describe("email logo", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("embedded bytes are exactly public/brand/email-logo.png (a valid PNG)", () => {
    const file = readFileSync(path.join(process.cwd(), "public/brand/email-logo.png"));
    const embedded = Buffer.from(EMAIL_LOGO_PNG_BASE64, "base64");
    expect(embedded.equals(file)).toBe(true);
    expect(embedded.subarray(1, 4).toString()).toBe("PNG");
  });

  it("the branded layouts reference the inline logo, never a remote URL", () => {
    for (const html of [layout(), dailyReportLayout({ dateLabel: "Mon, 28 Dec 2026", up: 1, down: 0, degraded: 0, unknown: 0, total: 1, sites: [] })]) {
      expect(html).toContain(`src="cid:${EMAIL_LOGO_CID}"`);
      expect(html).not.toContain("atlasuniversity.edu.in/brands");
      expect(html).toMatch(/alt="Atlas Web Insight" width="\d+" height="\d+"/);
    }
  });

  it("only emails that use the logo get the attachment", () => {
    expect(inlineLogoAttachment(layout())).toMatchObject({ contentId: EMAIL_LOGO_CID, contentType: "image/png" });
    expect(inlineLogoAttachment("<p>plain</p>")).toBeNull();
  });

  async function captureBody(providerName: "resend" | "sendgrid", html: string) {
    vi.stubEnv("EMAIL_PROVIDER", providerName);
    vi.stubEnv("EMAIL_API_KEY", "test-key");
    vi.stubEnv("EMAIL_FROM", "alerts@example.com");
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await sendEmail({ to: ["a@example.com"], subject: "s", html });
    expect(res.ok).toBe(true);
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    return JSON.parse(String(calls[0][1].body));
  }

  it("Resend: attaches the logo inline (content_id, base64, content_type)", async () => {
    const body = await captureBody("resend", layout());
    expect(body.attachments).toEqual([
      { content: EMAIL_LOGO_PNG_BASE64, filename: "webinsight-logo.png", content_type: "image/png", content_id: EMAIL_LOGO_CID },
    ]);
  });

  it("SendGrid: attaches the logo with disposition inline + content_id", async () => {
    const body = await captureBody("sendgrid", layout());
    expect(body.attachments).toEqual([
      { content: EMAIL_LOGO_PNG_BASE64, filename: "webinsight-logo.png", type: "image/png", disposition: "inline", content_id: EMAIL_LOGO_CID },
    ]);
  });

  it("plain emails (no logo) are sent without attachments, as before", async () => {
    expect((await captureBody("resend", "<p>hello</p>")).attachments).toBeUndefined();
    expect((await captureBody("sendgrid", "<p>hello</p>")).attachments).toBeUndefined();
  });
});
