/**
 * 凭据加解密入口（AES-256-GCM）。主密钥来自 .env.local 的 CONSOLE_ENCRYPTION_KEY，缺失时自动生成并写入。
 */
export { encryptSecret, decryptSecret, getEncryptionKey, isEncrypted } from "./server/crypto.mjs";
