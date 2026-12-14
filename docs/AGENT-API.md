# Agent API — connecting Atlas Web Insight to IntelligenceOS

Atlas Web Insight exposes a **read-only Agent API** so the ATLAS **IntelligenceOS**
"super agent" (and its voice assistant) can read this workspace's data — tasks,
SEO/analytics, page audits, technical issues, server/operations status,
competitor research and reports — and answer questions about it.

It implements the **ATLAS Agent API** contract (`atlas-agent-api/1`), the same
one the CRM, Dashboard, HRMS and other ATLAS projects use, so IntelligenceOS
connects to it exactly like any other project.

---

## How it works

1. An **admin** opens **Settings → Agent API** and generates a key, ticking what
   it may read. The key is shown **once** — only its SHA-256 hash is stored.
2. In **IntelligenceOS → Connectors → Connect project**, the admin enters a
   project name, the **Agent API URL** and the key.
3. IntelligenceOS calls `GET <url>/manifest`; Web Insight returns **only the
   actions that key allows**. Those appear on the project's card ("View access").
4. Agents call those actions. Every request carries the key as
   `Authorization: Bearer <key>`, and Web Insight re-checks the key, its scopes,
   expiry, revocation and (optionally) the acting user **on every request**.

**Agent API URL:**

```
https://<your-web-insight-host>/api/agent-api
```

The exact URL (with your real host) is shown on the **Settings → Agent API**
page, ready to copy.

---

## What the key can read (scopes)

Every scope is **read-only**. Presets: *Read everything* (default) or *Website
only*. Individual areas:

| Scope | Area | Reads |
|---|---|---|
| `overview.read` | Executive overview + IRIS | Open/in-progress/done task counts, priority issues, sites up/down, latest data date; and the IRIS actions (see below), limited to the other areas ticked. |
| `work.read` | Work & tasks | Tasks, their activity timeline, and the daily work log. |
| `seo.read` | SEO & analytics | Search Console + GA4 totals, trends, top pages and top queries. |
| `inspector.read` | Page audits | Page Inspector audits and their rules-based findings. |
| `issues.read` | Technical issues | The technical SEO issue register. |
| `operations.read` | Backend & server | Server/asset inventory, monitor state, SSL expiry, operations log. |
| `competitors.read` | Competitors | Structured competitor research (observations vs assumptions). |
| `reports.read` | Reports | Generated weekly/monthly reports and their snapshots. |
| `settings.read` | Site & integrations | Website property and integration connection status (no secrets). **Admins only:** a non-admin acting user is refused it (and the in-app agent never offers it to them), mirroring the admin-only Settings pages. |
| `invoices.read` | Invoice Agent (finance) | Invoice counts & outstanding totals, invoices (supplier/customer, amounts, due dates, status), what the Invoice Agent has done, and connected inboxes. No bank details or tokens. Reads the separate `atlas_invoice` database; a delegated key is limited to the organisations the acting user belongs to. |

The API never exposes passwords, OAuth tokens, or other users' personal
contact details. With the area scopes above it performs **no writes or
deletes**; writes need the opt-in Full access scope below.

---

## Full access (optional): let IntelligenceOS make changes

A key is **read-only** unless an admin turns on **Full access** for it
(scope `actions.write`). In **Settings → Agent API**, each active key has a
**Give full access** / **Make read-only** button. This changes only the key's
permissions: the key string stays the same, so **IntelligenceOS keeps using the
key it already has**. Click **Re-check access** in IntelligenceOS afterwards so
it reloads the manifest.

With Full access the manifest also lists `POST` actions (`risk: "write"`), one
for each IRIS write tool (`src/lib/web-agent/write-tools.ts`). This is the same
catalogue in-app IRIS uses in Agent mode. Params can be sent as a JSON body or
in the query string.

