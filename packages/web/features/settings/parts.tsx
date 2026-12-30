import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

import { SECTIONS, type SettingsSection } from "./sections.ts";

/** The title and description of a section, with what acts on all of it. */
export function SectionHeader({
  section,
  action,
}: {
  section: SettingsSection;
  action?: ReactNode;
}) {
  const { label, description } = SECTIONS[section];
  return (
    <header className="flex items-start gap-4">
      <div className="grid min-w-0 flex-1 gap-1">
        <h2 className="text-xl font-semibold tracking-tight">{label}</h2>
        <p className="text-muted-foreground text-[13px]">{description}</p>
      </div>
      {action}
    </header>
  );
}

/** A titled block of a Settings section: a small heading, an optional line under it, then its cards or rows. */
export function Group({
  title,
  description,
  children,
  className,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("grid grid-cols-1 gap-2", className)}>
      <div>
        <h3 className="text-sm font-medium">{title}</h3>
        {description && <p className="text-muted-foreground text-xs">{description}</p>}
      </div>
      {children}
    </section>
  );
}

/** A label with its value on one line of a card; the value is mono when it is a path or an id. */
export function Row({
  label,
  mono,
  children,
}: {
  label: string;
  mono?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex items-baseline gap-4 py-2.5 first:pt-0 last:pb-0">
      <dt className="text-muted-foreground w-28 shrink-0 text-sm">{label}</dt>
      <dd className={cn("min-w-0 flex-1 text-sm break-words", mono && "font-mono text-xs")}>
        {children}
      </dd>
    </div>
  );
}
