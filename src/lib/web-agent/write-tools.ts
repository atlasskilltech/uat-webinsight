import "server-only";
import { queryOne } from "@/lib/db";
import { idleState, type FormState } from "@/lib/form-state";
import type { AgentUser } from "@/lib/agent-api/common";
import {
  TASK_STATUS_VALUES,
  PRIORITY_VALUES,
  TASK_CATEGORY_VALUES,
  ISSUE_CATEGORY_VALUES,
  SEVERITY_VALUES,
  ISSUE_STATUS_VALUES,
  APPROVAL_STATUS_VALUES,
  SERVER_ASSET_TYPE_VALUES,
  ASSET_STATUS_VALUES,
  OPS_KIND_VALUES,
  OPS_STATUS_VALUES,
  VERIFICATION_STATUS_VALUES,
  RESEARCH_CATEGORY_VALUES,
  RESEARCH_EFFORT_VALUES,
  RECOMMENDATION_VALUES,
  RESEARCH_STATUS_VALUES,
  REPORT_TYPE_VALUES,
  REPORT_STATUS_VALUES,
} from "@/lib/enums";
import type { WebAgentTool, ToolOutput, NavigateDirective } from "./tools";
import { invoiceWriteTools } from "./invoice-write-tools";

/**
 * IRIS's WRITE tools — everything the agent can change on the website side of
 * Web Insight. One catalogue serves every channel:
 *
 *   - in-app IRIS (Agent mode, and "Full access" auto-run for safe tools),
 *   - MCP (`iris_ask` mode=agent → `iris_confirm`),
 *   - the Agent API for IntelligenceOS (Full-access keys: one POST action per
 *     tool, plus `iris_act`) — see src/lib/agent-api/write-actions.ts.
 *
 * Every tool calls the app's OWN server action (the same code as the button
 * on the page), so validation, the requireFullAccess / requireAdmin guards and
 * page refresh behave exactly like a person's click. Tools never touch the
 * database directly except to read the current record for a partial update or
 * to say "not found" instead of silently doing nothing.
 *
 * `destructive: true` = deletes data: always asks for confirmation in the app
 * and in `iris_act`, even with Full access on.
 * `adminOnly: true` = offered to admins only (the server action re-checks).
 *
 * The Invoice Agent's tools live in ./invoice-write-tools (finance roles per
 * organisation) and are appended to this catalogue.
 *
 * Not offered on purpose (security): user management, API keys / MCP tokens,
 * the IRIS access policy and Full-access switch, site settings and Google
 * connections — the agent must never widen its own or anyone's access.
 */

export interface WriteTool extends WebAgentTool {
  consequential: true;
  /** Offered to admins only. */
  adminOnly?: boolean;
  /** Agent API path for IntelligenceOS (POST). */
  apiPath: string;
  /** Short title for the Agent API manifest. */
  title: string;
  /** Agent API: the key must ALSO hold this read scope (e.g. invoices.read for finance tools). */
  requiresScope?: string;
}

// ─── Helpers ──────────────────────────────────────────────────────

/** Build a FormData from a flat object, skipping empty values (blank = not set). */
function fd(obj: Record<string, unknown>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && String(v) !== "") f.append(k, String(v));
  }
  return f;
}

function str(args: Record<string, unknown>, k: string): string | undefined {
  const v = args[k];
  return v === undefined || v === null || v === "" ? undefined : String(v).trim();
}

function has(args: Record<string, unknown>, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(args, k) && args[k] !== undefined && args[k] !== null;
}

function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

/** A stored date → YYYY-MM-DD ("" when empty). */
function ymd(v: unknown): string {
  if (v === null || v === undefined || v === "") return "";
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

/** A stored datetime → ISO string ("" when empty). */
function isoDateTime(v: unknown): string {
  if (v === null || v === undefined || v === "") return "";
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

/** One or more ids: "a", "a,b", "a b" → ["a","b"] (max 50). */
function idList(args: Record<string, unknown>, k = "id"): string[] {
  const raw = args[k];
  const parts = Array.isArray(raw) ? raw.map(String) : String(raw ?? "").split(/[\s,]+/);
  return [...new Set(parts.map((s) => s.trim()).filter(Boolean))].slice(0, 50);
}

function fail(message: string): ToolOutput {
  return { data: { ok: false, message } };
}

/** Turn a server action's FormState into tool output (field errors included). */
function fromState(res: FormState, nav?: NavigateDirective | ((id?: string) => NavigateDirective | undefined), extra: Record<string, unknown> = {}): ToolOutput {
  const ok = res.status === "success";
  const fieldErrors = res.fieldErrors && Object.keys(res.fieldErrors).length ? res.fieldErrors : undefined;
  const message = (res.message ?? (ok ? "Done." : "That didn't go through.")) + (fieldErrors ? " " + Object.entries(fieldErrors).map(([k, v]) => `${k}: ${v}`).join("; ") : "");
  return {
    data: { ok, message, id: res.id ?? null, ...(fieldErrors ? { fieldErrors } : {}), ...extra },
    navigate: ok ? (typeof nav === "function" ? nav(res.id) : nav) : undefined,
  };
}

/** Merge: the stored record's values, overridden by every field the caller gave. */
function merge(fields: readonly string[], current: Record<string, string>, args: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) out[f] = has(args, f) ? String(args[f]).trim() : current[f] ?? "";
  return out;
}

function rowStrings(row: Record<string, unknown>, fields: readonly string[], dateFields: readonly string[] = [], dateTimeFields: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) {
    const v = row[f];
    if (dateFields.includes(f)) out[f] = ymd(v);
    else if (dateTimeFields.includes(f)) out[f] = isoDateTime(v);
    else if (typeof v === "boolean") out[f] = v ? "true" : "";
    else out[f] = v === null || v === undefined ? "" : String(v);
  }
  return out;
}

