import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { AuthenticatedPrincipal } from '@sage/app-contracts';

/**
 * D7：pilot 链路静态 service token 认证。
 * - `Authorization: Bearer <token>`；token 以 sha256 哈希注入（`SAGE_SERVICE_TOKEN_HASHES`，逗号分隔），
 *   常量时间比较，多 key 并存支持轮换；
 * - 只用于外部入口 `/mcp` 与 agent-worker 调用的内部 `/internal/schedule-dispatch/*`；
 *   `/v1/*` web 链路不再校验 service token，暂由运行时固定开发 principal 占位，后续接用户登录/鉴权；
 * - 本地开发使用 dev token（见 architecture/runbooks/），经 compose env 注入。
 */
export const SERVICE_TOKEN_HASHES_ENV = 'SAGE_SERVICE_TOKEN_HASHES';

export interface VerifiedServiceToken {
  readonly principalId: string;
  readonly fingerprint: string;
  readonly hash8: string;
  readonly label: string;
}

interface ConfiguredHash {
  readonly digest: Buffer;
  readonly hash8: string;
  readonly label: string;
}

export class ServiceTokenAuthenticator {
  readonly #hashes: readonly ConfiguredHash[];
  readonly #tenantId: string;
  readonly #roles: readonly string[];

  constructor(input: { readonly hashes: readonly string[]; readonly tenantId: string; readonly roles?: readonly string[] }) {
    if (input.hashes.length === 0) throw new Error('SERVICE_TOKEN_HASHES_EMPTY');
    this.#hashes = input.hashes.map(entry => {
      const trimmed = entry.trim();
      const colonIdx = trimmed.indexOf(':');
      const rawLabel = colonIdx > 0 ? trimmed.slice(0, colonIdx).trim() : '';
      const rawHash = colonIdx > 0 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
      const normalized = rawHash.toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(normalized)) throw new Error('SERVICE_TOKEN_HASH_INVALID');
      const hash8 = normalized.slice(0, 8);
      const label = rawLabel.length > 0 ? `${rawLabel}#${hash8}` : `service-token#${hash8}`;
      return { digest: Buffer.from(normalized, 'hex'), hash8, label };
    });
    this.#tenantId = input.tenantId;
    this.#roles = input.roles ?? ['schedule-operator', 'package-registrar', 'task-operator', 'effect-resolver'];
  }

  /** env 注入：逗号分隔 sha256(hex) 或 label:sha256(hex)；未配置返回 undefined（本地 stub 认证保持既有行为）。 */
  static fromEnv(environment: Readonly<Record<string, string | undefined>>, tenantId: string): ServiceTokenAuthenticator | undefined {
    const raw = environment[SERVICE_TOKEN_HASHES_ENV];
    if (raw === undefined || raw.trim() === '') return undefined;
    return new ServiceTokenAuthenticator({ hashes: raw.split(','), tenantId });
  }

  activeKeyIds(): readonly string[] {
    return this.#hashes.map(entry => entry.hash8);
  }

  verify(token: string): VerifiedServiceToken | undefined {
    const digest = createHash('sha256').update(token, 'utf8').digest();
    for (const candidate of this.#hashes) {
      if (digest.length === candidate.digest.length && timingSafeEqual(digest, candidate.digest)) {
        const fingerprint = candidate.digest.toString('hex').slice(0, 12);
        return {
          principalId: `service-token://${fingerprint}`,
          fingerprint,
          hash8: candidate.hash8,
          label: candidate.label,
        };
      }
    }
    return undefined;
  }

  authenticateRequest(request: Pick<FastifyRequest, 'headers'>): AuthenticatedPrincipal | undefined {
    const header = request.headers.authorization;
    const value = Array.isArray(header) ? header[0] : header;
    if (value === undefined || !value.startsWith('Bearer ')) return undefined;
    const verified = this.verify(value.slice('Bearer '.length).trim());
    if (verified === undefined) return undefined;
    return { authenticationId: verified.principalId, principalId: verified.principalId, tenantId: this.#tenantId, roles: [...this.#roles] };
  }
}
