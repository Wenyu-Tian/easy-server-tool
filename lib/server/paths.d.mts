export const ROOT: string;
export function loadEnvLocal(): void;
export function dataDir(): string;
export function dataFile(name: string): string;
export function ensureDir(dir: string): void;
export function writeFileAtomic(file: string, content: string | Buffer): void;
export function readJsonFile<T>(file: string, fallback: T): T;
