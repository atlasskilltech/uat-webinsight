"use client";

import { useState, useTransition } from "react";
import { Copy, KeyRound, Trash2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { mintMcpToken, revokeMcpToken } from "./actions";
import { mcpSnippets } from "@/lib/mcp/snippets";

interface Props {
  mcpUrl: string;
  token: { last4: string; createdAt: string; lastUsedAt: string | null } | null;
  calls: Array<{ at: string; method: string; tool: string | null; ok: boolean; ms: number | null }>;
  storeError: boolean;
}

function Block({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-3">
      <div className="mb-1 flex items-center justify-between text-xs font-medium text-muted">
        <span>{label}</span>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 hover:bg-surface-hover"
        >
          <Copy className="h-3 w-3" /> {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-border bg-surface-2 p-3 text-xs">{text}</pre>
    </div>
  );
}

export function ConnectAiClient({ mcpUrl, token, calls, storeError }: Props) {
  const [pending, start] = useTransition();
  const [fresh, setFresh] = useState<string | null>(null);
  const [current, setCurrent] = useState(token);
  const [msg, setMsg] = useState<string | null>(storeError ? "The token store is unavailable — an admin needs to run `npm run db:init`." : null);
  const shown = mcpSnippets(mcpUrl, fresh ?? "<YOUR_TOKEN>");

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="space-y-3 py-5 text-sm">
          <p>
            <strong>Server URL:</strong> <code className="rounded bg-surface-2 px-1.5 py-0.5">{mcpUrl}</code>
          </p>
          <p>
            <strong>Your token:</strong>{" "}
            {current ? <>active, ends in <code>…{current.last4}</code>{current.lastUsedAt ? `, last used ${new Date(current.lastUsedAt).toLocaleString()}` : ", not used yet"}</> : "none"}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={pending}
              onClick={() =>
                start(async () => {
                  const r = await mintMcpToken();
                  if (r.ok && r.token) {
                    setFresh(r.token);
                    setCurrent({ last4: r.last4 ?? "", createdAt: new Date().toISOString(), lastUsedAt: null });
                    setMsg("Copy your token now — it is shown only once. Any older token was revoked.");
                  } else setMsg(r.error ?? "Could not create a token.");
                })
              }
            >
              <KeyRound className="h-4 w-4" /> {current ? "Regenerate token" : "Create token"}
            </Button>
            {current && (
              <Button
                variant="danger"
                disabled={pending}
                onClick={() =>
                  start(async () => {
                    const r = await revokeMcpToken();
                    if (r.ok) {
                      setCurrent(null);
                      setFresh(null);
                      setMsg("Token revoked. Connected tools stop working immediately.");
                    } else setMsg(r.error ?? "Could not revoke.");
                  })
                }
              >
                <Trash2 className="h-4 w-4" /> Revoke
              </Button>
            )}
          </div>
          {msg && <p className="rounded-lg bg-surface-2 px-3 py-2 text-xs">{msg}</p>}
          {fresh && <Block label="Your token (shown once)" text={fresh} />}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="py-5 text-sm">
          <p className="font-medium">Connect a client</p>
          <Block label="Claude Code" text={shown.claudeCode} />
          <Block label="Claude Desktop (claude_desktop_config.json)" text={shown.claudeDesktop} />
          <Block label="Any MCP client (JSON)" text={shown.json} />
          <p className="mt-3 text-xs text-muted">
            Tools: <code>iris_ask</code> (answers; in agent mode prepares changes as proposals), <code>iris_pending</code>, <code>iris_confirm</code>, <code>iris_cancel</code>, <code>iris_brain</code>, <code>search_docs</code>, the <code>read_*</code> data tools and, when your role allows, <code>iris_database</code>. A prepared change runs only after you confirm it.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="py-5 text-sm">
          <p className="mb-2 font-medium">Recent calls</p>
          {calls.length === 0 ? (
            <p className="text-xs text-muted">No calls yet.</p>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-muted"><th className="py-1">When</th><th>Method</th><th>Tool</th><th>Result</th></tr>
              </thead>
              <tbody>
                {calls.map((c, i) => (
                  <tr key={i} className="border-t border-border">
                    <td className="py-1">{new Date(c.at).toLocaleString()}</td>
                    <td>{c.method}</td>
                    <td>{c.tool ?? "—"}</td>
                    <td>{c.ok ? "ok" : "error"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
