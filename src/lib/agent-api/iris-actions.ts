import "server-only";
import type { Action } from "./actions";
import { IRIS, IRIS_ACTION_IDS } from "@/lib/iris/persona";
import { getBrain } from "@/lib/iris/brain";
import { getMemory } from "@/lib/iris/memory";
import { getActivity } from "@/lib/iris/activity";
import { askIris } from "@/lib/iris/ask";

/**
 * The four branded actions of Web Insight's portal agent IRIS
 * (IntelligenceOS ATLAS_PORTAL_AGENTS.md): ask_iris, iris_brain, iris_memory,
 * iris_activity. All GET + risk "read", behind `overview.read` (the
 * workspace-wide read). Each answer is further narrowed to the areas the key's
 * other scopes and the acting user allow, so `overview.read` alone never
 * reveals an area's data.
 */

const SCOPE = "overview.read";

export const IRIS_ACTIONS: Action[] = [
  {
    id: IRIS_ACTION_IDS.ask,
    name: `Ask ${IRIS.name}`,
    description:
      `Ask ${IRIS.name} (${IRIS.meaning}), Web Insight's own agent, a question in plain language about the website's SEO and analytics, page audits, technical issues, servers and SSL, team tasks, reports or invoices. ` +
      "IRIS reads live data (read-only, as the acting user) and answers in text; it never changes anything. Use for detail after reading iris_brain.",
    method: "GET",
    path: "/iris/ask",
    risk: "read",
    scope: SCOPE,
    params: [
      { name: "question", in: "query", type: "string", required: true, description: "The question, in plain language." },
      { name: "tz", in: "query", type: "string", description: "The person's IANA time zone (default Asia/Kolkata)." },
    ],
    run: ({ query, user, scopes, origin, timeZone }) =>
      askIris({ query, scopes: scopes ?? [], user, origin: origin ?? null, timeZone: timeZone ?? null }),
  },
  {
    id: IRIS_ACTION_IDS.brain,
    name: `${IRIS.name} brain`,
    description:
      `${IRIS.name}'s snapshot of what needs attention across the workspace: overdue and blocked tasks, open technical issues by severity, sites down, SSL certificates expiring, SEO / GA4 drops vs the previous period, reports due and overdue invoices — each observation with the question to ask and the fix. ` +
      "Carries builtAt, stale and gaps. Read this first for 'what needs attention'.",
    method: "GET",
    path: "/iris/brain",
    risk: "read",
    scope: SCOPE,
    params: [],
    run: ({ user, scopes, origin }) => getBrain({ scopes: scopes ?? [], user, origin: origin ?? null }),
  },
  {
    id: IRIS_ACTION_IDS.memory,
    name: `${IRIS.name} memory`,
    description:
      `${IRIS.name}'s data memory: every Web Insight table the key may read with row estimates, purpose, columns (type, fill rate), status / type vocabularies and relationships, from a read-only scan with no personal values. ` +
      "Add refresh=1 to rebuild it in the background.",
    method: "GET",
    path: "/iris/memory",
    risk: "read",
    scope: SCOPE,
    params: [{ name: "refresh", in: "query", type: "string", enum: ["1"], description: "1 = rebuild the memory now (in the background)." }],
    run: ({ query, user, scopes }) => getMemory({ query, scopes: scopes ?? [], user }),
  },
  {
    id: IRIS_ACTION_IDS.activity,
    name: `${IRIS.name} activity`,
    description:
      `What ${IRIS.name} and Web Insight's agents are doing: status (working / waiting / idle), waiting confirmations, today's counts (IST) and recent activity, newest first. No personal values.`,
    method: "GET",
    path: "/iris/activity",
    risk: "read",
    scope: SCOPE,
    params: [
      { name: "since", in: "query", type: "string", description: "Only activity at or after this ISO time." },
      { name: "limit", in: "query", type: "integer", description: "Max recent rows (default 30, max 100)." },
    ],
    run: async ({ query, user, scopes, origin }) => {
      const [{ ACTIONS }, { WRITE_ACTIONS }] = await Promise.all([import("./actions"), import("./write-actions")]);
      const actionNames = Object.fromEntries([...ACTIONS, ...WRITE_ACTIONS].map((a) => [a.id, a.name]));
      return getActivity({ query, user, scopes: scopes ?? [], origin: origin ?? null, actionNames });
    },
  },
];
