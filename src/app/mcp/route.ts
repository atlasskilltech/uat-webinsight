import { NextResponse } from "next/server";
import { bearerToken, userForToken, logMcpCall } from "@/lib/mcp/tokens";
import { handleMcp } from "@/lib/mcp/server";
import { refreshIrisSettings } from "@/lib/web-agent/settings-store";

/**
 * POST /mcp — IRIS's Model Context Protocol endpoint (streamable HTTP,
 * stateless JSON responses). Auth: `Authorization: Bearer irs_…`, a personal
 * access token minted on /connect-ai. Every call acts AS that user and is
 * logged (IrisMcpLog). GET (server-initiated SSE) is not offered.
 */
export const dynamic = "force-dynamic";

const RATE_WINDOW_MS = 60_000;
const RATE_MAX = Math.max(10, Number(process.env.IRIS_MCP_RATE_PER_MIN) || 120);
const hits = new Map<string, number[]>();
function limited(key: string): boolean {
  const now = Date.now();
  const arr = (hits.get(key) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  arr.push(now);
  hits.set(key, arr);
  return arr.length > RATE_MAX;
}

function rpcError(status: number, message: string, code = -32001) {
  return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code, message } }, { status, headers: status === 401 ? { "WWW-Authenticate": 'Bearer realm="iris-mcp"' } : undefined });
}

export async function POST(req: Request) {
  const token = bearerToken(req.headers.get("authorization"));
  if (!token) return rpcError(401, "Missing or invalid bearer token. Create one on Connect AI tools (/connect-ai).");
  let user;
  try {
    user = await userForToken(token);
  } catch {
    return rpcError(503, "The MCP token store is unavailable (an admin may need to run npm run db:init).", -32603);
  }
  if (!user) return rpcError(401, "This token is revoked, unknown, or its user is inactive.");
  if (limited(user.email.toLowerCase())) return rpcError(429, "Too many requests — slow down.", -32000);
  await refreshIrisSettings(); // the admin-saved access policy applies to MCP too (fail-open)

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
  }
  const res = await handleMcp(body, user, (l) => {
    void logMcpCall({ userEmail: user.email, ...l });
  });
  if (res === null) return new NextResponse(null, { status: 202 });
  return NextResponse.json(res, { headers: { "Cache-Control": "no-store" } });
}

export async function GET() {
  return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Use POST (stateless streamable HTTP)." } }, { status: 405, headers: { Allow: "POST" } });
}

export const DELETE = GET;