async function exists(table: string, id: string): Promise<boolean> {
  return !!(await queryOne<{ id: string }>(`SELECT \`id\` FROM \`${table}\` WHERE \`id\` = ? LIMIT 1`, [id]));
}

/**
 * Run a void server action (status change / delete) for one or more ids,
 * reporting which ids were not found instead of silently doing nothing.
 */
async function forEachId(table: string, ids: string[], fn: (id: string) => Promise<void>, verb: string, nav: NavigateDirective): Promise<ToolOutput> {
  if (!ids.length) return fail("Give at least one id.");
  const done: string[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    if (!(await exists(table, id))) {
      missing.push(id);
      continue;
    }
    await fn(id);
    done.push(id);
  }
  const message =
    (done.length ? `${verb} ${done.length} item${done.length === 1 ? "" : "s"}.` : `Nothing ${verb.toLowerCase()}.`) +
    (missing.length ? ` Not found: ${missing.join(", ")}.` : "");
  return { data: { ok: done.length > 0, message, done, missing }, navigate: done.length ? nav : undefined };
}

const ID_PROP = { type: "string", description: "The record id (several ids may be comma separated)." };
const enumProp = (values: string[], description?: string) => ({ type: "string", enum: values, ...(description ? { description } : {}) });
const s = (description?: string) => ({ type: "string", ...(description ? { description } : {}) });
const n = (description?: string) => ({ type: "integer", ...(description ? { description } : {}) });
const obj = (required: string[], properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required, properties });

const NAV = {
  work: { path: "/work", label: "My Work" },
  issues: { path: "/issues", label: "Technical SEO Issues" },
  inspector: { path: "/inspector", label: "Page Inspector" },
  competitors: { path: "/competitors", label: "Competitor Intelligence" },
  operations: { path: "/operations", label: "Backend & Server" },
  reports: { path: "/reports", label: "Reports" },
  settings: { path: "/settings", label: "Settings & Integrations" },
} satisfies Record<string, NavigateDirective>;

// ─── Field lists (match the app's Zod schemas in src/lib/validation.ts) ──

const TASK_FIELDS = ["title", "description", "category", "status", "priority", "projectId", "issueId", "startDate", "dueDate", "completedDate", "estimatedMinutes", "actualMinutes", "progress", "relatedUrl", "notes", "completionSummary", "blocker", "nextAction"] as const;
const TASK_DATES = ["startDate", "dueDate", "completedDate"];
const TASK_PROPS = {
  title: s("Short task title"),
  description: s(),
  category: enumProp(TASK_CATEGORY_VALUES),
  status: enumProp(TASK_STATUS_VALUES),
  priority: enumProp(PRIORITY_VALUES),
  startDate: s("YYYY-MM-DD"),
  dueDate: s("YYYY-MM-DD"),
  estimatedMinutes: n(),
  actualMinutes: n(),
  progress: n("0–100"),
  relatedUrl: s(),
  notes: s(),
  completionSummary: s(),
  blocker: s(),
  nextAction: s(),
  issueId: s("Linked technical issue id"),
};

const ISSUE_FIELDS = ["title", "urls", "category", "evidence", "source", "severity", "priority", "impact", "recommendedFix", "status", "owner", "approvalStatus", "implementationNotes", "verificationResult", "dateDiscovered", "dateResolved"] as const;
const ISSUE_DATES = ["dateDiscovered", "dateResolved"];
const ISSUE_PROPS = {
  title: s(),
  urls: s("Affected URL(s), comma or newline separated"),
  category: enumProp(ISSUE_CATEGORY_VALUES),
  evidence: s(),
  source: s(),
  severity: enumProp(SEVERITY_VALUES),
  priority: enumProp(PRIORITY_VALUES),
  impact: s(),
  recommendedFix: s(),
  status: enumProp(ISSUE_STATUS_VALUES),
  owner: s(),
  approvalStatus: enumProp(APPROVAL_STATUS_VALUES),
  implementationNotes: s(),
  verificationResult: s(),
  dateDiscovered: s("YYYY-MM-DD"),
};

