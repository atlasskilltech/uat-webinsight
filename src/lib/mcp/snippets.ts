/**
 * Client snippets for Connect AI tools (plain module — built in the browser so
 * the freshly minted token never round-trips to the server again).
 */
export function mcpSnippets(mcpUrl: string, token: string) {
  return {
    claudeCode: `claude mcp add --transport http iris ${mcpUrl} --header "Authorization: Bearer ${token}"`,
    claudeDesktop: JSON.stringify({ mcpServers: { iris: { command: "npx", args: ["-y", "mcp-remote", mcpUrl, "--header", `Authorization: Bearer ${token}`] } } }, null, 2),
    json: JSON.stringify({ iris: { type: "http", url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } }, null, 2),
  };
}
