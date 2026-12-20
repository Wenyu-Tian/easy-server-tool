import * as React from "react";
import { cn } from "@/lib/utils";

const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(
  ({ className, ...props }, ref) => {
    return (
      <textarea
        ref={ref}
        className={cn(
          "flex min-h-[72px] w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 py-2 text-sm text-slate-100 shadow-sm transition-all duration-200 placeholder:text-slate-500 hover:border-[rgba(148,178,255,0.28)] focus-visible:border-cyan-400/65 focus-visible:bg-[rgba(7,12,26,0.92)] focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-cyan-400/15 disabled:cursor-not-allowed disabled:opacity-50",
          className,
        )}
        {...props}
      />
    );
  },
);
Textarea.displayName = "Textarea";

export { Textarea };
