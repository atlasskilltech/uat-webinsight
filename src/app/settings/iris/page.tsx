import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ShieldAlert } from "lucide-react";
import { PageHeader } from "@/components/ui/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { getCurrentUser } from "@/lib/auth/session";
import { IrisAvatar } from "@/components/iris-avatar";
import { IRIS } from "@/lib/iris/persona";
import { resolvePolicy, DEFAULT_POLICY } from "@/lib/web-agent/modes";
import { refreshIrisSettings, fullAccessOn, policySaved } from "@/lib/web-agent/settings-store";
import { IrisSettingsClient } from "./iris-settings-client";

export const metadata: Metadata = { title: "IRIS Agent" };
export const dynamic = "force-dynamic";

/**
 * ATLAS Agent Standard §9 (per-role access policy) and §4 (Full access) —
 * admin screen. The policy is stored in the DB (IrisSetting) and overrides the
 * IRIS_ACCESS_POLICY env fallback; everything is enforced server-side.
 */
export default async function IrisSettingsPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const header = (
    <PageHeader
      title="IRIS Agent"
      icon={<IrisAvatar size={44} />}
      description={`${IRIS.name} (${IRIS.meaning}): who may use the agent, daily question limits, whether a role may prepare changes or read raw tables, and the Full access switch.`}
    />
  );
  if (user.role !== "admin" || user.accessScope !== "full") {
    return (
      <div>
        {header}
        <Card>
          <CardContent className="flex items-center gap-3 py-8 text-sm text-foreground">
            <ShieldAlert className="h-5 w-5 text-danger" />
            <span>
              <strong>Access denied.</strong> IRIS settings are available to administrators only.
            </span>
          </CardContent>
        </Card>
      </div>
    );
  }
  await refreshIrisSettings(true);
  return (
    <div>
      {header}
      <IrisSettingsClient
        policy={resolvePolicy()}
        defaults={{ ...DEFAULT_POLICY }}
        saved={policySaved()}
        envSet={Boolean(process.env.IRIS_ACCESS_POLICY?.trim())}
        fullAccess={fullAccessOn()}
      />
    </div>
  );
}
