import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ShieldAlert } from "lucide-react";
import { PageHeader } from "@/components/ui/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { query } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/session";
import { parseActivityParams, rangeStart } from "@/lib/activity/filters";
import { listActivity, activityTotals, activityByUser, topPages, type ActivityFilters } from "@/lib/activity/store";
import { ActivityClient } from "./activity-client";

export const metadata: Metadata = { title: "User Activity" };
export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

export default async function UserActivityPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Authoritative server-side gate (the nav item is only cosmetic).
  const current = await getCurrentUser();
  if (!current) redirect("/login");
  if (current.role !== "admin" || current.accessScope !== "full") {
    return (
      <div>
        <PageHeader title="User Activity" description="Pages visited and actions taken by each user." />
        <Card>
          <CardContent className="flex items-center gap-3 py-8 text-sm text-foreground">
            <ShieldAlert className="h-5 w-5 text-danger" />
            <span>
              <strong>Access denied.</strong> You need an administrator account to view user activity.
            </span>
          </CardContent>
        </Card>
      </div>
    );
  }

  const params = parseActivityParams(await searchParams);
  const filters: ActivityFilters = {
    userId: params.user || undefined,
    kind: params.kind,
    q: params.q || undefined,
    from: rangeStart(params.range),
  };

  let loadError: string | null = null;
  let data: {
    rows: Awaited<ReturnType<typeof listActivity>>;
    totals: Awaited<ReturnType<typeof activityTotals>>;
    byUser: Awaited<ReturnType<typeof activityByUser>>;
    pages: Awaited<ReturnType<typeof topPages>>;
  } = { rows: [], totals: { events: 0, pageViews: 0, actions: 0, users: 0 }, byUser: [], pages: [] };
  try {
    const [rows, totals, byUser, pages] = await Promise.all([
      listActivity(filters, PAGE_SIZE, (params.page - 1) * PAGE_SIZE),
      activityTotals(filters),
      activityByUser(filters),
      topPages(filters),
    ]);
    data = { rows, totals, byUser, pages };
  } catch (e) {
    console.error("[activity] load failed:", e instanceof Error ? e.message : e);
    loadError = "User activity could not be loaded. Check the database connection and try again.";
  }

  // Every account, for the user filter (explicit columns: never the password hash).
  const users = await query<{ id: string; name: string; email: string }>(
    "SELECT `id`, `name`, `email` FROM `User` ORDER BY `name` ASC",
  ).catch(() => []);

  return (
    <div>
      <PageHeader
        title="User Activity"
        description="Which pages each user visited and what they did there. Sign-ins, sign-outs and account changes stay under User Management › Recent account activity."
      />
      <ActivityClient
        params={params}
        rows={data.rows}
        totals={data.totals}
        byUser={data.byUser}
        pages={data.pages}
        users={users}
        pageSize={PAGE_SIZE}
        loadError={loadError}
      />
    </div>
  );
}
