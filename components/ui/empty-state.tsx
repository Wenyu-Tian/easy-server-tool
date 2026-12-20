import * as React from "react";
import { cn } from "@/lib/utils";

export interface EmptyStateProps {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
  compact?: boolean;
  children?: React.ReactNode;
}

export function EmptyState({ icon, title, description, action, className, compact, children }: EmptyStateProps) {
  return (
    <div
      className={cn(
        "relative flex flex-col items-center justify-center overflow-hidden rounded-xl text-center animate-fade-up",
        compact ? "px-4 py-8" : "px-6 py-14",
        className,
      )}
    >
      {!compact && (
        <>
          <div className="pointer-events-none absolute -top-24 left-1/2 h-64 w-[460px] -translate-x-1/2 rounded-full bg-cyan-500/10 blur-3xl" />
          <div className="pointer-events-none absolute -bottom-32 right-0 h-64 w-64 rounded-full bg-violet-500/10 blur-3xl" />
        </>
      )}
      {icon ? (
        <div className="relative mb-5">
          <div className="absolute inset-0 -z-10 scale-150 rounded-full bg-cyan-400/15 blur-2xl" />
          <div
            className={cn(
              "icon-tile relative text-cyan-300",
              compact ? "size-12 rounded-xl" : "size-16 rounded-2xl",
            )}
          >
            <span className={cn(compact ? "[&_svg]:size-6" : "[&_svg]:size-8")}>{icon}</span>
          </div>
        </div>
      ) : null}
      <h3 className={cn("relative font-semibold text-slate-100", compact ? "text-sm" : "text-lg tracking-tight")}>{title}</h3>
      {description ? (
        <p className={cn("relative mx-auto mt-2 max-w-md text-slate-400 leading-relaxed", compact ? "text-xs" : "text-sm")}>
          {description}
        </p>
      ) : null}
      {action ? <div className="relative mt-6 flex flex-wrap items-center justify-center gap-2">{action}</div> : null}
      {children}
    </div>
  );
}
