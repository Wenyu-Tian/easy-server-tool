import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

export function Spinner({ className, label }: { className?: string; label?: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-sm text-slate-400" role="status" aria-live="polite">
      <Loader2 className={cn("size-4 animate-spin text-cyan-300", className)} />
      {label ? <span>{label}</span> : <span className="sr-only">加载中</span>}
    </span>
  );
}