| Area | Actions (path) |
|---|---|
| Tasks & work log | `create_task` (`/tasks`), `update_task` (`/tasks/update`), `set_task_status` (`/tasks/status`), `delete_task` (`/tasks/delete`), `add_work_log` (`/work-logs`), `delete_work_log` (`/work-logs/delete`) |
| Technical issues | `record_issue` (`/issues`), `update_issue` (`/issues/update`), `set_issue_status` (`/issues/status`), `delete_issue` (`/issues/delete`) |
| Page Inspector | `start_audit` (`/inspector/audits`), `create_issue_from_finding` (`/inspector/findings/issue`), `delete_audit` (`/inspector/audits/delete`) |
| Competitors | `add_competitor_research` (`/competitors`), `update_competitor_research` (`/competitors/update`), `set_research_status` (`/competitors/status`), `delete_competitor_research` (`/competitors/delete`) |
| Backend & server | `add_server_asset` (`/operations/assets`), `update_server_asset` (`/operations/assets/update`), `delete_server_asset` (`/operations/assets/delete`), `add_monitored_domain` (`/operations/domains`), `set_domain_environment` (`/operations/domains/environment`), `check_domains_now` (`/operations/domains/check`), `add_ops_log` (`/operations/logs`), `update_ops_log` (`/operations/logs/update`), `delete_ops_log` (`/operations/logs/delete`) |
| Reports | `create_report` (`/reports`), `update_report` (`/reports/update`), `regenerate_report` (`/reports/regenerate`), `delete_report` (`/reports/delete`) |
| Invoice Agent (needs `invoices.read` on the key too; finance role per organisation) | `approve_invoice_forward` (`/invoices/forwards/approve`), `dismiss_invoice_forward` (`/invoices/forwards/dismiss`), `forward_invoice_email` (`/invoices/emails/forward`), `sync_invoice_inbox` (`/invoices/inboxes/sync`), `rescan_invoice_inbox` (`/invoices/inboxes/rescan`), `set_invoice_auto_forward` (`/invoices/inboxes/auto-forward`), `disconnect_invoice_inbox` (`/invoices/inboxes/disconnect`), `set_invoice_finance_destination` (`/invoices/settings/destination`), `add_invoice_cc_recipient` / `update_invoice_cc_recipient` / `remove_invoice_cc_recipient` (`/invoices/settings/cc[/update|/remove]`), `add_invoice_sender_filter` / `remove_invoice_sender_filter` (`/invoices/settings/senders[/remove]`), `add_invoice_document_type` / `remove_invoice_document_type` (`/invoices/settings/document-types[/remove]`), `update_invoice_organization` (`/invoices/organizations/update`). Each takes an optional `organization` (id or name). |
| Admins only | `sync_google_data` (`/integrations/sync`), `send_test_report` (`/notifications/test-report`), `send_test_alert` (`/notifications/test-alert`) |
| IRIS | `iris_act` (`/iris/act`, `instruction`*): IRIS carries out a plain-language instruction at once. A delete comes back as a proposal instead. `iris_confirm` / `iris_cancel` (`id`*) run or cancel a waiting proposal. |

- **Update tools change only the fields you send.** The other fields keep their
  stored values.
- **Status and delete tools take one or more ids** (comma separated). They
  report any id that wasn't found.
- **Invoice actions follow the person's finance role** in each organisation,
  exactly as on the Invoice Agent pages. Inboxes, CC recipients and sender rules
  can be named by address or pattern. Two new reads list the ids an agent needs:
  `list_invoice_forwards` (`/invoices/forwards`) and `invoice_settings`
  (`/invoices/settings`).
- **Some changes are deliberately not offered:** user management, finance-team
  membership and roles, creating or (de)activating organisations, connecting a
  Gmail inbox, API keys and MCP tokens, the IRIS access policy and Full-access
  switch, site settings and Google connections. The agent must never widen its
  own or anyone else's access.

The safety rules still apply:

- **It acts as the named user.** Each write runs as the `X-IntelligenceOS-User`
  person, through the same server actions and guards as their own click. A call
  that names nobody gets `USER_REQUIRED`.
- **The IRIS role policy decides who can make changes**
  (Settings → IRIS agent → `actions`). If the user's role has changes off,
  write calls get `403 USER_CANNOT_CHANGE` and the manifest leaves them out.
  Invoice-only users are always refused.
