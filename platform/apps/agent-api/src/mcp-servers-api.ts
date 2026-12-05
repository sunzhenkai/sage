import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SecretBackend } from '@sage/secret-vault';
import {
  MCP_SERVER_ID_PATTERN,
  RuntimeEnvValidationError,
  resolveVaultTemplates,
  type McpServerRecord,
  type McpServerStore,
  type McpServerTransport,
  type VaultSecretStore,
} from '@sage/task-domain';
import {
  LOCAL_EGRESS_ALLOWLIST_ENV,
  SecretScrubber,
  probeOutboundMcpServer,
  type McpDiscoveredTool,
  type OutboundDeploymentMode,
  type OutboundMcpServerConfig,
} from '@sage/tool-runtime';

export interface McpServersPrincipalAuthenticator {
  authenticateRequest?(request: FastifyRequest): { readonly principalId: string; readonly tenantId: string } | undefined;
}

export interface RegisterMcpServersRoutesOptions {
  readonly tenantId: string;
  readonly store: McpServerStore;
  readonly vaultSecrets?: VaultSecretStore;
  readonly secretBackend?: SecretBackend;
  readonly authenticator: McpServersPrincipalAuthenticator;
  readonly deploymentMode?: OutboundDeploymentMode;
  readonly localAllowlist?: string;
  readonly probeServer?: (config: OutboundMcpServerConfig, scrubber: SecretScrubber) => Promise<{
    readonly ok: true;
    readonly latencyMs: number;
    readonly tools: readonly McpDiscoveredTool[];
  }>;
  readonly now?: () => Date;
}

const TRANSPORTS = new Set<McpServerTransport>(['streamable-http', 'sse', 'stdio']);

const sendError = (reply: FastifyReply, status: number, code: string, message: string): FastifyReply =>
  reply.code(status).send({ error: { code, message, retryable: false } });

function parseStringRecord(raw: unknown, field: string): { readonly value?: Readonly<Record<string, string>>; readonly error?: string } {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: `${field} must be a string-to-string object` };
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') return { error: `${field}.${k} must be a string` };
    if (k.trim().length === 0) return { error: `${field} contains an empty key` };
    out[k.trim()] = v;
  }
  return { value: out };
}

function parseStringList(raw: unknown, field: string, maxItems = 64): { readonly value?: readonly string[]; readonly error?: string } {
  if (raw === undefined) return {};
  if (!Array.isArray(raw) || raw.length > maxItems) {
    return { error: `${field} must be an array of at most ${maxItems} strings` };
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.length > 256) {
      return { error: `every item in ${field} must be a string <= 256 chars` };
    }
    out.push(item);
  }
  return { value: out };
}

