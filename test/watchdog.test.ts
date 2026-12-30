import { describe, it, expect } from "vitest";
import * as wd from "../scripts/watchdog.mjs";
import { buildWatchdogSnapshot } from "@/lib/watchdog";

const REMINDER = { reminderMs: 6 * 3_600_000 };
const t0 = new Date("2026-12-29T10:00:00Z");
const later = (min: number) => new Date(t0.getTime() + min * 60_000);

describe("watchdog: classification (same as in-app monitor)", () => {
  it("maps HTTP statuses like domain-monitor", () => {
    expect(wd.classify(0)).toBe("down");
    expect(wd.classify(200)).toBe("up");
    expect(wd.classify(301)).toBe("up");
    expect(wd.classify(404)).toBe("degraded");
    expect(wd.classify(503)).toBe("down");
  });

  it("interprets probes incl. HTTP-only and slow sites", () => {
    expect(wd.interpretProbe({ httpsStatus: 200, httpsMs: 300, httpStatus: 0, httpMs: 0 }, 8000).state).toBe("up");
    const slow = wd.interpretProbe({ httpsStatus: 200, httpsMs: 9500, httpStatus: 0, httpMs: 0 }, 8000);
    expect(slow.state).toBe("degraded");
    expect(slow.reason).toMatch(/Slow/);
    expect(wd.interpretProbe({ httpsStatus: 200, httpsMs: 9500, httpStatus: 0, httpMs: 0 }, 0).state).toBe("up");
    expect(wd.interpretProbe({ httpsStatus: 0, httpsMs: 0, httpStatus: 200, httpMs: 50 }, 8000).state).toBe("degraded");
    const down = wd.interpretProbe({ httpsStatus: 0, httpsMs: 0, httpStatus: 0, httpMs: 0 }, 8000);
    expect(down.state).toBe("down");
    expect(wd.interpretProbe({ httpsStatus: 502, httpsMs: 40, httpStatus: 0, httpMs: 0 }, 8000).reason).toMatch(/502/);
  });
});

describe("watchdog: site + recipient lists", () => {
  it("merges saved sites with WATCHDOG_SITES, deduped by host", () => {
    const sites = wd.mergeSites(
      [{ name: "Main", host: "atlasuniversity.edu.in", environment: "production" }],
      ["https://atlasuniversity.edu.in/", "uat.example.com", "not a host"],
    );
    expect(sites.map((s: { host: string }) => s.host)).toEqual(["atlasuniversity.edu.in", "uat.example.com"]);
    expect(sites[1].environment).toBe("uat");
  });

  it("works with no snapshot at all", () => {
    expect(wd.mergeSites(null, ["a.example.com"])).toHaveLength(1);
  });

  it("merges recipients case-insensitively", () => {
    expect(wd.mergeRecipients(["A@x.com", "b@x.com"], ["a@X.com", "junk", "c@x.com"])).toEqual(["A@x.com", "b@x.com", "c@x.com"]);
  });
});

describe("watchdog: decide (no spam, one email per change)", () => {
  const p = (host: string, state: "down" | "degraded") => ({ host, state, name: host, environment: "production", reason: "x" });

  it("sends nothing while WebInsight is healthy", () => {
    expect(wd.decide(null, { kind: null, reason: "", problems: [] }, t0, REMINDER)).toEqual({ email: null, incident: null });
  });

  it("emails once when WebInsight goes down, then stays quiet", () => {
    const obs = { kind: "app_down", reason: "down", problems: [p("a.com", "down")] };
    const first = wd.decide(null, obs, t0, REMINDER);
    expect(first.email).toBe("started");
    const second = wd.decide(first.incident, obs, later(10), REMINDER);
    expect(second.email).toBeNull();
    expect(second.incident.since).toBe(first.incident.since);
  });

  it("emails again when the set of failing sites changes", () => {
    const first = wd.decide(null, { kind: "app_down", reason: "d", problems: [p("a.com", "down")] }, t0, REMINDER);
    const changed = wd.decide(first.incident, { kind: "app_down", reason: "d", problems: [p("a.com", "down"), p("b.com", "degraded")] }, later(10), REMINDER);
    expect(changed.email).toBe("changed");
    const stateChange = wd.decide(changed.incident, { kind: "app_down", reason: "d", problems: [p("a.com", "degraded"), p("b.com", "degraded")] }, later(20), REMINDER);
    expect(stateChange.email).toBe("changed");
  });

  it("sends a reminder after the reminder interval", () => {
    const obs = { kind: "app_down", reason: "d", problems: [] };
    const first = wd.decide(null, obs, t0, REMINDER);
    expect(wd.decide(first.incident, obs, later(359), REMINDER).email).toBeNull();
    expect(wd.decide(first.incident, obs, later(360), REMINDER).email).toBe("reminder");
  });

  it("sends a recovery email when WebInsight is back", () => {
    const first = wd.decide(null, { kind: "app_down", reason: "d", problems: [] }, t0, REMINDER);
    expect(wd.decide(first.incident, { kind: null, reason: "", problems: [] }, later(30), REMINDER)).toEqual({ email: "recovered", incident: null });
  });
});