- **A read-only key gets `403 KEY_READ_ONLY`** on a write call.
- **Every change is recorded.** It goes through the IRIS action ledger
  (`IrisAgentAction`, source `api`) and shows in IRIS activity and the request
  log.
- If a change fails it returns an error (`400` for bad params, `422` if the
  change was refused). It never returns a false "ok".

---

## Acts as the signed-in user (required)

Every action call must carry `X-IntelligenceOS-User: <email>` (IntelligenceOS
sends the agent owner's email when "This project acts as the signed-in user" is
ticked on the connector), and Web Insight answers only with that person's
permissions. Web Insight resolves the email to an **active** user with full
access and refuses (`403`) otherwise.

A call that names nobody is **refused**, whatever the key's
"Act as the signed-in user" setting says (that checkbox no longer relaxes
anything — a key never acts on its own and is never treated as an admin):

```json
403 { "error": "IntelligenceOS must name the signed-in user (X-IntelligenceOS-User). Calls without a user are refused.", "code": "USER_REQUIRED" }
```

**Exempt:** `GET /api/agent-api/manifest` works without the header (it is read
while an admin connects the project). Without a user it is only the catalogue of
the key's actions — no user data.

---

## Security

- Keys are random (`atl_` + 32 random bytes), shown once, stored only as
  `sha256(key)`, and compared in constant time.
- Optional **expiry** and **IP allowlist** (restrict to the IntelligenceOS
  server). Any key can be **revoked** instantly.
- **Rate limited** per key. Requests are logged (`AgentApiLog`) with the key,
  action, acting user, status and timing — shown under *Recent requests*.
- `401` = bad/expired/revoked key (IntelligenceOS marks the project "Needs
  attention"); `403` = key valid but not allowed this action/area/user, or
  no user named (`code: "USER_REQUIRED"`);
  `429` = too many requests; `503` = store temporarily unavailable.

---

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/agent-api/manifest` | The actions this key (and user) may use. |
| `GET` | `/api/agent-api/<action-path>` | Run one read action (see the manifest). |

Example (replace the host and key):

```bash
curl -s https://<host>/api/agent-api/manifest \
  -H "Authorization: Bearer atl_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"

curl -s "https://<host>/api/agent-api/tasks?status=in_progress&limit=20" \
  -H "Authorization: Bearer atl_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
```

---

## IRIS — Web Insight's portal agent

IntelligenceOS knows each ATLAS portal by its agent. Web Insight's is **IRIS**
(*Insight, Reporting & Intelligence Scout*, "Web Analyst · Web Insight",
`#0891b2`; avatar `public/agents/iris.svg`, the approved art copied
byte-for-byte — never redraw it). The manifest carries an `agent` block
`{ name, meaning, role, color, avatarUrl }` and four read actions, all `GET`,
risk `read`, behind **`overview.read`**. Each answer is narrowed further to the
areas the key's other scopes (and the acting user) allow — `overview.read`
alone never reveals an area's data.

| Action | Path | Answer |
|---|---|---|
| `iris_brain` | `/iris/brain` | `{ agent, portal, version, builtAt, stale, building, nextRebuildAfter, scope: { areas, actingAs }, volumes, observations: [{ id, area, severity, title, count, question, fix, link }], gaps: [{ area, error }], note }` — overdue / blocked tasks, critical & high issues, sites down, SSL expiring, SEO / GA4 drops ≥ 20 % vs the previous 28 days, weekly report due, overdue invoices. Cached in memory per key + user, rebuilt at most once per 5 min. |
| `iris_memory` | `/iris/memory` (`refresh=1`) | `{ agent, portal, version, builtAt, scope, status: { builtAt, building, version, collections, gaps, state }, tables: [{ table, schema, area, purpose, rows, sampled, newest, oldest, columns: [{ name, type, fill, personal?, top? }], relations: [{ column, to, declared }], secretColumnsSkipped, restricted? }], gaps: [{ table, error }], orgRules: [], note }` |
| `iris_activity` | `/iris/activity` (`since`, `limit`) | `{ persona, status: { state, workingNow, waitingConfirmations, lastActivityAt }, today: { asks, proposals, actions, missions, failures }, recent: [{ id, kind, state, title, ref, count, durationMs, actorRole, startedAt, endedAt, link }], sources, gaps }` |
| `ask_iris` | `/iris/ask` (`question` required; `q` / `prompt` / `message` also accepted; `tz`) | `{ agent, answer, mode: "ai" \| "brief", toolsUsed, basedOn: { brainBuiltAt, observations, areas }, readOnly: true, note?, answeredAt }` |