export function registerMcpServersRoutes(app: FastifyInstance, options: RegisterMcpServersRoutesOptions): void {
  const now = options.now ?? (() => new Date());
  const deploymentMode: OutboundDeploymentMode = options.deploymentMode ?? 'local';
  const localAllowlist = options.localAllowlist ?? process.env[LOCAL_EGRESS_ALLOWLIST_ENV];

  const authenticate = (request: FastifyRequest, reply: FastifyReply) => {
    const principal = options.authenticator.authenticateRequest?.(request);
    if (principal === undefined || principal.tenantId !== options.tenantId) {
      void sendError(reply, 401, 'AUTHENTICATION_REQUIRED', 'Authenticated tenant principal is required');
      return undefined;
    }
    return principal;
  };

  app.get<{ Querystring: { enabled?: string } }>('/v1/mcp-servers', async (request, reply) => {
    if (!authenticate(request, reply)) return;
    let items = await options.store.listMcpServers(options.tenantId);
    if (request.query.enabled === 'true') items = items.filter((s) => s.enabled);
    else if (request.query.enabled === 'false') items = items.filter((s) => !s.enabled);
    return reply.code(200).send({ schemaVersion: 'McpServerList.v1', items });
  });

  app.get<{ Params: { id: string } }>('/v1/mcp-servers/:id', async (request, reply) => {
    if (!authenticate(request, reply)) return;
    const server = await options.store.getMcpServer(options.tenantId, request.params.id);
    if (server === undefined) {
      return sendError(reply, 404, 'MCP_SERVER_NOT_FOUND', `MCP server '${request.params.id}' was not found`);
    }
    return reply.code(200).send({ server });
  });

  app.post<{ Body: unknown }>('/v1/mcp-servers', async (request, reply) => {
    const principal = authenticate(request, reply);
    if (!principal) return;
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(reply, 400, 'MCP_SERVER_INVALID', 'body must be a JSON object');
    }
    const id = typeof body['id'] === 'string' ? body['id'].trim() : '';
    if (!MCP_SERVER_ID_PATTERN.test(id)) {
      return sendError(reply, 400, 'MCP_SERVER_INVALID', 'id must match ^[a-z0-9][a-z0-9-]{0,63}$');
    }
    const existing = await options.store.getMcpServer(options.tenantId, id);
    if (existing !== undefined) {
      return sendError(reply, 409, 'MCP_SERVER_ALREADY_EXISTS', `MCP server '${id}' already exists`);
    }
    const name = typeof body['name'] === 'string' && body['name'].trim() ? body['name'].trim() : '';
    if (!name) return sendError(reply, 400, 'MCP_SERVER_INVALID', 'name is required');
    const transport = typeof body['transport'] === 'string' && TRANSPORTS.has(body['transport'] as McpServerTransport)
      ? (body['transport'] as McpServerTransport)
      : undefined;
    if (!transport) return sendError(reply, 400, 'MCP_SERVER_INVALID', 'transport must be streamable-http, sse, or stdio');

    const endpointUrl = typeof body['endpointUrl'] === 'string' && body['endpointUrl'].trim() ? body['endpointUrl'].trim() : undefined;
    const command = typeof body['command'] === 'string' && body['command'].trim() ? body['command'].trim() : undefined;
    if ((transport === 'streamable-http' || transport === 'sse') && !endpointUrl) {
      return sendError(reply, 400, 'MCP_SERVER_INVALID', `endpointUrl is required for transport '${transport}'`);
    }
    if (transport === 'stdio' && !command) {
      return sendError(reply, 400, 'MCP_SERVER_INVALID', 'command is required for transport stdio');
    }

    const parsedArgs = parseStringList(body['args'], 'args', 64);
    if (parsedArgs.error) return sendError(reply, 400, 'MCP_SERVER_INVALID', parsedArgs.error);
    const parsedHeaders = parseStringRecord(body['headersTemplate'], 'headersTemplate');
    if (parsedHeaders.error) return sendError(reply, 400, 'MCP_SERVER_INVALID', parsedHeaders.error);
    const parsedEnv = parseStringRecord(body['envTemplate'], 'envTemplate');
    if (parsedEnv.error) return sendError(reply, 400, 'MCP_SERVER_INVALID', parsedEnv.error);
    const parsedAllow = parseStringList(body['toolAllowlist'], 'toolAllowlist', 128);
    if (parsedAllow.error) return sendError(reply, 400, 'MCP_SERVER_INVALID', parsedAllow.error);
    const parsedDeny = parseStringList(body['toolDenylist'], 'toolDenylist', 128);
    if (parsedDeny.error) return sendError(reply, 400, 'MCP_SERVER_INVALID', parsedDeny.error);

    let timeoutMs = 15_000;
    if (body['timeoutMs'] !== undefined) {
      if (typeof body['timeoutMs'] !== 'number' || !Number.isInteger(body['timeoutMs']) || body['timeoutMs'] < 1000 || body['timeoutMs'] > 120_000) {
        return sendError(reply, 400, 'MCP_SERVER_INVALID', 'timeoutMs must be an integer between 1000 and 120000');
      }
      timeoutMs = body['timeoutMs'];
    }

    const server: McpServerRecord = await options.store.upsertMcpServer(
      options.tenantId,
      id,
      {
        name,
        transport,
        ...(endpointUrl ? { endpointUrl } : {}),
        ...(command ? { command } : {}),
        args: parsedArgs.value ?? [],
        headersTemplate: parsedHeaders.value ?? {},
        envTemplate: parsedEnv.value ?? {},
        toolAllowlist: parsedAllow.value ?? [],
        toolDenylist: parsedDeny.value ?? [],
        timeoutMs,
        enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : true,
        updatedBy: principal.principalId,
      },
      now().toISOString()
    );
    return reply.code(201).send({ server });
  });

  app.put<{ Params: { id: string }; Body: unknown }>('/v1/mcp-servers/:id', async (request, reply) => {
    const principal = authenticate(request, reply);
    if (!principal) return;
    const existing = await options.store.getMcpServer(options.tenantId, request.params.id);
    if (existing === undefined) {
      return sendError(reply, 404, 'MCP_SERVER_NOT_FOUND', `MCP server '${request.params.id}' was not found`);
    }
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(reply, 400, 'MCP_SERVER_INVALID', 'body must be a JSON object');
    }

    const name = typeof body['name'] === 'string' && body['name'].trim() ? body['name'].trim() : existing.name;
    const transport = body['transport'] === undefined
      ? existing.transport
      : TRANSPORTS.has(body['transport'] as McpServerTransport)
        ? (body['transport'] as McpServerTransport)
        : undefined;
    if (!transport) return sendError(reply, 400, 'MCP_SERVER_INVALID', 'transport must be streamable-http, sse, or stdio');

    const endpointUrl = body['endpointUrl'] !== undefined
      ? (typeof body['endpointUrl'] === 'string' && body['endpointUrl'].trim() ? body['endpointUrl'].trim() : undefined)
      : existing.endpointUrl;
    const command = body['command'] !== undefined
      ? (typeof body['command'] === 'string' && body['command'].trim() ? body['command'].trim() : undefined)
      : existing.command;
    if ((transport === 'streamable-http' || transport === 'sse') && !endpointUrl) {
      return sendError(reply, 400, 'MCP_SERVER_INVALID', `endpointUrl is required for transport '${transport}'`);
    }
    if (transport === 'stdio' && !command) {
      return sendError(reply, 400, 'MCP_SERVER_INVALID', 'command is required for transport stdio');
    }

    const parsedArgs = body['args'] === undefined ? { value: existing.args } : parseStringList(body['args'], 'args', 64);
    if (parsedArgs.error) return sendError(reply, 400, 'MCP_SERVER_INVALID', parsedArgs.error);
    const parsedHeaders = body['headersTemplate'] === undefined ? { value: existing.headersTemplate } : parseStringRecord(body['headersTemplate'], 'headersTemplate');
    if (parsedHeaders.error) return sendError(reply, 400, 'MCP_SERVER_INVALID', parsedHeaders.error);
    const parsedEnv = body['envTemplate'] === undefined ? { value: existing.envTemplate } : parseStringRecord(body['envTemplate'], 'envTemplate');
    if (parsedEnv.error) return sendError(reply, 400, 'MCP_SERVER_INVALID', parsedEnv.error);
    const parsedAllow = body['toolAllowlist'] === undefined ? { value: existing.toolAllowlist } : parseStringList(body['toolAllowlist'], 'toolAllowlist', 128);
    if (parsedAllow.error) return sendError(reply, 400, 'MCP_SERVER_INVALID', parsedAllow.error);
    const parsedDeny = body['toolDenylist'] === undefined ? { value: existing.toolDenylist } : parseStringList(body['toolDenylist'], 'toolDenylist', 128);
    if (parsedDeny.error) return sendError(reply, 400, 'MCP_SERVER_INVALID', parsedDeny.error);

    let timeoutMs = existing.timeoutMs;
    if (body['timeoutMs'] !== undefined) {
      if (typeof body['timeoutMs'] !== 'number' || !Number.isInteger(body['timeoutMs']) || body['timeoutMs'] < 1000 || body['timeoutMs'] > 120_000) {
        return sendError(reply, 400, 'MCP_SERVER_INVALID', 'timeoutMs must be an integer between 1000 and 120000');
      }
      timeoutMs = body['timeoutMs'];
    }

    const server = await options.store.upsertMcpServer(
      options.tenantId,
      existing.id,
      {
        name,
        transport,
        ...(endpointUrl ? { endpointUrl } : {}),
        ...(command ? { command } : {}),
        args: parsedArgs.value ?? [],
        headersTemplate: parsedHeaders.value ?? {},
        envTemplate: parsedEnv.value ?? {},
        toolAllowlist: parsedAllow.value ?? [],
        toolDenylist: parsedDeny.value ?? [],
        timeoutMs,
        enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : existing.enabled,
        updatedBy: principal.principalId,
      },
      now().toISOString()
    );
    return reply.code(200).send({ server });
  });

  app.delete<{ Params: { id: string } }>('/v1/mcp-servers/:id', async (request, reply) => {
    if (!authenticate(request, reply)) return;
    const deleted = await options.store.deleteMcpServer(options.tenantId, request.params.id);
    if (!deleted) {
      return sendError(reply, 404, 'MCP_SERVER_NOT_FOUND', `MCP server '${request.params.id}' was not found`);
    }
    return reply.code(200).send({ deleted: true, id: request.params.id });
  });

  app.post<{ Params: { id: string } }>('/v1/mcp-servers/:id/probe', async (request, reply) => {
    if (!authenticate(request, reply)) return;
    const server = await options.store.getMcpServer(options.tenantId, request.params.id);
    if (server === undefined) {
      return sendError(reply, 404, 'MCP_SERVER_NOT_FOUND', `MCP server '${request.params.id}' was not found`);
    }

    const scrubber = new SecretScrubber();
    const lookupSecret = async (name: string): Promise<string | undefined> => {
      if (!options.vaultSecrets || !options.secretBackend) return undefined;
      const sealed = await options.vaultSecrets.getVaultSecretValue(options.tenantId, name);
      if (!sealed) return undefined;
      return options.secretBackend.open({ ciphertext: sealed.ciphertext, keyVersion: sealed.keyVersion });
    };

    let resolvedHeaders: Readonly<Record<string, string>> = {};
    let resolvedEnv: Readonly<Record<string, string>> = {};
    try {
      const h = await resolveVaultTemplates(server.headersTemplate, lookupSecret);
      for (const s of h.usedSecrets) scrubber.register(s.name, s.plaintext);
      resolvedHeaders = h.value;

      const e = await resolveVaultTemplates(server.envTemplate, lookupSecret);
      for (const s of e.usedSecrets) scrubber.register(s.name, s.plaintext);
      resolvedEnv = e.value;
    } catch (cause) {
      if (cause instanceof RuntimeEnvValidationError) {
        return sendError(reply, 409, cause.code, cause.message);
      }
      throw cause;
    }

    const config: OutboundMcpServerConfig = {
      id: server.id,
      name: server.name,
      transport: server.transport,
      ...(server.endpointUrl ? { endpointUrl: server.endpointUrl } : {}),
      ...(server.command ? { command: server.command } : {}),
      args: server.args,
      headers: resolvedHeaders,
      env: resolvedEnv,
      toolAllowlist: server.toolAllowlist,
      toolDenylist: server.toolDenylist,
      timeoutMs: server.timeoutMs,
    };

    try {
      const probeResult = options.probeServer
        ? await options.probeServer(config, scrubber)
        : await probeOutboundMcpServer(config, {
            urlPolicy: { deploymentMode, ...(localAllowlist ? { localAllowlist } : {}) },
            scrubber,
          });
      const updated = await options.store.updateMcpServerProbe(
        options.tenantId,
        server.id,
        probeResult.tools,
        now().toISOString()
      );
      return reply.code(200).send({
        ok: true,
        latencyMs: probeResult.latencyMs,
        tools: probeResult.tools,
        server: updated ?? server,
      });
    } catch (cause) {
      const msg = scrubber.scrub(cause instanceof Error ? cause.message : 'MCP probe failed');
      return sendError(reply, 502, 'MCP_PROBE_FAILED', msg);
    }
  });
}
