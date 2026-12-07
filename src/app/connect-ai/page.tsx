import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { PageHeader } from "@/components/ui/page-header";
import { getCurrentUser } from "@/lib/auth/session";
import { baseUrl } from "@/lib/base-url";
import { activeToken, recentMcpCalls, type TokenInfo } from "@/lib/mcp/tokens";
import { IrisAvatar } from "@/components/iris-avatar";
import { IRIS } from "@/lib/iris/persona";
import { ConnectAiClient } from "./connect-ai-client";

export const metadata: Metadata = { title: "Connect AI tools" };
export const dynamic = "force-dynamic";

/**
 * ATLAS Agent Standard §5 — "Connect AI tools": every signed-in user mints
 * their OWN MCP token here (shown once) and copies a ready snippet for Claude
 * Code, Claude Desktop or any MCP client. Calls act as that user.
 */
export default async function ConnectAiPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const h = await headers();
  const req = new Request("http://internal", {
    headers: {
      "x-forwarded-host": h.get("x-forwarded-host") ?? h.get("host") ?? "",
      "x-forwarded-proto": h.get("x-forwarded-proto") ?? (process.env.NODE_ENV === "production" ? "https" : "http"),
    },
  });
  const mcpUrl = `${baseUrl(req)}/mcp`;
  let token: TokenInfo | null = null;
  let calls: Awaited<ReturnType<typeof recentMcpCalls>> = [];
  let storeError = false;
  try {
    token = await activeToken(user.email);
    calls = await recentMcpCalls(user.email, 15);
  } catch {
    storeError = true;
  }
  return (
    <div>
      <PageHeader
        title="Connect AI tools"
        icon={<IrisAvatar size={44} />}
        description={`Use ${IRIS.name} (${IRIS.meaning}) from Claude Code, Claude Desktop or any MCP client. Every call acts as you, within your access; changes are only prepared and wait for your confirmation.`}
      />
      <ConnectAiClient
        mcpUrl={mcpUrl}
        token={token ? { last4: token.last4, createdAt: token.createdAt, lastUsedAt: token.lastUsedAt } : null}
        calls={calls}
        storeError={storeError}
      />
    </div>
  );
}
