/**
 * 极简流式 multipart/form-data 解析器（不依赖外部包，不把整个文件读入内存）。
 * 每收到一块数据立即通过 sink 写入远端，支持背压。
 */
export interface MultipartFileSink {
  write(chunk: Buffer): Promise<void> | void;
  end(): Promise<void> | void;
  abort?(): Promise<void> | void;
}

export interface MultipartHandlers {
  onFileStart(name: string, filename: string, contentType?: string): Promise<MultipartFileSink | null> | MultipartFileSink | null;
  onField?(name: string, value: string): Promise<void> | void;
  onFileError?(filename: string, err: unknown): Promise<void> | void;
}

export function extractBoundary(contentType: string | null): string {
  if (!contentType) return "";
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  return m ? (m[1] || m[2] || "").trim() : "";
}

/** 解析 Content-Disposition 里的 name / filename（支持 filename*=UTF-8''） */
function parseDisposition(value: string): { name: string; filename?: string } {
  let name = "";
  let filename: string | undefined;
  const nameMatch = /\bname="([^"]*)"/i.exec(value);
  if (nameMatch) name = nameMatch[1];
  const starMatch = /filename\*=UTF-8''([^;]+)/i.exec(value);
  const plainMatch = /\bfilename="([^"]*)"/i.exec(value);
  if (starMatch) {
    try {
      filename = decodeURIComponent(starMatch[1].trim());
    } catch {
      filename = starMatch[1].trim();
    }
  } else if (plainMatch) {
    filename = plainMatch[1];
  }
  return { name, filename };
}

const CRLF = Buffer.from("\r\n");
const HEADER_END = Buffer.from("\r\n\r\n");

/**
 * 解析 multipart 请求流。返回解析统计信息。
 */
