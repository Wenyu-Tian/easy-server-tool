/** Node 流 ↔ Web 流辅助（Worker B） */
import { Readable } from "node:stream";
import type { SFTPWrapper } from "ssh2";

/** 把 Node Readable 转为 Web ReadableStream，支持取消回调与错误传播 */
export function nodeToWebStream(
  nodeStream: Readable,
  opts: { onCancel?: () => void } = {},
): ReadableStream<Uint8Array> {
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    try {
      opts.onCancel?.();
    } catch {
      /* ignore */
    }
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let ended = false;
      const onData = (chunk: Buffer | string) => {
        if (ended) return;
        try {
          controller.enqueue(typeof chunk === "string" ? Buffer.from(chunk) : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        } catch {
          ended = true;
          cleanup();
          nodeStream.destroy();
        }
      };
      const onEnd = () => {
        if (ended) return;
        ended = true;
        try {
          controller.close();
        } catch {
          /* ignore */
        }
      };
      const onError = (err: Error) => {
        if (ended) return;
        ended = true;
        try {
          controller.error(err);
        } catch {
          /* ignore */
        }
      };
      nodeStream.on("data", onData);
      nodeStream.once("end", onEnd);
      nodeStream.once("error", onError);
      nodeStream.once("close", () => {
        if (!ended) onEnd();
      });
    },
    cancel() {
      cleanup();
      try {
        nodeStream.destroy();
      } catch {
        /* ignore */
      }
    },
  });
}

/** 惰性创建 SFTP 读流（避免一次性打开大量远端文件句柄） */
export function lazySftpReadStream(sftp: SFTPWrapper, remotePath: string, highWaterMark = 64 * 1024): Readable {
  let inner: Readable | null = null;
  let started = false;
  let destroyed = false;
  const outer = new Readable({
    highWaterMark,
    read() {
      if (destroyed) return;
      if (!started) {
        started = true;
        inner = sftp.createReadStream(remotePath, { highWaterMark }) as unknown as Readable;
        inner.on("data", (chunk: Buffer) => {
          if (destroyed) return;
          if (!outer.push(chunk)) inner?.pause();
        });
        inner.once("end", () => {
          if (!destroyed) outer.push(null);
        });
        inner.once("error", (err: Error) => {
          if (!destroyed) outer.destroy(err);
        });
        inner.once("close", () => {
          if (!destroyed && !outer.readableEnded) outer.push(null);
        });
      } else if (inner) {
        inner.resume();
      }
    },
    destroy(err, cb) {
      destroyed = true;
      try {
        inner?.destroy();
      } catch {
        /* ignore */
      }
      cb(err);
    },
  });
  return outer;
}