const RESEARCH_FIELDS = ["organisation", "website", "researchDate", "sourceUrl", "observation", "category", "evidence", "isAssumption", "relevance", "effort", "expectedBenefit", "measurement", "recommendation", "status", "followUpDate"] as const;
const RESEARCH_DATES = ["researchDate", "followUpDate"];
const RESEARCH_PROPS = {
  organisation: s("Competitor organisation"),
  website: s(),
  researchDate: s("YYYY-MM-DD (default today)"),
  sourceUrl: s(),
  observation: s("What was observed"),
  category: enumProp(RESEARCH_CATEGORY_VALUES),
  evidence: s(),
  isAssumption: { type: "boolean", description: "true when this is an assumption, not an observation" },
  relevance: s(),
  effort: enumProp(RESEARCH_EFFORT_VALUES),
  expectedBenefit: s(),
  measurement: s(),
  recommendation: enumProp(RECOMMENDATION_VALUES),
  status: enumProp(RESEARCH_STATUS_VALUES),
  followUpDate: s("YYYY-MM-DD"),
};

const ASSET_FIELDS = ["type", "name", "provider", "plan", "environment", "version", "url", "status", "sslExpiry", "notes"] as const;
const ASSET_PROPS = {
  type: enumProp(SERVER_ASSET_TYPE_VALUES),
  name: s(),
  provider: s(),
  plan: s(),
  environment: s("e.g. production, uat"),
  version: s(),
  url: s(),
  status: enumProp(ASSET_STATUS_VALUES),
  sslExpiry: s("YYYY-MM-DD"),
  notes: s(),
};

const OPS_FIELDS = ["occurredAt", "system", "title", "kind", "symptoms", "investigation", "resolution", "verificationStatus", "status", "httpStatus", "approvedBy", "responsiblePerson"] as const;
const OPS_PROPS = {
  occurredAt: s("When it happened, ISO date/time (default now)"),
  system: s("Affected system"),
  title: s(),
  kind: enumProp(OPS_KIND_VALUES),
  symptoms: s(),
  investigation: s(),
  resolution: s(),
  verificationStatus: enumProp(VERIFICATION_STATUS_VALUES),
  status: enumProp(OPS_STATUS_VALUES),
  httpStatus: n(),
  approvedBy: s(),
  responsiblePerson: s(),
};

function pick(args: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) if (has(args, f)) out[f] = args[f];
  return out;
}

// ─── The catalogue ────────────────────────────────────────────────

