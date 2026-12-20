import type { NextRequest } from "next/server";
import { readJsonBody } from "@/lib/server/http.mjs";
import { audit, requireHost, toErrorResponse } from "@/lib/panels/http";
import { FilesApiError, describeSftpError } from "@/lib/panels/sftp";
import { connectSsh } from "@/lib/ssh";
import { getHostConnectionConfig } from "@/lib/ssh";
import {
  buildInstallPlan,
  buildVerifyCommand,
  checkTool,
  detectPlatform,
  execStreaming,
  verifySucceeded,
} from "@/lib/panels/installer";
import { getTool, type InstallStreamEvent } from "@/lib/panels/installer-catalog";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 3600;

export async function POST(request: NextRequest) {
  let hostId = "";
  let toolId = "";
  try {
    const body = await readJsonBody(request);
    if (!body.ok) throw new FilesApiError(body.error, 400);
    const host = requireHost(body.data.hostId);
    hostId = host.id;
    toolId = typeof body.data.toolId === "string" ? body.data.toolId.trim() : "";
    const tool = getTool(toolId);
    if (!tool) throw new FilesApiError("未知工具：不在允许安装的白名单中", 400);

    const hostName = host.name;
    const encoder = new TextEncoder();
    const abortController = new AbortController();
    const onRequestAbort = () => abortController.abort();
    if (request.signal.aborted) abortController.abort();
    else request.signal.addEventListener("abort", onRequestAbort, { once: true });

    let streamClosed = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: InstallStreamEvent) => {
          if (streamClosed) return;
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          } catch {
            streamClosed = true;
          }
        };
        const now = () => Date.now();
        const status = (phase: Extract<InstallStreamEvent, { type: "status" }>["phase"], message: string) =>
          send({ type: "status", phase, message, ts: now() });
        const log = (line: string, streamKind: "stdout" | "stderr" | "system" = "system") =>
          send({ type: "log", stream: streamKind, line, ts: now() });

        const run = async () => {
          const startedAt = Date.now();
          let client: Awaited<ReturnType<typeof connectSsh>> | null = null;
          const finish = (ok: boolean, extra: { installed?: boolean; version?: string; error?: string; cancelled?: boolean } = {}) => {
            const durationMs = Date.now() - startedAt;
            const finalEvent: InstallStreamEvent = {
              type: "done",
              ok,
              toolId,
              installed: Boolean(extra.installed ?? ok),
              version: extra.version,
              durationMs,
              error: extra.error,
              cancelled: extra.cancelled,
              ts: now(),
            };
            if (finalEvent.type === "done") {
              if (finalEvent.cancelled) status("cancel", "安装已取消");
              else if (ok) {
                status("done", `安装完成：${tool.name}${extra.version ? `（${extra.version}）` : ""}`);
                log(`✔ 安装成功：${tool.name}${extra.version ? ` 版本 ${extra.version}` : ""}`, "system");
              } else status("error", `安装失败：${extra.error || "未知错误"}`);
            }
            send(finalEvent);
            audit({
              type: "install",
              message: ok
                ? `安装 ${tool.name} 成功${extra.version ? `（版本 ${extra.version}）` : ""}`
                : extra.cancelled
                  ? `取消安装 ${tool.name}`
                  : `安装 ${tool.name} 失败：${extra.error || "未知错误"}`,
              hostId,
              hostName,
              meta: { toolId, ok, version: extra.version, durationMs, cancelled: Boolean(extra.cancelled) },
            });
          };

          try {
            send({ type: "meta", toolId, toolName: tool.name, target: `${host.username}@${host.host}:${host.port}`, ts: now() });
            status("connect", `正在连接 ${host.username}@${host.host}:${host.port} …`);
            log(`$ ssh ${host.username}@${host.host} -p ${host.port}`, "system");
            if (abortController.signal.aborted) {
              finish(false, { cancelled: true, error: "已取消" });
              return;
            }
            try {
              client = await connectSsh(getHostConnectionConfig(host.id), 15000);
            } catch (err) {
              const { message } = describeSftpError(err);
              finish(false, { error: `连接主机失败：${message}` });
              return;
            }
            log("✔ SSH 连接已建立", "system");

            status("check", "检测系统环境与当前安装状态…");
            let platform;
            try {
              platform = await detectPlatform(client);
            } catch (err) {
              finish(false, { error: `环境检测失败：${err instanceof Error ? err.message : String(err)}` });
              return;
            }
            log(`系统：${platform.os} / ${platform.distro} · 包管理器：${platform.pkgManager} · 用户：${platform.user}`, "system");
            log(
              `权限：${platform.sudo === "root" ? "root" : platform.sudo === "passwordless" ? "免密 sudo 可用" : "无免密 sudo（将安装到用户目录）"}${platform.node ? ` · Node ${platform.node}` : " · 未检测到 Node.js"}${platform.nvm ? " · 已安装 nvm" : ""}`,
              "system",
            );

            const before = await checkTool(client, toolId, 12000);
            if (before.installed) {
              log(`当前已安装：${tool.name} ${before.version || ""}${before.path ? `（${before.path}）` : ""}`, "system");
              // 已安装且版本可用：幂等跳过安装步骤，直接进入验证
              status("verify", `检测到 ${tool.name} 已安装，跳过安装并验证版本…`);
              const verifyExec0 = execStreaming(client, buildVerifyCommand(toolId), {
                timeoutMs: 15000,
                signal: abortController.signal,
                onEvent: (ev) => send({ type: "log", stream: ev.stream, line: ev.line, ts: now() }),
              });
              const verify0 = await verifyExec0.done;
              if (verify0.cancelled) {
                finish(false, { cancelled: true, error: "用户已取消安装" });
                return;
              }
              const ok0 = verify0.code === 0;
              log(`✔ ${tool.name} 已是最新可用状态（${before.version || "版本未知"}），无需重复安装`, "system");
              finish(ok0, ok0 ? { installed: true, version: before.version } : { installed: true, version: before.version, error: "版本验证命令未通过" });
              return;
            } else {
              log(`当前未安装：${tool.name}${before.detail ? `（${before.detail}）` : ""}`, "system");
            }

            let plan;
            try {
              plan = buildInstallPlan(toolId, platform);
            } catch (err) {
              finish(false, { installed: before.installed, version: before.version, error: err instanceof Error ? err.message : String(err) });
              return;
            }
            for (const warning of plan.warnings) log(`提示：${warning}`, "system");

            let failure: string | null = null;
            for (const step of plan.steps) {
              if (abortController.signal.aborted) {
                finish(false, { cancelled: true, error: "已取消" });
                return;
              }
              const phase = step.phase === "prep" ? "prep" : "install";
              status(phase, step.label);
              log(`▶ ${step.label}`, "system");
              log(`$ ${step.command.replace(/\s+/g, " ").slice(0, 600)}`, "system");
              const exec = execStreaming(client, step.command, {
                timeoutMs: step.timeoutMs,
                signal: abortController.signal,
                onEvent: (ev) => send({ type: "log", stream: ev.stream, line: ev.line, ts: now() }),
              });
              let result;
              try {
                result = await exec.done;
              } catch (err) {
                failure = `执行步骤「${step.label}」失败：${err instanceof Error ? err.message : String(err)}`;
                break;
              }
              if (result.cancelled) {
                finish(false, { cancelled: true, error: "用户已取消安装" });
                return;
              }
              if (result.timedOut) {
                failure = `步骤「${step.label}」执行超时（${Math.round(step.timeoutMs / 1000)} 秒），已终止远端进程。`;
                break;
              }
              if (result.code !== 0) {
                const tail = result.stderrTail.trim().split("\n").slice(-4).join("；");
                failure = `步骤「${step.label}」失败（退出码 ${result.code}）${tail ? `：${tail.slice(0, 400)}` : ""}`;
                break;
              }
              log(`✔ ${step.label} 完成`, "system");
            }

            if (failure) {
              finish(false, { installed: false, error: failure });
              return;
            }

            // 验证
            status("verify", `验证 ${tool.name} 是否可用…`);
            const verifyCmd = buildVerifyCommand(toolId);
            const verifyExec = execStreaming(client, verifyCmd, {
              timeoutMs: 20000,
              signal: abortController.signal,
              onEvent: (ev) => {
                if (ev.stream === "stdout") {
                  if (ev.line.startsWith("NEBULA_OK ")) {
                    const rest = ev.line.slice("NEBULA_OK ".length);
                    const [bin, p, ...ver] = rest.split("\t");
                    log(`  ${bin} → ${p}${ver.join("\t").trim() ? `（${ver.join("\t").trim()}）` : ""}`, "stdout");
                  } else if (ev.line.startsWith("NEBULA_MISS ")) {
                    log(`  ${ev.line.slice("NEBULA_MISS ".length)} 未找到`, "stderr");
                  } else {
                    log(ev.line, "stdout");
                  }
                } else {
                  send({ type: "log", stream: "stderr", line: ev.line, ts: now() });
                }
              },
            });
            let verifyResult;
            try {
              verifyResult = await verifyExec.done;
            } catch (err) {
              finish(false, { installed: false, error: `版本验证执行失败：${err instanceof Error ? err.message : String(err)}` });
              return;
            }
            if (verifyResult.cancelled) {
              finish(false, { cancelled: true, error: "用户已取消安装" });
              return;
            }
            // 用 checkTool 获取结构化版本（无副作用）
            const after = await checkTool(client, toolId, 12000);
            const ok = after.installed && verifyResult.code === 0;
            if (!ok) {
              const hint = after.detail || verifyResult.stderrTail.split("\n").slice(-2).join("；") || "安装后未能检测到可执行文件";
              finish(false, { installed: after.installed, version: after.version, error: `安装命令已执行，但版本验证未通过：${hint}` });
              return;
            }
            if (tool.method === "nvm" || tool.needsNode) {
              log("提示：通过 nvm 安装的 Node 在新交互式终端中会自动加载；如未生效请执行 `source ~/.nvm/nvm.sh`。", "system");
            }
            finish(true, { installed: true, version: after.version });
          } catch (err) {
            finish(false, { error: err instanceof Error ? err.message : "安装过程中发生未知错误" });
          } finally {
            if (client) {
              try {
                client.end();
              } catch {
                /* ignore */
              }
              const c = client as typeof client | null;
              setTimeout(() => {
                try {
                  c?.destroy();
                } catch {
                  /* ignore */
                }
              }, 600).unref?.();
            }
          }
        };

        run()
          .catch((err) => {
            const message = err instanceof Error ? err.message : "安装任务异常终止";
            send({ type: "done", ok: false, toolId, installed: false, durationMs: 0, error: message, ts: Date.now() });
          })
          .finally(() => {
            request.signal.removeEventListener("abort", onRequestAbort);
            if (!streamClosed) {
              streamClosed = true;
              try {
                controller.close();
              } catch {
                /* ignore */
              }
            }
          });
      },
      cancel() {
        streamClosed = true;
        abortController.abort();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive",
      },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

void verifySucceeded;
