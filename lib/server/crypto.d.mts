export function getEncryptionKey(): Buffer;
export function resetEncryptionKeyCache(): void;
export function encryptSecret(plain: string | undefined | null): string;
export function decryptSecret(payload: string | undefined | null): string;
export function isEncrypted(value: unknown): boolean;