function catalogue(): WriteTool[] {
  return [
    // ── Work & tasks ──
    {
      name: "create_task",
      title: "Create a task",
      apiPath: "/tasks",
      consequential: true,
      readback: (a) => {
        const pri = str(a, "priority");
        const due = str(a, "dueDate");
        return `Create a task "${str(a, "title") ?? "(untitled)"}"${pri ? ` with ${pri} priority` : ""}${due ? `, due ${due}` : ""}.`;
      },
      description: "Create a new task in My Work. Use when the user asks to add/create a task or to-do.",
      inputSchema: obj(["title"], TASK_PROPS),
      run: async (a) => {
        const { createTask } = await import("@/app/work/actions");
        const res = await createTask(idleState, fd(pick(a, TASK_FIELDS)));
        return fromState(res, NAV.work, { taskId: res.id ?? null });
      },
    },
    {
      name: "update_task",
      title: "Update a task",
      apiPath: "/tasks/update",
      consequential: true,
      readback: (a) => `Update task ${str(a, "id") ?? "?"}: ${Object.keys(pick(a, TASK_FIELDS)).join(", ") || "no changes"}.`,
      description: "Change any field of an existing task (title, status, priority, due date, progress, notes, blocker, next action…). Only the fields given change. Find the id with read_search_tasks first.",
      inputSchema: obj(["id"], { id: s("Task id"), ...TASK_PROPS }),
      run: async (a) => {
        const id = str(a, "id");
        if (!id) return fail("id is required.");
        const row = await queryOne<Record<string, unknown>>("SELECT * FROM `Task` WHERE `id` = ? LIMIT 1", [id]);
        if (!row) return fail(`Task ${id} not found.`);
        const { updateTask } = await import("@/app/work/actions");
        const merged = merge(TASK_FIELDS, rowStrings(row, TASK_FIELDS, TASK_DATES), a);
        const res = await updateTask(idleState, fd({ id, ...merged }));
        return fromState(res, { path: `/work/${id}`, label: "Task" });
      },
    },
    {
      name: "set_task_status",
      title: "Change task status",
      apiPath: "/tasks/status",
      consequential: true,
      readback: (a) => `Set task ${idList(a).join(", ")} to ${str(a, "status") ?? "?"}.`,
      description: "Move one or more tasks to a status (e.g. mark done = completed, start = in_progress, blocked).",
      inputSchema: obj(["id", "status"], { id: ID_PROP, status: enumProp(TASK_STATUS_VALUES) }),
      run: async (a) => {
        const status = str(a, "status");
        if (!status || !TASK_STATUS_VALUES.includes(status)) return fail(`status must be one of: ${TASK_STATUS_VALUES.join(", ")}`);
        const { setTaskStatus } = await import("@/app/work/actions");
        return forEachId("Task", idList(a), (id) => setTaskStatus(id, status), "Updated", NAV.work);
      },
    },
    {
      name: "delete_task",
      title: "Delete a task",
      apiPath: "/tasks/delete",
      consequential: true,
      destructive: true,
      readback: (a) => `DELETE task ${idList(a).join(", ")} permanently.`,
      description: "Permanently delete one or more tasks.",
      inputSchema: obj(["id"], { id: ID_PROP }),
      run: async (a) => {
        const { deleteTask } = await import("@/app/work/actions");
        return forEachId("Task", idList(a), deleteTask, "Deleted", NAV.work);
      },
    },
    {
      name: "add_work_log",
      title: "Log work",
      apiPath: "/work-logs",
      consequential: true,
      readback: (a) => {
        const mins = str(a, "minutes");
        const date = str(a, "date");
        return `Log work: "${str(a, "summary") ?? "(no summary)"}"${mins ? ` (${mins} min)` : ""}${date ? ` on ${date}` : ""}.`;
      },
      description: "Add a daily work-log entry (what was done). Use when the user wants to log work they did.",
      inputSchema: obj(["summary"], {
        summary: s("What was done"),
        category: enumProp(TASK_CATEGORY_VALUES),
        minutes: n("Minutes spent"),
        date: s("YYYY-MM-DD (default today)"),
        taskId: s("Linked task id"),
      }),
      run: async (a) => {
        const { addWorkLog } = await import("@/app/work/actions");
        const res = await addWorkLog(idleState, fd({ ...pick(a, ["summary", "category", "minutes", "taskId"]), date: str(a, "date") ?? todayISO() }));
        return fromState(res, NAV.work);
      },
    },
    {
      name: "delete_work_log",
      title: "Delete a work-log entry",
      apiPath: "/work-logs/delete",
      consequential: true,
      destructive: true,
      readback: (a) => `DELETE work-log entry ${idList(a).join(", ")} permanently.`,
      description: "Permanently delete one or more work-log entries.",
      inputSchema: obj(["id"], { id: ID_PROP }),
      run: async (a) => {
        const { deleteWorkLog } = await import("@/app/work/actions");
        return forEachId("WorkLog", idList(a), deleteWorkLog, "Deleted", NAV.work);
      },
    },

    // ── Technical SEO issues ──
    {
      name: "record_issue",
      title: "Record a technical issue",
      apiPath: "/issues",
      consequential: true,
      readback: (a) => {
        const sev = str(a, "severity");
        return `Record an issue "${str(a, "title") ?? "(untitled)"}"${sev ? ` (${sev} severity)` : ""}.`;
      },
      description: "Record a technical SEO issue in the issue register.",
      inputSchema: obj(["title"], ISSUE_PROPS),
      run: async (a) => {
        const { createIssue } = await import("@/app/issues/actions");
        const res = await createIssue(idleState, fd(pick(a, ISSUE_FIELDS)));
        return fromState(res, NAV.issues, { issueId: res.id ?? null });
      },
    },
    {
      name: "update_issue",
      title: "Update a technical issue",
      apiPath: "/issues/update",
      consequential: true,
      readback: (a) => `Update issue ${str(a, "id") ?? "?"}: ${Object.keys(pick(a, ISSUE_FIELDS)).join(", ") || "no changes"}.`,
      description: "Change any field of an existing technical issue (status, severity, owner, approval, fix notes, verification…). Only the fields given change. Find the id with read_list_issues first.",
      inputSchema: obj(["id"], { id: s("Issue id"), ...ISSUE_PROPS, dateResolved: s("YYYY-MM-DD") }),
      run: async (a) => {
        const id = str(a, "id");
        if (!id) return fail("id is required.");
        const row = await queryOne<Record<string, unknown>>("SELECT * FROM `TechnicalIssue` WHERE `id` = ? LIMIT 1", [id]);
        if (!row) return fail(`Issue ${id} not found.`);
        const current = rowStrings(row, ISSUE_FIELDS, ISSUE_DATES);
        try {
          const urls = typeof row.urls === "string" ? JSON.parse(row.urls) : row.urls;
          current.urls = Array.isArray(urls) ? urls.join("\n") : "";
        } catch {
          current.urls = "";
        }
        const { updateIssue } = await import("@/app/issues/actions");
        const res = await updateIssue(idleState, fd({ id, ...merge(ISSUE_FIELDS, current, a) }));
        return fromState(res, NAV.issues);
      },
    },
    {
      name: "set_issue_status",
      title: "Change issue status",
      apiPath: "/issues/status",
      consequential: true,
      readback: (a) => `Set issue ${idList(a).join(", ")} to ${str(a, "status") ?? "?"}.`,
      description: "Move one or more technical issues to a status.",
      inputSchema: obj(["id", "status"], { id: ID_PROP, status: enumProp(ISSUE_STATUS_VALUES) }),
      run: async (a) => {
        const status = str(a, "status");
        if (!status || !ISSUE_STATUS_VALUES.includes(status)) return fail(`status must be one of: ${ISSUE_STATUS_VALUES.join(", ")}`);
        const { setIssueStatus } = await import("@/app/issues/actions");
        return forEachId("TechnicalIssue", idList(a), (id) => setIssueStatus(id, status), "Updated", NAV.issues);
      },
    },
    {
      name: "delete_issue",
      title: "Delete a technical issue",
      apiPath: "/issues/delete",
      consequential: true,
      destructive: true,
      readback: (a) => `DELETE issue ${idList(a).join(", ")} permanently.`,
      description: "Permanently delete one or more technical issues.",
      inputSchema: obj(["id"], { id: ID_PROP }),
      run: async (a) => {
        const { deleteIssue } = await import("@/app/issues/actions");
        return forEachId("TechnicalIssue", idList(a), deleteIssue, "Deleted", NAV.issues);
      },
    },

    // ── Page Inspector ──
    {
      name: "start_audit",
      title: "Run a page audit",
      apiPath: "/inspector/audits",
      consequential: true,
      readback: (a) => `Run a Page Inspector audit on ${str(a, "url") ?? "(no URL)"}.`,
      description: "Run a Page Inspector audit on a URL (on-page SEO / technical checks). Then the user is taken to the audit result.",
      inputSchema: obj(["url"], { url: s("Full URL to audit, e.g. https://atlasuniversity.edu.in/") }),
      run: async (a) => {
        const { runAudit } = await import("@/app/inspector/actions");
        const res = await runAudit(idleState, fd({ url: str(a, "url") }));
        return fromState(res, (id) => (id ? { path: `/inspector/${id}`, label: "Page Inspector" } : NAV.inspector));
      },
    },
    {
      name: "create_issue_from_finding",
      title: "Turn an audit finding into an issue",
      apiPath: "/inspector/findings/issue",
      consequential: true,
      readback: (a) => `Create a technical issue from audit finding ${str(a, "findingId") ?? "?"}.`,
      description: "Promote a Page Inspector audit finding into the Technical SEO Issues register.",
      inputSchema: obj(["findingId"], { findingId: s("Audit finding id") }),
      run: async (a) => {
        const id = str(a, "findingId");
        if (!id) return fail("findingId is required.");
        const { createIssueFromFinding } = await import("@/app/inspector/actions");
        return fromState(await createIssueFromFinding(id), NAV.issues);
      },
    },
    {
      name: "delete_audit",
      title: "Delete a page audit",
      apiPath: "/inspector/audits/delete",
      consequential: true,
      destructive: true,
      readback: (a) => `DELETE page audit ${idList(a).join(", ")} permanently.`,
      description: "Permanently delete one or more Page Inspector audits.",
      inputSchema: obj(["id"], { id: ID_PROP }),
      run: async (a) => {
        const { deleteAudit } = await import("@/app/inspector/actions");
        return forEachId("PageAudit", idList(a), deleteAudit, "Deleted", NAV.inspector);
      },
    },

    // ── Competitor intelligence ──
    {
      name: "add_competitor_research",
      title: "Add competitor research",
      apiPath: "/competitors",
      consequential: true,
      readback: (a) => `Add competitor research on ${str(a, "organisation") ?? "?"}: "${(str(a, "observation") ?? "").slice(0, 80)}".`,
      description: "Add a competitor research entry (an observation, its evidence and a recommendation).",
      inputSchema: obj(["organisation", "observation"], RESEARCH_PROPS),
      run: async (a) => {
        const { createResearch } = await import("@/app/competitors/actions");
        const res = await createResearch(idleState, fd({ ...pick(a, RESEARCH_FIELDS), researchDate: str(a, "researchDate") ?? todayISO() }));
        return fromState(res, NAV.competitors);
      },
    },
    {
      name: "update_competitor_research",
      title: "Update competitor research",
      apiPath: "/competitors/update",
      consequential: true,
      readback: (a) => `Update competitor research ${str(a, "id") ?? "?"}: ${Object.keys(pick(a, RESEARCH_FIELDS)).join(", ") || "no changes"}.`,
      description: "Change any field of a competitor research entry. Only the fields given change.",
      inputSchema: obj(["id"], { id: s("Research entry id"), ...RESEARCH_PROPS }),
      run: async (a) => {
        const id = str(a, "id");
        if (!id) return fail("id is required.");
        const row = await queryOne<Record<string, unknown>>("SELECT * FROM `CompetitorResearch` WHERE `id` = ? LIMIT 1", [id]);
        if (!row) return fail(`Research entry ${id} not found.`);
        const current = rowStrings(row, RESEARCH_FIELDS, RESEARCH_DATES);
        current.isAssumption = row.isAssumption === true || row.isAssumption === 1 || row.isAssumption === "1" ? "true" : "";
        const merged = merge(RESEARCH_FIELDS, current, a);
        if (has(a, "isAssumption")) merged.isAssumption = a.isAssumption === true || String(a.isAssumption) === "true" ? "true" : "";
        const { updateResearch } = await import("@/app/competitors/actions");
        return fromState(await updateResearch(idleState, fd({ id, ...merged })), NAV.competitors);
      },
    },
    {
      name: "set_research_status",
      title: "Change competitor research status",
      apiPath: "/competitors/status",
      consequential: true,
      readback: (a) => `Set competitor research ${idList(a).join(", ")} to ${str(a, "status") ?? "?"}.`,
      description: "Move one or more competitor research entries to a status.",
      inputSchema: obj(["id", "status"], { id: ID_PROP, status: enumProp(RESEARCH_STATUS_VALUES) }),
      run: async (a) => {
        const status = str(a, "status");
        if (!status || !RESEARCH_STATUS_VALUES.includes(status)) return fail(`status must be one of: ${RESEARCH_STATUS_VALUES.join(", ")}`);
        const { setResearchStatus } = await import("@/app/competitors/actions");
        return forEachId("CompetitorResearch", idList(a), (id) => setResearchStatus(id, status), "Updated", NAV.competitors);
      },
    },
    {
      name: "delete_competitor_research",
      title: "Delete competitor research",
      apiPath: "/competitors/delete",
      consequential: true,
      destructive: true,
      readback: (a) => `DELETE competitor research ${idList(a).join(", ")} permanently.`,
      description: "Permanently delete one or more competitor research entries.",
      inputSchema: obj(["id"], { id: ID_PROP }),
      run: async (a) => {
        const { deleteResearch } = await import("@/app/competitors/actions");
        return forEachId("CompetitorResearch", idList(a), deleteResearch, "Deleted", NAV.competitors);
      },
    },

    // ── Backend & server ──
    {
      name: "add_server_asset",
      title: "Add a server / asset",
      apiPath: "/operations/assets",
      consequential: true,
      readback: (a) => `Add ${str(a, "type") ?? "an asset"} "${str(a, "name") ?? "?"}" to the server inventory.`,
      description: "Add a server, application, domain or other asset to the server inventory.",
      inputSchema: obj(["name"], ASSET_PROPS),
      run: async (a) => {
        const { createServerAsset } = await import("@/app/operations/actions");
        return fromState(await createServerAsset(idleState, fd(pick(a, ASSET_FIELDS))), NAV.operations);
      },
    },
    {
      name: "update_server_asset",
      title: "Update a server / asset",
      apiPath: "/operations/assets/update",
      consequential: true,
      readback: (a) => `Update server asset ${str(a, "id") ?? "?"}: ${Object.keys(pick(a, ASSET_FIELDS)).join(", ") || "no changes"}.`,
      description: "Change any field of a server inventory asset. Only the fields given change.",
      inputSchema: obj(["id"], { id: s("Asset id"), ...ASSET_PROPS }),
      run: async (a) => {
        const id = str(a, "id");
        if (!id) return fail("id is required.");
        const row = await queryOne<Record<string, unknown>>("SELECT * FROM `ServerAsset` WHERE `id` = ? LIMIT 1", [id]);
        if (!row) return fail(`Asset ${id} not found.`);
        const { updateServerAsset } = await import("@/app/operations/actions");
        const merged = merge(ASSET_FIELDS, rowStrings(row, ASSET_FIELDS, ["sslExpiry"]), a);
        return fromState(await updateServerAsset(idleState, fd({ id, ...merged })), NAV.operations);
      },
    },
    {
      name: "delete_server_asset",
      title: "Delete a server / asset",
      apiPath: "/operations/assets/delete",
      consequential: true,
      destructive: true,
      readback: (a) => `DELETE server asset ${idList(a).join(", ")} permanently.`,
      description: "Permanently delete one or more server inventory assets (stops monitoring them).",
      inputSchema: obj(["id"], { id: ID_PROP }),
      run: async (a) => {
        const { deleteServerAsset } = await import("@/app/operations/actions");
        return forEachId("ServerAsset", idList(a), deleteServerAsset, "Deleted", NAV.operations);
      },
    },
    {
      name: "add_monitored_domain",
      title: "Start monitoring a domain",
      apiPath: "/operations/domains",
      consequential: true,
      readback: (a) => `Start monitoring ${str(a, "domain") ?? "?"}${str(a, "environment") ? ` (${str(a, "environment")})` : ""}.`,
      description: "Add a domain or URL to live uptime / SSL monitoring.",
      inputSchema: obj(["domain"], { domain: s("Domain or URL, e.g. uat-webinsight.atlasskilltech.app"), environment: enumProp(["production", "uat"]) }),
      run: async (a) => {
        const { addMonitoredDomain } = await import("@/app/operations/actions");
        return fromState(await addMonitoredDomain(idleState, fd(pick(a, ["domain", "environment"]))), NAV.operations);
      },
    },
    {
      name: "set_domain_environment",
      title: "Move a monitored domain between Production and UAT",
      apiPath: "/operations/domains/environment",
      consequential: true,
      readback: (a) => `Mark monitored domain ${idList(a).join(", ")} as ${str(a, "environment") ?? "?"}.`,
      description: "Set a monitored domain's environment (production or uat).",
      inputSchema: obj(["id", "environment"], { id: ID_PROP, environment: enumProp(["production", "uat"]) }),
      run: async (a) => {
        const env = str(a, "environment");
        if (env !== "production" && env !== "uat") return fail("environment must be production or uat.");
        const { setMonitoredDomainEnvironmentAction } = await import("@/app/operations/actions");
        return forEachId("ServerAsset", idList(a), (id) => setMonitoredDomainEnvironmentAction(id, env), "Updated", NAV.operations);
      },
    },
    {
      name: "check_domains_now",
      title: "Check monitored domains now",
      apiPath: "/operations/domains/check",
      consequential: true,
      readback: () => "Run the uptime / SSL check on every monitored domain now.",
      description: "Health-check every monitored domain now (instead of waiting for the scheduler) and return their status.",
      inputSchema: obj([], {}),
      run: async () => {
        const { checkMonitoredDomainsAction } = await import("@/app/operations/actions");
        const rows = await checkMonitoredDomainsAction();
        const down = rows.filter((r) => r.monitorState === "down").map((r) => r.name);
        return {
          data: {
            ok: true,
            message: `Checked ${rows.length} domain${rows.length === 1 ? "" : "s"}${down.length ? `; down: ${down.join(", ")}` : "; none down"}.`,
            domains: rows.map((r) => ({ id: r.id, name: r.name, url: r.url, environment: r.environment, state: r.monitorState, httpStatus: r.lastHttpStatus, responseTimeMs: r.responseTimeMs })),
          },
          navigate: NAV.operations,
        };
      },
    },
    {
      name: "add_ops_log",
      title: "Record an operations log entry",
      apiPath: "/operations/logs",
      consequential: true,
      readback: (a) => `Record an operations log entry "${str(a, "title") ?? "?"}" for ${str(a, "system") ?? "?"}.`,
      description: "Record an operations log entry (incident, deployment, maintenance task…).",
      inputSchema: obj(["system", "title"], OPS_PROPS),
      run: async (a) => {
        const { createOpsLog } = await import("@/app/operations/actions");
        return fromState(await createOpsLog(idleState, fd({ ...pick(a, OPS_FIELDS), occurredAt: str(a, "occurredAt") ?? new Date().toISOString() })), NAV.operations);
      },
    },
    {
      name: "update_ops_log",
      title: "Update an operations log entry",
      apiPath: "/operations/logs/update",
      consequential: true,
      readback: (a) => `Update operations log entry ${str(a, "id") ?? "?"}: ${Object.keys(pick(a, OPS_FIELDS)).join(", ") || "no changes"}.`,
      description: "Change any field of an operations log entry (status, resolution, verification…). Only the fields given change.",
      inputSchema: obj(["id"], { id: s("Log entry id"), ...OPS_PROPS }),
      run: async (a) => {
        const id = str(a, "id");
        if (!id) return fail("id is required.");
        const row = await queryOne<Record<string, unknown>>("SELECT * FROM `OperationsLog` WHERE `id` = ? LIMIT 1", [id]);
        if (!row) return fail(`Log entry ${id} not found.`);
        const { updateOpsLog } = await import("@/app/operations/actions");
        const merged = merge(OPS_FIELDS, rowStrings(row, OPS_FIELDS, [], ["occurredAt"]), a);
        return fromState(await updateOpsLog(idleState, fd({ id, ...merged })), NAV.operations);
      },
    },
    {
      name: "delete_ops_log",
      title: "Delete an operations log entry",
      apiPath: "/operations/logs/delete",
      consequential: true,
      destructive: true,
      readback: (a) => `DELETE operations log entry ${idList(a).join(", ")} permanently.`,
      description: "Permanently delete one or more operations log entries.",
      inputSchema: obj(["id"], { id: ID_PROP }),
      run: async (a) => {
        const { deleteOpsLog } = await import("@/app/operations/actions");
        return forEachId("OperationsLog", idList(a), deleteOpsLog, "Deleted", NAV.operations);
      },
    },

    // ── Reports ──
    {
      name: "create_report",
      title: "Generate a report",
      apiPath: "/reports",
      consequential: true,
      readback: (a) => `Generate a ${str(a, "type") ?? "weekly"} report "${str(a, "title") ?? "?"}" for ${str(a, "periodStart") ?? "?"} → ${str(a, "periodEnd") ?? "?"}.`,
      description: "Generate a report for a period (it snapshots the current SEO, analytics, work and issue figures).",
      inputSchema: obj(["title", "periodStart", "periodEnd"], {
        title: s(),
        type: enumProp(REPORT_TYPE_VALUES),
        periodStart: s("YYYY-MM-DD"),
        periodEnd: s("YYYY-MM-DD"),
        executiveSummary: s(),
        status: enumProp(REPORT_STATUS_VALUES),
      }),
      run: async (a) => {
        const { createReport } = await import("@/app/reports/actions");
        const res = await createReport(idleState, fd(pick(a, ["title", "type", "periodStart", "periodEnd", "executiveSummary", "status"])));
        return fromState(res, (id) => (id ? { path: `/reports/${id}`, label: "Report" } : NAV.reports));
      },
    },
    {
      name: "update_report",
      title: "Edit a report",
      apiPath: "/reports/update",
      consequential: true,
      readback: (a) => `Update report ${str(a, "id") ?? "?"}: ${Object.keys(pick(a, ["title", "executiveSummary", "status"])).join(", ") || "no changes"}.`,
      description: "Change a report's title, executive summary or status (draft / final…). Only the fields given change.",
      inputSchema: obj(["id"], { id: s("Report id"), title: s(), executiveSummary: s(), status: enumProp(REPORT_STATUS_VALUES) }),
      run: async (a) => {
        const id = str(a, "id");
        if (!id) return fail("id is required.");
        const row = await queryOne<Record<string, unknown>>("SELECT `id`,`title`,`executiveSummary`,`status` FROM `Report` WHERE `id` = ? LIMIT 1", [id]);
        if (!row) return fail(`Report ${id} not found.`);
        const merged = merge(["title", "executiveSummary", "status"], rowStrings(row, ["title", "executiveSummary", "status"]), a);
        // updateReport stores the summary as given, so keep an empty summary as "" (not skipped).
        const f = fd({ id, title: merged.title, status: merged.status });
        f.append("executiveSummary", merged.executiveSummary);
        const { updateReport } = await import("@/app/reports/actions");
        return fromState(await updateReport(idleState, f), { path: `/reports/${id}`, label: "Report" });
      },
    },
    {
      name: "regenerate_report",
      title: "Refresh a report's figures",
      apiPath: "/reports/regenerate",
      consequential: true,
      readback: (a) => `Refresh the figures of report ${str(a, "id") ?? "?"} from current data.`,
      description: "Rebuild a report's frozen figures from the current data for its stored period.",
      inputSchema: obj(["id"], { id: s("Report id") }),
      run: async (a) => {
        const id = str(a, "id");
        if (!id) return fail("id is required.");
        const { regenerateReport } = await import("@/app/reports/actions");
        return fromState(await regenerateReport(id), { path: `/reports/${id}`, label: "Report" });
      },
    },
    {
      name: "delete_report",
      title: "Delete a report",
      apiPath: "/reports/delete",
      consequential: true,
      destructive: true,
      readback: (a) => `DELETE report ${idList(a).join(", ")} permanently.`,
      description: "Permanently delete one or more reports.",
      inputSchema: obj(["id"], { id: ID_PROP }),
      run: async (a) => {
        const { deleteReport } = await import("@/app/reports/actions");
        return forEachId("Report", idList(a), deleteReport, "Deleted", NAV.reports);
      },
    },

    // ── Data sync & notifications (admins) ──
    {
      name: "sync_google_data",
      title: "Sync Search Console / GA4 now",
      apiPath: "/integrations/sync",
      adminOnly: true,
      consequential: true,
      readback: (a) => `Sync the last 28 days of ${str(a, "provider") === "ga4" ? "Google Analytics 4" : "Search Console"} data now.`,
      description: "Admins: pull the latest 28 days from Google Search Console (gsc) or Google Analytics 4 (ga4) now. full=true pulls ~16 months of history instead.",
      inputSchema: obj(["provider"], { provider: enumProp(["gsc", "ga4"]), full: { type: "boolean", description: "true = full ~16-month backfill (slow)" } }),
      run: async (a) => {
        const provider = str(a, "provider");
        if (provider !== "gsc" && provider !== "ga4") return fail("provider must be gsc or ga4.");
        const { syncProvider, backfillProvider } = await import("@/app/settings/actions");
        const full = a.full === true || String(a.full) === "true";
        return fromState(await (full ? backfillProvider(provider) : syncProvider(provider)), NAV.settings);
      },
    },
    {
      name: "send_test_report",
      title: "Send the daily status report now",
      apiPath: "/notifications/test-report",
      adminOnly: true,
      consequential: true,
      readback: () => "Email the daily status report to the configured recipients now.",
      description: "Admins: email the daily status report to the configured recipients now.",
      inputSchema: obj([], {}),
      run: async () => {
        const { sendTestReport } = await import("@/app/settings/actions");
        return fromState(await sendTestReport(), NAV.settings);
      },
    },
    {
      name: "send_test_alert",
      title: "Send a test alert email",
      apiPath: "/notifications/test-alert",
      adminOnly: true,
      consequential: true,
      readback: () => "Send a test down-alert email to the configured recipients.",
      description: "Admins: send a test site-down alert email to the configured alert recipients.",
      inputSchema: obj([], {}),
      run: async () => {
        const { sendTestAlert } = await import("@/app/settings/actions");
        return fromState(await sendTestAlert(), NAV.settings);
      },
    },

    // ── Invoice Agent (finance) ──
    ...invoiceWriteTools(),
  ];
}

/** Every write tool (all roles), for the Agent API catalogue and tests. */
export function allWriteTools(): WriteTool[] {
  return catalogue();
}

/** The write tools this user may be offered (admin-only tools for admins). */
export function writeToolsFor(user: AgentUser): WriteTool[] {
  return catalogue().filter((t) => !t.adminOnly || user.role === "admin");
}

/** Names of every consequential (write) tool — used by MCP, prompts and tests. */
export const WRITE_TOOL_NAMES: readonly string[] = catalogue().map((t) => t.name);
