import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ShieldAlert } from "lucide-react";
import { PageHeader } from "@/components/ui/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { getCurrentUser } from "@/lib/auth/session";
import { baseUrl } from "@/lib/base-url";
import { listKeys, listLog } from "@/lib/agent-api/repo";
import { SCOPES } from "@/lib/agent-api/scopes";
import { AgentApiClient } from "./agent-api-client";
import { IrisAvatar } from "@/components/iris-avatar";
import { IRIS } from "@/lib/iris/persona";

/** IRIS, the agent IntelligenceOS talks to through this API. */
function IrisLine() {
  return (
    <span className="mt-1 flex flex-wrap items-center gap-x-2 text-xs">
      <span className="font-semibold" style={{ color: IRIS.color }}>{IRIS.name}</span>
      <span className="text-muted">{IRIS.meaning}</span>
      <span className="text-muted-2">· {IRIS.role}</span>
    </span>
  );
}

export const metadata: Metadata = { title: "Agent API (IntelligenceOS)" };
export const dynamic = "force-dynamic";

export default async function AgentApiPage() {
  const current = await getCurrentUser();
  if (!current) redirect("/login");
  if (current.role !== "admin") {
    return (
      <div>
        <PageHeader
          title="Agent API (IntelligenceOS)"
          icon={<IrisAvatar size={44} />}
          description={<>Connect this workspace to the ATLAS IntelligenceOS super agent. <IrisLine /></>}
        />
        <Card>
          <CardContent className="flex items-center gap-3 py-8 text-sm text-foreground">
            <ShieldAlert className="h-5 w-5 text-danger" />
            <span>
              <strong>Access denied.</strong> The Agent API is available to administrators only.
            </span>
          </CardContent>
        </Card>
      </div>
    );
  }

  // The base URL an admin pastes into IntelligenceOS → Connect project.
  const h = await headers();
  const req = new Request("http://internal", {
    headers: {
      "x-forwarded-host": h.get("x-forwarded-host") ?? "",
      "x-forwarded-proto": h.get("x-forwarded-proto") ?? "",
    },
  });
  const agentApiUrl = `${baseUrl(req)}/api/agent-api`;

  // Never let a transient DB problem blank the whole page — show what we can,
  // with a banner, so the URL and the generate form stay usable.
  let keys: Awaited<ReturnType<typeof listKeys>> = [];
  let log: Awaited<ReturnType<typeof listLog>> = [];
  let loadError: string | null = null;
  try {
    [keys, log] = await Promise.all([listKeys(), listLog({ limit: 25 })]);
  } catch {
    loadError =
      "Could not load existing keys right now (the key store may be unreachable). You can still copy the URL below; try generating a key, and refresh.";
  }

  return (
    <div>
      <PageHeader
        title="Agent API (IntelligenceOS)"
        icon={<IrisAvatar size={44} />}
        description={
          <>
            Generate a key so the ATLAS IntelligenceOS super agent (and its voice assistant) can securely read this
            workspace&apos;s data through {IRIS.name}, Web Insight&apos;s own agent (ask_iris, iris_brain, iris_memory,
            iris_activity — granted by &ldquo;Executive overview&rdquo;).
            <IrisLine />
          </>
        }
      />
      <AgentApiClient
        agentApiUrl={agentApiUrl}
        scopes={SCOPES}
        loadError={loadError}
        keys={keys.map((k) => ({
          ...k,
          expiresAt: k.expiresAt ? k.expiresAt.toISOString() : null,
          revokedAt: k.revokedAt ? k.revokedAt.toISOString() : null,
          lastUsedAt: k.lastUsedAt ? k.lastUsedAt.toISOString() : null,
          createdAt: k.createdAt.toISOString(),
          updatedAt: k.updatedAt.toISOString(),
        }))}
        log={log.map((l) => ({
          id: l.id,
          at: l.at.toISOString(),
          keyName: l.keyName,
          userEmail: l.userEmail,
          action: l.action,
          status: l.status,
          agent: l.agent,
        }))}
      />
    </div>
  );
}
