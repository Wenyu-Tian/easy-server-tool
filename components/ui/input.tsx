import * as React from "react";
import { cn } from "@/lib/utils";

const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, type, ...props }, ref) => {
    return (
      <input
        type={type}
        ref={ref}
        className={cn(
          "flex h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 py-1.5 text-sm text-slate-100 shadow-sm transition-all duration-200 placeholder:text-slate-500 hover:border-[rgba(148,178,255,0.28)] focus-visible:border-cyan-400/65 focus-visible:bg-[rgba(7,12,26,0.92)] focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-cyan-400/15 disabled:cursor-not-allowed disabled:opacity-50 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-cyan-300",
          className,
        )}
        {...props}
      />
    );
  },
);
Input.displayName = "Input";

export { Input };
