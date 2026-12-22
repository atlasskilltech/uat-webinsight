import Image from "next/image";
import { cn } from "@/lib/utils";
import { IRIS } from "@/lib/iris/persona";

/**
 * IRIS's persona avatar — the approved art (public/agents/iris.svg, copied
 * byte-for-byte from IntelligenceOS; never redrawn). Used wherever Web
 * Insight's agent presents itself to a person. Alt text is always "IRIS".
 */
export function IrisAvatar({ size = 32, className }: { size?: number; className?: string }) {
  return (
    <Image
      src={IRIS.avatar}
      alt={IRIS.name}
      width={size}
      height={size}
      unoptimized
      draggable={false}
      className={cn("shrink-0 rounded-full", className)}
      style={{ width: size, height: size }}
    />
  );
}