- **Memory** is a read-only scan of the app database (and the Invoice Agent
  database when it is separate): `information_schema`, ≤ 200-row samples
  ordered by primary key, 5 s per statement, a 60 s total budget
  (`IRIS_MEMORY_BUDGET_MS`) with resume, a short pause between tables, failures
  recorded as gaps. Redaction follows the ATLAS memory spec (Amendment 1 + 2,
  token-based): secret columns are never selected, personal columns are reduced
  to "has a value" inside MySQL, sampled values pass the value filter, and
  web-session / auth-token tables keep only a row estimate. No table is
  written: the scan is cached **in memory** (the app has no key-value settings
  table), built on first read, refreshed in the background after 24 h or on
  `refresh=1`, single-flight per process (the app runs as one instance).
- **Activity** is derived — no new table — from `AgentApiLog` (IntelligenceOS
  calls; manifest and activity polls are hidden), the Invoice Agent's
  `agent_runs` / `agent_approvals` (with `invoices.read`; pending approvals are
  the org-wide `waitingConfirmations` count), and an in-process ring for in-app
  asks, brain rebuilds and memory scans. Titles never carry the question or
  personal values. A non-admin acting user sees only their own rows.
- **Ask** uses the same LLM settings as the in-app agent (`AI_API_KEY`, optional
  `AI_PROVIDER` / `AI_MODEL`) with read-only tools over the same read catalogue,
  narrowed to the key's scopes and run as the acting user — no write or
  navigate tools. Without an LLM (or if it fails) it answers deterministically
  from the brain (`mode: "brief"`) and says so in `note`; it never invents a
  figure. Personal contact details are scrubbed from the answer.
- In the app, the floating assistant and the topbar button present IRIS (name +
  avatar), and Settings → Agent API shows IRIS in its header.

---

## Where it lives in the code

| File | Role |
|---|---|
| `src/lib/agent-api/keys.ts` | Key generation, hashing, bearer/IP helpers. |
| `src/lib/agent-api/scopes.ts` | The read-scope catalogue, presets and the opt-in `actions.write` (Full access) scope. |
| `src/lib/web-agent/write-tools.ts` | IRIS's write-tool catalogue (app, MCP and Agent API). |
| `src/lib/web-agent/invoice-write-tools.ts` | Invoice Agent write tools (finance-role checked per organisation). |
| `src/lib/agent-api/write-actions.ts` | Full-access API actions built from that catalogue, run as the user through the IRIS ledger. |
| `src/lib/agent-api/repo.ts` | `AgentApiKey` / `AgentApiLog` persistence. |
| `src/lib/agent-api/actions.ts` | The read-only action catalogue + handlers. |
| `src/lib/agent-api/iris-actions.ts` | `ask_iris`, `iris_brain`, `iris_memory`, `iris_activity`. |
| `src/lib/iris/` | IRIS persona, redaction, brain, memory scan, activity and ask (`*-core.ts` are pure and unit-tested in `test/iris.test.ts`). |
| `src/lib/agent-api/handler.ts` | Auth, manifest, routing, logging. |
| `src/app/api/agent-api/[[...path]]/route.ts` | The HTTP endpoint. |
| `src/app/settings/agent-api/` | Admin UI to generate/revoke keys and turn Full access on/off per key. |
| `db/schema.sql` | `AgentApiKey` + `AgentApiLog` tables. |

The two tables are **created automatically on first use** (`ensureTables()` in
`repo.ts`), so no manual migration step is required after deploy. `npm run
db:init` also creates them (idempotent) if you prefer to provision up front.