describe("watchdog: emails", () => {
  it("lists every down/degraded site, down first, and escapes HTML", () => {
    const problems = wd.sortProblems([
      { host: "b.com", name: "B <site>", state: "degraded", environment: "production", reason: "HTTP 404 (client error)" },
      { host: "u.com", name: "U", state: "down", environment: "uat", reason: "No response" },
      { host: "a.com", name: "A", state: "down", environment: "production", reason: "HTTP 502 (server error)" },
    ]);
    expect(problems.map((x: { host: string }) => x.host)).toEqual(["a.com", "u.com", "b.com"]);
    const m = wd.buildIncidentEmail({
      type: "started",
      incident: { kind: "app_down", reason: "WebInsight is not responding", since: t0.toISOString() },
      problems,
      total: 10,
      snapshotAt: t0.toISOString(),
      tz: "Asia/Kolkata",
      now: later(12),
      appUrl: "https://wi.example.com",
    });
    expect(m.subject).toBe("🔴 WebInsight is DOWN — 2 down, 1 degraded of 10 sites");
    expect(m.html).toContain("B &lt;site&gt;");
    expect(m.html).not.toContain("B <site>");
    expect(m.text).toContain("[DOWN] A (a.com, Production) — HTTP 502");
  });

  it("builds a recovery email with the outage duration", () => {
    const m = wd.buildRecoveryEmail({ incident: { kind: "app_down", since: t0.toISOString() }, now: later(95), tz: "UTC", appUrl: "" });
    expect(m.subject).toBe("✅ WebInsight is back up — outage lasted 1h 35m");
  });
});

describe("watchdog snapshot (server side)", () => {
  it("dedupes sites, derives environment and exposes no email addresses", () => {
    const snap = buildWatchdogSnapshot({
      rows: [
        { name: "Atlas", url: "https://atlasuniversity.edu.in/", environment: null },
        { name: "Dup", url: "atlasuniversity.edu.in", environment: null },
        { name: "uat.atlasuniversity.edu.in", url: null, environment: null },
        { name: "garbage", url: null, environment: null },
      ],
      settings: { timezone: "Asia/Kolkata" },
      lastMonitorRunAt: t0,
      appUrl: "https://wi.example.com/",
      now: t0,
    });
    expect(snap.sites.map((s) => s.host)).toEqual(["atlasuniversity.edu.in", "uat.atlasuniversity.edu.in"]);
    expect(snap.sites[1].environment).toBe("uat");
    expect(snap).not.toHaveProperty("recipients");
    expect(JSON.stringify(snap)).not.toContain("@");
    expect(snap.lastMonitorRunAt).toBe(t0.toISOString());
    expect(snap.appUrl).toBe("https://wi.example.com");
  });
});

