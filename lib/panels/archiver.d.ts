declare module "archiver" {
  import type { Transform, Readable } from "node:stream";
  export interface ArchiverOptions {
    zlib?: { level?: number };
    forceZip64?: boolean;
    comment?: string;
  }
  export interface EntryData {
    name: string;
    type?: "file" | "directory" | "symlink";
    date?: Date | string | number;
    mode?: number;
    linkname?: string;
    comment?: string;
    store?: boolean;
  }
  export class Archiver extends Transform {
    constructor(format: string, options?: ArchiverOptions);
    append(source: Buffer | string | Readable, data: EntryData): this;
    finalize(): void;
    abort(): this;
    pointer(): number;
    on(event: "error", listener: (err: Error) => void): this;
    on(event: "warning", listener: (err: Error) => void): this;
    on(event: "entry", listener: (entry: EntryData) => void): this;
    on(event: string | symbol, listener: (...args: unknown[]) => void): this;
  }
  export class ZipArchive extends Archiver {
    constructor(options?: ArchiverOptions);
  }
}
