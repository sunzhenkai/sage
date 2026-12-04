import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SecretBackend } from '@sage/secret-vault';
import {
  VAULT_SECRET_NAME_PATTERN,
  type VaultSecretRecord,
  type VaultSecretStore,
} from '@sage/task-domain';

export interface VaultSecretsPrincipalAuthenticator {
  authenticateRequest?(request: FastifyRequest): { readonly principalId: string; readonly tenantId: string } | undefined;
}

export interface RegisterVaultSecretsRoutesOptions {
  readonly tenantId: string;
  readonly store: VaultSecretStore;
  readonly secretBackend?: SecretBackend;
  readonly authenticator: VaultSecretsPrincipalAuthenticator;
  readonly now?: () => Date;
}

export interface VaultSecretView {
  readonly name: string;
  readonly description?: string;
  readonly tags: readonly string[];
  readonly secretPresent: boolean;
  readonly keyVersion?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

const ALLOWED_WRITE_FIELDS = new Set(['value', 'description', 'tags']);
const MAX_TAGS = 16;

const sendError = (reply: FastifyReply, status: number, code: string, message: string): FastifyReply =>
  reply.code(status).send({ error: { code, message, retryable: false } });

const viewOf = (record: VaultSecretRecord): VaultSecretView => ({
  name: record.name,
  ...(record.description === undefined ? {} : { description: record.description }),
  tags: record.tags,
  secretPresent: record.secretPresent,
  ...(record.keyVersion === undefined ? {} : { keyVersion: record.keyVersion }),
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
  ...(record.updatedBy === undefined ? {} : { updatedBy: record.updatedBy }),
});

interface ParsedVaultWrite {
  readonly value?: string;
  readonly description?: string;
  readonly tags: readonly string[];
}

function parseWrite(body: unknown): { readonly write?: ParsedVaultWrite; readonly error?: string } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be an object' };
  }
  const raw = body as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_WRITE_FIELDS.has(key)) {
      return { error: `unsupported field '${key}'` };
    }
  }

  let value: string | undefined;
  if (raw.value !== undefined) {
    if (typeof raw.value !== 'string' || raw.value.length === 0 || raw.value.length > 32_768) {
      return { error: 'value must be a non-empty string <= 32768 chars' };
    }
    value = raw.value;
  }

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string' || raw.description.length > 512) {
      return { error: 'description must be a string <= 512 chars' };
    }
    const trimmed = raw.description.trim();
    if (trimmed.length > 0) description = trimmed;
  }

  const tags: string[] = [];
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags) || raw.tags.length > MAX_TAGS) {
      return { error: `tags must be an array of at most ${MAX_TAGS} strings` };
    }
    for (const item of raw.tags) {
      if (typeof item !== 'string' || item.trim().length === 0 || item.length > 64) {
        return { error: 'each tag must be 1-64 chars' };
      }
      const normalized = item.trim();
      if (!tags.includes(normalized)) tags.push(normalized);
    }
  }

  return {
    write: {
      ...(value === undefined ? {} : { value }),
      ...(description === undefined ? {} : { description }),
      tags,
    },
  };
}

export function registerVaultSecretsRoutes(app: FastifyInstance, options: RegisterVaultSecretsRoutesOptions): void {
  const now = options.now ?? (() => new Date());

  const principalOf = (request: FastifyRequest, reply: FastifyReply) => {
    const principal = options.authenticator.authenticateRequest?.(request);
    if (!principal || principal.tenantId !== options.tenantId) {
      void sendError(reply, 401, 'VAULT_AUTH_REQUIRED', 'Authentication required');
      return undefined;
    }
    return principal;
  };

  app.get('/v1/vault/secrets', async (request, reply) => {
    if (!principalOf(request, reply)) return;
    const records = await options.store.listVaultSecrets(options.tenantId);
    return reply.code(200).send({ items: records.map(viewOf) });
  });

  app.put<{ Params: { name: string } }>('/v1/vault/secrets/:name', async (request, reply) => {
    const principal = principalOf(request, reply);
    if (!principal) return;
    const { name } = request.params;
    if (!VAULT_SECRET_NAME_PATTERN.test(name)) {
      return sendError(reply, 400, 'VAULT_SECRET_INVALID', 'name must match ^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$');
    }

    const parsed = parseWrite(request.body);
    if (!parsed.write) {
      return sendError(reply, 400, 'VAULT_SECRET_INVALID', parsed.error ?? 'invalid vault secret payload');
    }

    const existing = await options.store.getVaultSecret(options.tenantId, name);
    if (existing === undefined && parsed.write.value === undefined) {
      return sendError(reply, 400, 'VAULT_SECRET_VALUE_REQUIRED', 'value is required when creating a new vault secret');
    }

    const nowIso = now().toISOString();
    let sealed: { readonly ciphertext: Buffer; readonly keyVersion: number; readonly updatedAt: string } | undefined;
    if (parsed.write.value !== undefined) {
      if (options.secretBackend === undefined) {
        return sendError(reply, 503, 'SECRET_BACKEND_UNAVAILABLE', 'Secret backend is not configured');
      }
      const encrypted = options.secretBackend.seal(parsed.write.value);
      sealed = { ciphertext: encrypted.ciphertext, keyVersion: encrypted.keyVersion, updatedAt: nowIso };
    }

    const saved = await options.store.upsertVaultSecret(
      options.tenantId,
      name,
      {
        ...(parsed.write.description === undefined ? {} : { description: parsed.write.description }),
        tags: parsed.write.tags,
        updatedBy: principal.principalId,
        ...(sealed === undefined ? {} : { secret: sealed }),
      },
      nowIso
    );
    return reply.code(existing === undefined ? 201 : 200).send(viewOf(saved));
  });

  app.delete<{ Params: { name: string } }>('/v1/vault/secrets/:name', async (request, reply) => {
    if (!principalOf(request, reply)) return;
    const { name } = request.params;
    if (!VAULT_SECRET_NAME_PATTERN.test(name)) {
      return sendError(reply, 400, 'VAULT_SECRET_INVALID', 'name must match ^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$');
    }
    const deleted = await options.store.deleteVaultSecret(options.tenantId, name);
    if (!deleted) {
      return sendError(reply, 404, 'VAULT_SECRET_NOT_FOUND', `Vault secret '${name}' was not found`);
    }
    return reply.code(200).send({ deleted: true, name });
  });
}