describe("watchdog: SMTP email", () => {
  it("prefers SMTP whenever its credentials are set", () => {
    expect(wd.emailProvider({ SMTP_USER: "a@x.com", SMTP_PASS: "p", EMAIL_PROVIDER: "sendgrid" })).toBe("smtp");
    expect(wd.emailProvider({ EMAIL_PROVIDER: "smtp" })).toBe("smtp");
    expect(wd.emailProvider({ EMAIL_PROVIDER: "sendgrid" })).toBe("sendgrid");
    expect(wd.emailProvider({})).toBe("resend");
  });

  it("encodes non-ASCII headers and builds a text+HTML message", () => {
    expect(wd.encodeHeader("plain")).toBe("plain");
    expect(wd.encodeHeader("🔴 down")).toMatch(/^=\?UTF-8\?B\?.+\?=$/);
    const mime = wd.buildMime({ from: "me@x.com", fromName: "Watchdog", to: ["a@x.com"], subject: "✅ ok", text: "t", html: "<p>h</p>", boundary: "B" });
    expect(mime).toContain("From: Watchdog <me@x.com>");
    expect(mime).toContain('Content-Type: multipart/alternative; boundary="B"');
    expect(mime).toContain("Content-Type: text/plain; charset=UTF-8");
    expect(mime).toContain("Content-Type: text/html; charset=UTF-8");
    expect(mime.trimEnd().endsWith("--B--")).toBe(true);
  });

  it("talks SMTP end to end and reports a rejected password", async () => {
    const net = await import("node:net");
    const seen: string[] = [];
    const server = net.createServer((s) => {
      let buf = "";
      let inData = false;
      s.write("220 fake ESMTP\r\n");
      s.on("data", (c) => {
        buf += c.toString();
        if (inData) {
          const i = buf.indexOf("\r\n.\r\n");
          if (i < 0) return;
          buf = buf.slice(i + 5);
          inData = false;
          s.write("250 queued\r\n");
        }
        let j;
        while (!inData && (j = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, j);
          buf = buf.slice(j + 2);
          seen.push(line.split(" ")[0]);
          if (line.startsWith("EHLO")) s.write("250-fake\r\n250 AUTH PLAIN\r\n");
          else if (line.startsWith("AUTH PLAIN"))
            s.write(Buffer.from(line.slice(11), "base64").toString() === "\0me@x.com\0good" ? "235 ok\r\n" : "535 5.7.8 bad credentials\r\n");
          else if (line.startsWith("MAIL") || line.startsWith("RCPT")) s.write("250 ok\r\n");
          else if (line === "DATA") { s.write("354 go\r\n"); inData = true; }
          else if (line === "QUIT") s.end("221 bye\r\n");
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const base = { host: "127.0.0.1", port, user: "me@x.com", from: "me@x.com", to: ["a@x.com", "b@x.com"], message: "Subject: x\r\n\r\nhi", security: "none", timeoutMs: 5000 };
    try {
      await wd.smtpSend({ ...base, pass: "good" });
      expect(seen).toEqual(["EHLO", "AUTH", "MAIL", "RCPT", "RCPT", "DATA"]);
      await expect(wd.smtpSend({ ...base, pass: "wrong" })).rejects.toThrow(/app password.*535/);
    } finally {
      server.close();
    }
  });
});

describe("watchdog: server mode helpers", () => {
  it("parses a KEY=VALUE env file", () => {
    const vars = wd.parseEnvFile('# comment\n\nWATCHDOG_APP_URL=https://x.example\nSMTP_PASS="abcd efgh"\nexport A=\'1\'\nnot a line\n');
    expect(vars).toEqual({ WATCHDOG_APP_URL: "https://x.example", SMTP_PASS: "abcd efgh", A: "1" });
  });

  it("holds update emails until the minimum gap has passed", () => {
    const opts = { reminderMs: 6 * 3_600_000, minUpdateMs: 5 * 60_000 };
    const p = (host: string) => ({ host, state: "down", name: host, environment: "production", reason: "x" });
    const first = wd.decide(null, { kind: "app_down", reason: "d", problems: [p("a.com")] }, t0, opts);
    const changedObs = { kind: "app_down", reason: "d", problems: [p("a.com"), p("b.com")] };
    const early = wd.decide(first.incident, changedObs, later(2), opts);
    expect(early.email).toBeNull();
    expect(early.incident.signature).toBe(first.incident.signature);
    expect(wd.decide(early.incident, changedObs, later(5), opts).email).toBe("changed");
  });
});
