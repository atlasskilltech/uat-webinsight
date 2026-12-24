"use client";

import { useEffect, useRef } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import type { ClientActivityEvent } from "@/lib/activity/core";

/**
 * Records the signed-in user's activity for the admin "User Activity" page:
 *   - page_view: every page they open (including client-side navigations),
 *   - click:     buttons / tabs / menu items / external links they press,
 *   - change:    dropdowns, checkboxes and switches they change.
 *
 * One capture-phase listener covers the whole app, so new features are tracked
 * without extra code. Events are batched and sent to /api/activity; on tab
 * hide / close the queue goes out with sendBeacon. Everything is best effort
 * and wrapped so tracking can never break the page.
 *
 * Privacy: never reads typed text, field values or passwords. Only the visible
 * label of the control (or its aria-label) and the page path are recorded.
 * Mark any element (or a subtree) with data-activity-ignore to skip it, or
 * give a control data-activity-label="…" to name it explicitly.
 */

const ENDPOINT = "/api/activity";
const FLUSH_MS = 3000;
const FLUSH_AT = 20;

const CLICKABLE = 'button, a[href], [role="button"], [role="tab"], [role="menuitem"], [role="option"], [role="switch"], summary, input[type="submit"], input[type="button"], input[type="reset"]';

function text(el: Element | null | undefined): string {
  return ((el as HTMLElement | null)?.innerText ?? el?.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** The human name of a control: explicit label, aria-label, visible text, title. */
function labelOf(el: Element): string {
  const explicit = el.closest("[data-activity-label]")?.getAttribute("data-activity-label");
  if (explicit) return explicit;
  const aria = el.getAttribute("aria-label");
  if (aria) return aria;
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const t = labelledBy.split(/\s+/).map((id) => text(document.getElementById(id))).join(" ").trim();
    if (t) return t;
  }
  if (el instanceof HTMLInputElement) {
    if (el.type === "submit" || el.type === "button" || el.type === "reset") return el.value || el.type;
    const lab = el.labels?.[0];
    if (lab) return text(lab);
  }
  if (el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
    const lab = el.labels?.[0];
    if (lab) return text(lab);
  }
  const t = text(el);
  if (t) return t;
  return el.getAttribute("title") || el.getAttribute("name") || el.querySelector("svg title")?.textContent || "";
}

/** Where on the page it happened: the open dialog's title, or an explicit context. */
function contextOf(el: Element): string | undefined {
  const marked = el.closest("[data-activity-context]")?.getAttribute("data-activity-context");
  if (marked) return marked;
  const dialog = el.closest('[role="dialog"], [role="alertdialog"], dialog');
  if (dialog) {
    const aria = dialog.getAttribute("aria-label");
    if (aria) return aria;
    const by = dialog.getAttribute("aria-labelledby");
    const t = by ? text(document.getElementById(by)) : text(dialog.querySelector("h1, h2, h3"));
    if (t) return t;
  }
  return undefined;
}

function currentPath(): string {
  return window.location.pathname + window.location.search;
}

export function ActivityTracker() {
  const pathname = usePathname();
  const search = useSearchParams()?.toString() ?? "";
  const queue = useRef<ClientActivityEvent[]>([]);
  const timer = useRef<number | null>(null);
  const lastClick = useRef<{ key: string; at: number }>({ key: "", at: 0 });

  // Stable helpers kept on refs so the listeners are registered once.
  const flushRef = useRef<(beacon?: boolean) => void>(() => {});
  const pushRef = useRef<(e: ClientActivityEvent) => void>(() => {});

  flushRef.current = (beacon = false) => {
    if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }
    const events = queue.current.splice(0);
    if (!events.length) return;
    const body = JSON.stringify({ events });
    try {
      if (beacon && navigator.sendBeacon) {
        if (navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "text/plain" }))) return;
      }
      void fetch(ENDPOINT, { method: "POST", body, keepalive: true, credentials: "same-origin", headers: { "Content-Type": "text/plain" } }).catch(() => {});
    } catch {
      /* tracking must never break the page */
    }
  };
  pushRef.current = (e) => {
    queue.current.push({ ...e, at: Date.now() });
    if (queue.current.length >= FLUSH_AT) flushRef.current();
    else if (!timer.current) timer.current = window.setTimeout(() => flushRef.current(), FLUSH_MS);
  };

  // ── Page visits (first load + every client-side navigation) ──
  useEffect(() => {
    const path = currentPath();
    // Wait a moment so the new page's <title> is in place.
    const t = window.setTimeout(() => pushRef.current({ kind: "page_view", path, title: document.title }), 400);
    return () => window.clearTimeout(t);
  }, [pathname, search]);

  // ── Clicks + changes, and flushing when the tab is hidden / closed ──
  useEffect(() => {
    const onClick = (ev: MouseEvent) => {
      try {
        const target = ev.target as Element | null;
        const el = target?.closest?.(CLICKABLE);
        if (!el || el.closest("[data-activity-ignore]")) return;
        if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") return;
        if (el instanceof HTMLAnchorElement) {
          // Internal navigation is already recorded as the next page visit.
          const external = el.origin !== window.location.origin;
          if (!external && !el.hasAttribute("download") && el.target !== "_blank") return;
        }
        const label = labelOf(el);
        if (!label) return;
        const key = `${label}|${currentPath()}`;
        const now = Date.now();
        if (lastClick.current.key === key && now - lastClick.current.at < 500) return; // double fire
        lastClick.current = { key, at: now };
        const finalLabel = el instanceof HTMLAnchorElement && el.hasAttribute("download") ? `Download: ${label}` : el instanceof HTMLAnchorElement ? `Opened link: ${label}` : label;
        pushRef.current({ kind: "click", path: currentPath(), title: document.title, label: finalLabel, context: contextOf(el) });
      } catch {
        /* ignore */
      }
    };

    const onChange = (ev: Event) => {
      try {
        const el = ev.target as Element | null;
        if (!el || el.closest("[data-activity-ignore]")) return;
        let label = "";
        if (el instanceof HTMLSelectElement) {
          const chosen = el.multiple ? `${el.selectedOptions.length} selected` : text(el.selectedOptions[0]) || "(none)";
          label = `${labelOf(el) || "Dropdown"} → ${chosen}`;
        } else if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
          if (el.type === "radio" && !el.checked) return;
          label = el.type === "radio" ? `${labelOf(el) || el.name || "Option"} selected` : `${labelOf(el) || el.name || "Checkbox"} → ${el.checked ? "on" : "off"}`;
        } else if (el instanceof HTMLInputElement && el.type === "file") {
          const n = el.files?.length ?? 0;
          if (!n) return;
          label = `Attached ${n} file${n === 1 ? "" : "s"}`; // never the file names
        } else {
          return; // text, numbers, dates, passwords...: values are never recorded
        }
        pushRef.current({ kind: "change", path: currentPath(), title: document.title, label, context: contextOf(el) });
      } catch {
        /* ignore */
      }
    };

    const onHide = () => { if (document.visibilityState === "hidden") flushRef.current(true); };
    const onPageHide = () => flushRef.current(true);

    document.addEventListener("click", onClick, true);
    document.addEventListener("change", onChange, true);
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("change", onChange, true);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
      flushRef.current(true);
    };
  }, []);

  return null;
}
