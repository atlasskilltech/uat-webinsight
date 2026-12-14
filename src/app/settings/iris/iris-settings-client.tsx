"use client";

import { useState, useTransition } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/components/ui/toast";
import type { PolicyRole, RoleRule } from "@/lib/web-agent/modes";
import { saveIrisPolicy, resetIrisPolicy, setIrisFullAccess } from "./actions";

const ROLES: Array<{ key: PolicyRole; label: string; note: string }> = [
  { key: "admin", label: "Admins", note: "Always enabled (they administer this policy)." },
  { key: "user", label: "Full-access staff", note: "Raw table read only covers non-admin tables in their areas." },
  { key: "invoice_only", label: "Invoice-only users", note: "Never actions or raw table read (org-scoped reads only)." },
];

export function IrisSettingsClient(props: {
  policy: Record<PolicyRole, RoleRule>;
  defaults: Record<PolicyRole, RoleRule>;
  saved: boolean;
  envSet: boolean;
  fullAccess: boolean;
}) {
  const toast = useToast();
  const [policy, setPolicy] = useState(props.policy);
  const [saved, setSaved] = useState(props.saved);
  const [full, setFull] = useState(props.fullAccess);
  const [pending, start] = useTransition();

  const set = (role: PolicyRole, patch: Partial<RoleRule>) => setPolicy((p) => ({ ...p, [role]: { ...p[role], ...patch } }));
  const locked = (role: PolicyRole, k: keyof RoleRule) => (role === "admin" && k === "enabled") || (role === "invoice_only" && (k === "actions" || k === "databaseRead"));

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Access policy per role</CardTitle>
          <CardDescription>
            Enforced on the server for the in-app agent and MCP.{" "}
            {saved ? <Badge>Saved in the database</Badge> : props.envSet ? <Badge>Using IRIS_ACCESS_POLICY (env)</Badge> : <Badge>Using built-in defaults</Badge>}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted">
                  <th className="py-2 pr-3">Role</th>
                  <th className="py-2 pr-3">Enabled</th>
                  <th className="py-2 pr-3">Questions / day (0 = no limit)</th>
                  <th className="py-2 pr-3">Actions (Agent mode)</th>
                  <th className="py-2 pr-3">Full data read</th>
                </tr>
              </thead>
              <tbody>
                {ROLES.map((r) => (
                  <tr key={r.key} className="border-t border-border align-top">
                    <td className="py-2 pr-3">
                      <span className="font-medium text-foreground">{r.label}</span>
                      <span className="block text-[11px] text-muted">{r.note}</span>
                    </td>
                    {(["enabled"] as const).map((k) => (
                      <td key={k} className="py-2 pr-3">
                        <input type="checkbox" aria-label={`${r.label}: ${k}`} checked={policy[r.key][k]} disabled={locked(r.key, k)} onChange={(e) => set(r.key, { [k]: e.target.checked })} />
                      </td>
                    ))}
                    <td className="py-2 pr-3">
                      <input
                        type="number"
                        min={0}
                        aria-label={`${r.label}: questions per day`}
                        value={policy[r.key].dailyQuestions}
                        onChange={(e) => set(r.key, { dailyQuestions: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
                        className="h-8 w-28 rounded-md border border-border bg-surface-2 px-2"
                      />
                    </td>
                    {(["actions", "databaseRead"] as const).map((k) => (
                      <td key={k} className="py-2 pr-3">
                        <input type="checkbox" aria-label={`${r.label}: ${k}`} checked={policy[r.key][k]} disabled={locked(r.key, k)} onChange={(e) => set(r.key, { [k]: e.target.checked })} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button
              disabled={pending}
              onClick={() =>
                start(async () => {
                  const r = await saveIrisPolicy(policy);
                  toast(r.message, r.ok ? "success" : "error");
                  if (r.ok && r.policy) {
                    setPolicy(r.policy);
                    setSaved(true);
                  }
                })
              }
            >
              Save policy
            </Button>
            <Button
              variant="secondary"
              disabled={pending || !saved}
              onClick={() =>
                start(async () => {
                  const r = await resetIrisPolicy();
                  toast(r.message, r.ok ? "success" : "error");
                  if (r.ok) {
                    setSaved(false);
                    setPolicy(props.defaults);
                  }
                })
              }
            >
              Reset to env / defaults
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Full access</CardTitle>
          <CardDescription>
            Default OFF. When ON, a SAFE change typed in the app (create or update tasks, issues, work logs, competitor research, servers, ops log entries and reports, run audits…) runs at once instead of waiting for Confirm. Voice turns, MCP clients, unattended missions and destructive actions ALWAYS ask.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex items-center gap-3">
          <Badge>{full ? "ON" : "OFF"}</Badge>
          <Button
            variant={full ? "secondary" : "danger"}
            disabled={pending}
            onClick={() =>
              start(async () => {
                const r = await setIrisFullAccess(!full);
                toast(r.message, r.ok ? "success" : "error");
                if (r.ok) setFull(!full);
              })
            }
          >
            {full ? "Turn Full access off" : "Turn Full access on"}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