export async function parseMultipartStream(
  body: ReadableStream<Uint8Array>,
  boundary: string,
  handlers: MultipartHandlers,
): Promise<{ files: number; fields: number }> {
  const boundaryBuf = Buffer.from(`--${boundary}`);
  const delim = Buffer.concat([CRLF, boundaryBuf]);
  const reader = body.getReader();

  type State = "preamble" | "headers" | "body" | "afterBoundary" | "done";
  let state: State = "preamble";
  let buf: Buffer = Buffer.alloc(0);
  let partName = "";
  let partFilename: string | undefined;
  let partType: string | undefined;
  let sink: MultipartFileSink | null = null;
  let fieldChunks: Buffer[] = [];
  let files = 0;
  let fields = 0;
  let currentFileFailed = false;

  const finishPart = async () => {
    if (partFilename !== undefined) {
      if (sink) {
        try {
          await sink.end();
        } catch (err) {
          await handlers.onFileError?.(partFilename, err);
        }
      } else if (currentFileFailed) {
        /* 错误已在写入时处理 */
      } else {
        await handlers.onFileError?.(partFilename, new Error("无法写入远端文件"));
      }
      sink = null;
    } else if (fieldChunks.length || partName) {
      await handlers.onField?.(partName, Buffer.concat(fieldChunks).toString("utf8"));
      fields++;
    }
    fieldChunks = [];
    partName = "";
    partFilename = undefined;
    partType = undefined;
    currentFileFailed = false;
  };

  const handleChunk = async () => {
    for (;;) {
      if (state === "done") {
        buf = Buffer.alloc(0);
        return;
      }
      if (state === "preamble") {
        const idx = buf.indexOf(boundaryBuf);
        if (idx < 0) {
          if (buf.length > boundaryBuf.length + 4) buf = buf.subarray(buf.length - boundaryBuf.length - 4);
          return;
        }
        const after = idx + boundaryBuf.length;
        if (buf.length < after + 2) return;
        const tail = buf.subarray(after, after + 2);
        if (tail[0] === 0x2d && tail[1] === 0x2d) {
          state = "done";
          return;
        }
        if (tail[0] === 0x0d && tail[1] === 0x0a) buf = buf.subarray(after + 2);
        else if (tail[0] === 0x0a) buf = buf.subarray(after + 1);
        else {
          buf = buf.subarray(idx + 1);
          continue;
        }
        state = "headers";
        continue;
      }
      if (state === "afterBoundary") {
        if (buf.length < 2) return;
        if (buf[0] === 0x2d && buf[1] === 0x2d) {
          state = "done";
          return;
        }
        if (buf[0] === 0x0d && buf[1] === 0x0a) buf = buf.subarray(2);
        else if (buf[0] === 0x0a) buf = buf.subarray(1);
        state = "headers";
        continue;
      }
      if (state === "headers") {
        const idx = buf.indexOf(HEADER_END);
        if (idx < 0) {
          if (buf.length > 128 * 1024) throw new Error("multipart 请求头过长");
          return;
        }
        const headerText = buf.subarray(0, idx).toString("utf8");
        buf = buf.subarray(idx + 4);
        partName = "";
        partFilename = undefined;
        partType = undefined;
        for (const line of headerText.split("\r\n")) {
          const sep = line.indexOf(":");
          if (sep < 0) continue;
          const key = line.slice(0, sep).trim().toLowerCase();
          const val = line.slice(sep + 1).trim();
          if (key === "content-disposition") {
            const parsed = parseDisposition(val);
            partName = parsed.name;
            partFilename = parsed.filename;
          } else if (key === "content-type") {
            partType = val;
          }
        }
        if (partFilename !== undefined) {
          files++;
          try {
            sink = (await handlers.onFileStart(partName, partFilename, partType)) || null;
            currentFileFailed = !sink;
          } catch (err) {
            sink = null;
            currentFileFailed = true;
            await handlers.onFileError?.(partFilename, err);
          }
        } else {
          fieldChunks = [];
        }
        state = "body";
        continue;
      }
      // state === "body"
      const idx = buf.indexOf(delim);
      if (idx < 0) {
        const keep = delim.length - 1;
        if (buf.length > keep) {
          const chunk = buf.subarray(0, buf.length - keep);
          buf = buf.subarray(buf.length - keep);
          await emitBody(chunk);
        }
        return;
      }
      if (idx > 0) {
        const chunk = buf.subarray(0, idx);
        buf = buf.subarray(idx);
        await emitBody(chunk);
      }
      // buf 现在以 delim 开头
      const after = delim.length;
      if (buf.length < after + 2) return;
      buf = buf.subarray(after);
      await finishPart();
      state = "afterBoundary";
    }
  };

  const emitBody = async (chunk: Buffer) => {
    if (!chunk.length) return;
    if (partFilename !== undefined) {
      if (!sink) return;
      try {
        await sink.write(chunk);
      } catch (err) {
        const failed = sink;
        sink = null;
        currentFileFailed = true;
        try {
          await failed.abort?.();
        } catch {
          /* ignore */
        }
        await handlers.onFileError?.(partFilename, err);
      }
    } else {
      fieldChunks.push(Buffer.from(chunk));
    }
  };

  try {
    let streamEnded = false;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        streamEnded = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      const chunkBuf: Buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      buf = buf.length ? Buffer.concat([buf, chunkBuf]) : chunkBuf;
      await handleChunk();
      if ((state as string) === "done") break;
    }
    // 流意外结束：收尾当前文件（handleChunk 内部可能已把状态推进到 done，因此用断言避免 TS 收窄误判）
    const endState = state as string;
    if (streamEnded && endState === "body" && partFilename !== undefined) {
      const curSink = sink as MultipartFileSink | null;
      if (curSink) {
        try {
          await curSink.abort?.();
        } catch {
          /* ignore */
        }
        await handlers.onFileError?.(partFilename, new Error("上传中断：请求体不完整"));
      }
      throw new Error("multipart 请求体不完整");
    }
    if (endState !== "done" && endState !== "preamble" && buf.length > 0) {
      // 结尾缺少终止边界
      if (endState === "body" && partFilename === undefined && partName) {
        await handlers.onField?.(partName, Buffer.concat(fieldChunks).toString("utf8"));
        fields++;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
  return { files, fields };
}
