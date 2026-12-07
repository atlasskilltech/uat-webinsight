"use server";

// A "use server" file may export ONLY async functions.
import { requireUser, isAuthError } from "@/lib/auth/guard";
import { mintToken, revokeTokens } from "@/lib/mcp/tokens";
import { record } from "@/lib/iris/activity";

/**
 * Connect AI tools: a user mints / revokes THEIR OWN MCP token. The token is
 * returned once and never stored in plain text.
 */
export async function mintMcpToken(): Promise<{ ok: boolean; token?: string; last4?: string; error?: string }> {
  try {
    const u = await requireUser();
    const { token, info } = await mintToken(u.email);
    record({ kind: "intos", state: "done", title: "A person connected an AI tool to IRIS (new MCP token)", actorEmail: u.email });
    return { ok: true, token, last4: info.last4 };
  } catch (e) {
    return { ok: false, error: isAuthError(e) ? e.message : "Could not create a token (an admin may need to run npm run db:init)." };
  }
}

export async function revokeMcpToken(): Promise<{ ok: boolean; revoked?: number; error?: string }> {
  try {
    const u = await requireUser();
    const revoked = await revokeTokens(u.email);
    record({ kind: "intos", state: "done", title: "A person revoked their IRIS MCP token", actorEmail: u.email });
    return { ok: true, revoked };
  } catch (e) {
    return { ok: false, error: isAuthError(e) ? e.message : "Could not revoke." };
  }
}
