"use client";

import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg text-sm font-medium transition-all duration-200 outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 focus-visible:ring-offset-1 focus-visible:ring-offset-[#05070f] disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 active:scale-[0.98] select-none",
  {
    variants: {
      variant: {
        default:
          "bg-gradient-to-r from-cyan-400 to-sky-500 text-[#03131a] font-semibold shadow-[0_0_24px_-8px_rgba(34,211,238,0.75),inset_0_1px_0_rgba(255,255,255,0.35)] hover:from-cyan-300 hover:to-sky-400 hover:shadow-[0_0_30px_-6px_rgba(34,211,238,0.9)]",
        violet:
          "bg-gradient-to-r from-violet-500 to-fuchsia-500 text-white font-semibold shadow-[0_0_24px_-8px_rgba(167,139,250,0.8),inset_0_1px_0_rgba(255,255,255,0.25)] hover:from-violet-400 hover:to-fuchsia-400",
        secondary:
          "bg-[rgba(148,178,255,0.08)] text-slate-100 border border-[rgba(148,178,255,0.14)] hover:bg-[rgba(148,178,255,0.14)] hover:border-[rgba(148,178,255,0.24)]",
        outline:
          "border border-[rgba(148,178,255,0.18)] bg-transparent text-slate-200 hover:bg-[rgba(148,178,255,0.08)] hover:border-cyan-400/40 hover:text-cyan-100",
        ghost: "text-slate-300 hover:bg-[rgba(148,178,255,0.09)] hover:text-white",
        destructive:
          "bg-gradient-to-r from-rose-500 to-red-500 text-white font-semibold shadow-[0_0_24px_-8px_rgba(244,63,94,0.75),inset_0_1px_0_rgba(255,255,255,0.25)] hover:from-rose-400 hover:to-red-400",
        success:
          "bg-gradient-to-r from-emerald-400 to-teal-500 text-[#022c22] font-semibold shadow-[0_0_24px_-8px_rgba(52,211,153,0.75),inset_0_1px_0_rgba(255,255,255,0.3)] hover:from-emerald-300 hover:to-teal-400",
        link: "text-cyan-300 underline-offset-4 hover:underline",
      },
      size: {
        default: "h-9 px-4 py-2",
        sm: "h-8 rounded-md px-3 text-xs",
        lg: "h-10 rounded-lg px-6 text-sm",
        icon: "size-9",
        "icon-sm": "size-8 rounded-md",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return <Comp className={cn(buttonVariants({ variant, size, className }))} ref={ref} {...props} />;
  },
);
Button.displayName = "Button";

export { Button, buttonVariants };
