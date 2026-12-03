import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { safeStorage } from 'electron';
import { z } from 'zod';
import type { SecretStatus } from '../shared/ipc';

/** Shape check only: never logged, never echoed. */
export const ApiKeySchema = z
  .string()
  .trim()
  .min(20, 'That does not look like an API key')
  .max(400)
  .regex(/^[A-Za-z0-9_-]+$/, 'API keys contain no spaces or symbols');

/**
 * OpenAI API key, encrypted with the OS credential store (Keychain on macOS)
 * via Electron safeStorage (async API) and kept as a blob in userData.
 * Decrypted only in main, only when connecting. The renderer can set, clear
 * and read status, never the key itself (OPENAI_INTEGRATION §12).
 */
export class SecretStore {
  private cached: SecretStatus = { configured: false, last4: null, encryptionAvailable: false };

  constructor(private readonly path: string) {}

  /** Call after app ready. */
  async init(): Promise<void> {
    await this.recompute();
  }

  status(): SecretStatus {
    return { ...this.cached };
  }

  async set(raw: unknown): Promise<SecretStatus | { error: string }> {
    if (!(await safeStorage.isAsyncEncryptionAvailable()))
      return { error: 'OS credential storage is not available; the key was not saved.' };
    const r = ApiKeySchema.safeParse(raw);
    if (!r.success) return { error: r.error.issues[0]?.message ?? 'Invalid key' };
    this.write(await safeStorage.encryptStringAsync(r.data));
    await this.recompute();
    return this.status();
  }

  async clear(): Promise<SecretStatus> {
    rmSync(this.path, { force: true });
    await this.recompute();
    return this.status();
  }

  /** main only: for the Authorization header at connect time. */
  async read(): Promise<string> {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(
      readFileSync(this.path),
    );
    if (shouldReEncrypt) this.write(await safeStorage.encryptStringAsync(result));
    return result;
  }

  private write(blob: Buffer): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, blob, { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  private async recompute(): Promise<void> {
    const available = await safeStorage.isAsyncEncryptionAvailable();
    if (!available || !existsSync(this.path)) {
      this.cached = { configured: false, last4: null, encryptionAvailable: available };
      return;
    }
    try {
      const key = await this.read();
      this.cached = { configured: true, last4: key.slice(-4), encryptionAvailable: true };
    } catch {
      this.cached = { configured: false, last4: null, encryptionAvailable: true };
    }
  }
}
