# IRIS MCP server (Atlas Web Insight)

`POST <app>/mcp` — Model Context Protocol over streamable HTTP, stateless JSON
responses (no server-sent events). Implementation: `src/app/mcp/route.ts`,
`src/lib/mcp/server.ts`, tokens in `src/lib/mcp/tokens.ts`.

## Connect

1. Open **Connect AI tools** (`/connect-ai`) and press **Create token**. Copy it — it is shown once (only its SHA-256 hash is stored). Regenerate revokes the old one; Revoke stops it at once.
2. Claude Code: `claude mcp add --transport http iris <app>/mcp --header "Authorization: Bearer irs_…"`
3. Claude Desktop (`claude_desktop_config.json`): `{"mcpServers":{"iris":{"command":"npx","args":["-y","mcp-remote","<app>/mcp","--header","Authorization: Bearer irs_…"]}}}`

## What a call can do

Every call runs **as the token's user** (re-read from `User`, active only) through the same guards as the app (`runAsUser` → `getCurrentUser`). Calls are logged in `IrisMcpLog` and shown on the Connect page.

| Tool | |
|---|---|
| `iris_ask` | Ask in plain language. `mode=chat` (default) is read-only; `mode=agent` may **prepare** a change, returned as `proposal {id, summary}` — never run. |
| `iris_pending` / `iris_confirm` / `iris_cancel` | List, run (only after the person agrees) or cancel proposals. |
| `iris_brain`, `what_i_noticed` | The brain: volumes and observations with fixes. |
| `search_docs` | Search the portal's docs. |
| `read_*` | The Agent API read catalogue, within the user's access. |
| `iris_database` | Read-only table access when the role allows it (see the conformance doc). |

Resources: `webinsight://docs/<file>` (docs the user may read), `webinsight://iris/brain`.
Prompts: `daily_briefing`, `explain_page`, `ask_iris`.
