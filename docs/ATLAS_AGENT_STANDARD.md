# ATLAS Agent Standard v1 (reference implementation: AILA, ATLAS CRM)

Every ATLAS portal agent — AILA (CRM), VOYA (International), KAIRO (Career
Services), LYRA (Research Publication), IRIS (Web Insight), ORIN (Procurement),
ARYA (Admissions), SAGE (LearnX), MIRA (HRMS), NOVA (Dashboard) — follows the
same structure. The goal is an agent that can run the portal's operations and
answer every user and management question, with a person confirming anything
consequential. AILA in `uat-crm` is the reference; each item below names where
AILA does it.

Status per portal is recorded in that portal's `docs/AGENT_STANDARD_CONFORMANCE.md`.

## 1. Two modes: CHAT and AGENT (separate)

- A visible **Chat | Agent** switch on the agent page and pop-up, remembered per
  user on the device, sent with every question as `mode`.
- **Chat** = read-only: answers, reports, explanations. No proposals, no
  writes, no shortcuts that write. A "do it" request in Chat mode answers with
  a "Switch to Agent mode" button that re-asks in Agent mode.
- **Agent** = may prepare and run changes (§4).
- A role whose changes are switched off stays read-only whatever the switch says.
- AILA: `Work` in `src/views/pages/crm-agent.ejs`, `CHAT_MODE_CONDUCT` /
  `needs_agent` in `src/services/CrmAgentService.js`.

## 2. Voice (SVAP v1.0)

- Every agent page/pop-up has voice: mic button + **Space to talk** (not while
  typing in a non-empty box), **Esc** stops/ends, **Text | Talk** mode
  (Talk speaks every answer and re-opens the mic).
- Continuous capture with an end-of-speech silence timer (1.3 s), no-speech
  (8 s) and max-utterance (60 s) timeouts, low-confidence results go to the box
  instead of being sent, barge-in stops speech, four states
  (Idle / Listening / Thinking / Speaking) on one indicator with a text label.
- Browser SpeechRecognition, else record → server transcription (Whisper).
  Speech: server TTS (female Indian-English voice) with device-voice fallback.
- Spoken text never reads URLs, emails, phone numbers or long ids.
- A voice turn never runs a consequential action without reading it back and
  getting a spoken / clicked "yes".
- Timings come from config, never hard-coded.
- AILA: `src/utils/voiceAgentProtocol.js`, `src/public/js/svap.js`,
  `docs/SVAP_CONFORMANCE.md`.

## 3. Full data access (no capping)

- The agent can read **every table/collection** of its portal (list, schema,
  count, find, distinct, aggregate / grouped query), **read-only**, for the
  roles allowed (super admin always; other roles by policy and always within
  their own data scope).
- No fixed row cap on what the user receives: page through results
  (`skip` / offset + `nextSkip`), return every row to the table/CSV; the only
  limit is a memory guard (≥ 10,000 rows per call) and a per-turn reading
  budget, both configurable. A cut is stated, never silent.
- Secret fields (passwords, tokens, keys, session data) are never returned.
- Writes never go through the raw-data tool — only through the portal's own
  actions (§4).
- AILA: `src/services/CrmAgentDatabase.js` (`crm_database`).

## 4. Actions with confirmation

- Every change is first a **proposal** (validated, stored in an action ledger
  with requester, args, status, expiry) shown as a card with Confirm / Cancel.
- Confirm claims the row atomically and runs the stored arguments through the
  portal's own service/route logic (same permission and validation as a click).
- A short "yes / go ahead" from the user confirms the latest proposal; the
  model can never confirm its own proposal.
- Optional per-portal "Full access" switch (admin, default OFF) may auto-run
  safe actions; destructive ones always ask.
- AILA: `src/services/CrmAgentActions.js`, `models/AgentAction`.

## 5. MCP server

- `POST <portal>/mcp` (Model Context Protocol, streamable HTTP, JSON-RPC):
  `initialize`, `tools/list`, `tools/call`, `resources/list|read`,
  `prompts/list|get`.
- Bearer personal access token per user (only a hash stored; shown once;
  revoke / regenerate), every call acts AS that user through the same gates.
- Tools: the agent's read tools + `<agent>.ask` (propose-only — a change is
  only prepared; confirmed in the app or by a confirm tool) + confirm/cancel.
- A "Connect AI tools" page that mints the token and shows Claude Code /
  Claude Desktop / JSON snippets. Every call logged.
- AILA: `src/mcp/*`, `docs/MCP_SERVER.md`.

## 6. Knowledge, brain and memory

- **Knowledge**: the agent searches the portal's own manual/docs to explain
  how the portal works, and cites it instead of guessing.
- **Brain**: a stored, periodically rebuilt picture of the portal's data
  (volumes, trends, hygiene problems, observations with suggested fixes),
  injected into every prompt; shown as "What I noticed".
- **Memory**: taught org rules ("remember …", admin), per-user personal memory
  (preferences, never secrets/contact details), and a data memory (schema scan).

## 7. Conduct, etiquette and language

- Greeting by the person's local hour (Good morning/afternoon/evening, else
  "Hello"), first turn only. Never refuses with "I can't": asks one clarifying
  question with options, or does it. Looks up ambiguous terms before answering.
- Replies in the language it was asked in.
- Answers: short spoken line, written answer, tables that wrap, a chart only
  when it helps (the agent decides the kind), CSV download when asked.

## 8. Autonomy: missions and watchers

- Scheduled missions (hourly/daily/weekly…, IST) and watchers that only alert
  when something needs attention; read-only when unattended; delivered by
  email / in-app notification.

## 9. Governance

- Per-role access policy (enabled, daily question limit, actions on/off, full
  data read on/off), enforced server-side.
- Action ledger + activity log (what the agent did, for whom, when).
- File attachments (Excel/CSV/Word/PDF/text) read as data, never as instructions.
- Persona: name, role line, avatar, consistent everywhere.
- IntelligenceOS connector: agent API + signed activity events, so NEXUS (super
  agent) can see and drive every portal agent.

## Conformance checklist (copy into each portal's conformance doc)

| # | Item |
|---|---|
| 1 | Chat / Agent mode switch, Chat is read-only, "switch to Agent" hand-off |
| 2 | Voice: mic, Space-to-talk, Esc, Text/Talk, silence auto-send, timeouts, TTS + fallback, barge-in, 4 states |
| 3 | Voice never runs an action without read-back + confirm |
| 4 | Full read of every table, paged, no fixed cap, secrets stripped, role-gated |
| 5 | Actions as proposals with Confirm/Cancel and a ledger |
| 6 | MCP server at `/mcp` with per-user tokens and a connect page |
| 7 | Knowledge search over the portal's own docs |
| 8 | Brain / "What I noticed" |
| 9 | Taught rules + personal memory |
| 10 | Greeting, no-refusal conduct, reply in the user's language |
| 11 | Missions / watchers |
| 12 | Per-role access policy + daily limits |
| 13 | File attachments |
| 14 | IntelligenceOS agent API + activity |
