import { json } from "@/lib/server/http.mjs";
import {
  INSTALLER_TOOLS,
  TOOL_CATEGORY_LABELS,
  TOOL_CATEGORY_ORDER,
  toPublicTool,
} from "@/lib/panels/installer-catalog";

export const dynamic = "force-dynamic";

export async function GET() {
  return json({
    tools: INSTALLER_TOOLS.map(toPublicTool),
    categories: TOOL_CATEGORY_ORDER.map((id) => ({ id, label: TOOL_CATEGORY_LABELS[id], count: INSTALLER_TOOLS.filter((t) => t.category === id).length })),
  });
}
