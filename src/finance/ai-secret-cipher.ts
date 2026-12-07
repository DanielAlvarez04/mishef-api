import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const VERSION = 'v1';
const IV_BYTES = 12;
const KEY_BYTES = 32;

/**
 * Cifra las claves BYOK de IA por organización.
 *
 * Usa `AI_TOKEN_ENCRYPTION_KEY` y, si no existe, reutiliza
 * `MP_TOKEN_ENCRYPTION_KEY` para no duplicar secretos en despliegues que ya
 * tienen la clave de Mercado Pago. Formato: `v1:{iv}:{tag}:{ciphertext}`.
 */
@Injectable()
export class AiSecretCipher {
  encrypt(plain: string): string {
    const key = this.key();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(plain, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    return [
      VERSION,
      iv.toString('base64'),
      authTag.toString('base64'),
      ciphertext.toString('base64'),
    ].join(':');
  }

  decrypt(payload: string): string | null {
    const key = this.readKey();
    if (!key) return null;

    const [version, ivB64, authTagB64, ciphertextB64] = payload.split(':');
    if (version !== VERSION || !ivB64 || !authTagB64 || !ciphertextB64) {
      return null;
    }

    try {
      const decipher = createDecipheriv(
        ALGORITHM,
        key,
        Buffer.from(ivB64, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(authTagB64, 'base64'));

      return Buffer.concat([
        decipher.update(Buffer.from(ciphertextB64, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      return null;
    }
  }

  isConfigured(): boolean {
    return this.readKey() !== null;
  }

  private key(): Buffer {
    const key = this.readKey();

    if (!key) {
      throw new ServiceUnavailableException(
        'Configura AI_TOKEN_ENCRYPTION_KEY (32 bytes en base64) para guardar claves de IA por organización.',
      );
    }

    return key;
  }

  private readKey(): Buffer | null {
    const raw =
      process.env.AI_TOKEN_ENCRYPTION_KEY ??
      process.env.MP_TOKEN_ENCRYPTION_KEY;

    if (!raw) return null;

    const key = Buffer.from(raw, 'base64');
    return key.length === KEY_BYTES ? key : null;
  }
}
