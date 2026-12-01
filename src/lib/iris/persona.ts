/**
 * IRIS — Web Insight's named portal agent ("Insight, Reporting & Intelligence
 * Scout"), one of the ATLAS portal agents that the IntelligenceOS super agent
 * (NEXUS) reads and asks. See docs/AGENT-API.md → "IRIS".
 *
 * Plain data with no `server-only` import, so client components (the agent
 * widget, the Settings → Agent API header) use the same persona as the API.
 * The avatar is the approved art copied byte-for-byte from IntelligenceOS
 * (public/agents/iris.svg) — never redraw it.
 */
export const IRIS = Object.freeze({
  name: "IRIS",
  meaning: "Insight, Reporting & Intelligence Scout",
  role: "Web Analyst · Web Insight",
  color: "#0891b2",
  avatar: "/agents/iris.svg",
  portal: "Atlas Web Insight",
});

/** The four branded Agent API actions (spec: ask_<agent>, <agent>_brain, _memory, _activity). */
export const IRIS_ACTION_IDS = Object.freeze({
  ask: "ask_iris",
  brain: "iris_brain",
  memory: "iris_memory",
  activity: "iris_activity",
});

export const IRIS_ACTION_ID_SET: ReadonlySet<string> = new Set(Object.values(IRIS_ACTION_IDS));
