import { inflateRawSync } from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  SKILL_SLUG_PATTERN,
  computeSkillDigest,
  parseSkillFrontmatter,
  validateSkillAssetPath,
  type RuntimeSkillAsset,
  type RuntimeSkillRecord,
  type RuntimeSkillSourceKind,
  type RuntimeSkillStore,
} from '@sage/task-domain';

export interface SkillsPrincipalAuthenticator {
  authenticateRequest?(request: FastifyRequest): { readonly principalId: string; readonly tenantId: string } | undefined;
}

export interface RegisterSkillsRoutesOptions {
  readonly tenantId: string;
  readonly store: RuntimeSkillStore;
  readonly authenticator: SkillsPrincipalAuthenticator;
  readonly now?: () => Date;
}

const MAX_SKILL_MD_BYTES = 512 * 1024;
const MAX_ASSET_COUNT = 64;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const SOURCE_KINDS = new Set<RuntimeSkillSourceKind>(['manual', 'zip', 'directory']);

const sendError = (reply: FastifyReply, status: number, code: string, message: string): FastifyReply =>
  reply.code(status).send({ error: { code, message, retryable: false } });

function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function parseAssets(raw: unknown): { readonly assets?: readonly RuntimeSkillAsset[]; readonly error?: string } {
  if (raw === undefined) return { assets: [] };
  if (!Array.isArray(raw) || raw.length > MAX_ASSET_COUNT) {
    return { error: `assets must be an array of at most ${MAX_ASSET_COUNT} entries` };
  }
  const seen = new Set<string>();
  const assets: RuntimeSkillAsset[] = [];
  let totalBytes = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: 'every asset must be an object with { path, content }' };
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec['path'] !== 'string' || typeof rec['content'] !== 'string') {
      return { error: 'every asset must provide string path and content' };
    }
    const pathErr = validateSkillAssetPath(rec['path']);
    if (pathErr) return { error: pathErr };
    if (seen.has(rec['path'])) return { error: `Duplicate asset path '${rec['path']}'` };
    seen.add(rec['path']);
    totalBytes += Buffer.byteLength(rec['content'], 'utf8');
    if (totalBytes > MAX_TOTAL_BYTES) {
      return { error: `Total skill asset size exceeds ${MAX_TOTAL_BYTES} bytes` };
    }
    assets.push({ path: rec['path'], content: rec['content'] });
  }
  return { assets };
}

function parseTags(raw: unknown): { readonly tags?: readonly string[]; readonly error?: string } {
  if (raw === undefined) return { tags: [] };
  if (!Array.isArray(raw) || raw.length > 32) return { error: 'tags must be an array of at most 32 strings' };
  const tags: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.length > 64) {
      return { error: 'every tag must be a 1-64 char string' };
    }
    const t = item.trim();
    if (!tags.includes(t)) tags.push(t);
  }
  return { tags };
}

/** 轻量无第三方依赖的 ZIP 解包器：支持 Stored (0) 与 Deflate (8)，校验条目数、总解压大小与路径安全。 */
function extractZipEntries(buf: Buffer): Array<{ path: string; content: string }> {
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid ZIP archive: EOCD signature not found');

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_ASSET_COUNT * 2 || cdOffset + cdSize > buf.length) {
    throw new Error('ZIP archive exceeds allowed entry count or bounds');
  }

  const rawEntries: Array<{ path: string; content: string }> = [];
  let cursor = cdOffset;
  let totalBytes = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory header');
    }
    const compression = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const fileName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (fileName.endsWith('/')) continue;
    if (fileName.startsWith('__MACOSX/') || fileName.endsWith('/.DS_Store') || fileName === '.DS_Store') continue;
    if (uncompressedSize > MAX_TOTAL_BYTES || totalBytes + uncompressedSize > MAX_TOTAL_BYTES) {
      throw new Error(`ZIP archive uncompressed size exceeds ${MAX_TOTAL_BYTES} bytes`);
    }
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header for '${fileName}'`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) throw new Error(`Corrupt ZIP entry '${fileName}'`);
    const slice = buf.subarray(dataStart, dataEnd);

    let decoded: Buffer;
    if (compression === 0) decoded = slice;
    else if (compression === 8) decoded = inflateRawSync(slice);
    else throw new Error(`Unsupported ZIP compression method ${compression} for '${fileName}'`);

    totalBytes += decoded.length;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error(`ZIP archive uncompressed size exceeds ${MAX_TOTAL_BYTES} bytes`);
    rawEntries.push({ path: fileName, content: decoded.toString('utf8') });
    if (rawEntries.length > MAX_ASSET_COUNT + 1) {
      throw new Error(`ZIP archive contains more than ${MAX_ASSET_COUNT + 1} files`);
    }
  }

  // 若所有文件均位于同一顶层目录，则剥离该前缀（常见 GitHub/zip 打包格式）。
  if (rawEntries.length > 0 && rawEntries.every((e) => e.path.includes('/'))) {
    const firstPrefix = rawEntries[0]!.path.slice(0, rawEntries[0]!.path.indexOf('/') + 1);
    if (firstPrefix && rawEntries.every((e) => e.path.startsWith(firstPrefix))) {
      for (const entry of rawEntries) entry.path = entry.path.slice(firstPrefix.length);
    }
  }
  return rawEntries;
}

export function registerSkillsRoutes(app: FastifyInstance, options: RegisterSkillsRoutesOptions): void {
  const now = options.now ?? (() => new Date());

  const authenticate = (request: FastifyRequest, reply: FastifyReply) => {
    const principal = options.authenticator.authenticateRequest?.(request);
    if (principal === undefined || principal.tenantId !== options.tenantId) {
      void sendError(reply, 401, 'AUTHENTICATION_REQUIRED', 'Authenticated tenant principal is required');
      return undefined;
    }
    return principal;
  };

  app.get<{ Querystring: { enabled?: string } }>('/v1/skills', async (request, reply) => {
    if (!authenticate(request, reply)) return;
    let items = await options.store.listRuntimeSkills(options.tenantId);
    if (request.query.enabled === 'true') items = items.filter((s) => s.enabled);
    else if (request.query.enabled === 'false') items = items.filter((s) => !s.enabled);
    return reply.code(200).send({ schemaVersion: 'RuntimeSkillList.v1', items });
  });

  app.get<{ Params: { slug: string } }>('/v1/skills/:slug', async (request, reply) => {
    if (!authenticate(request, reply)) return;
    const skill = await options.store.getRuntimeSkill(options.tenantId, request.params.slug);
    if (skill === undefined) {
      return sendError(reply, 404, 'RUNTIME_SKILL_NOT_FOUND', `Runtime skill '${request.params.slug}' was not found`);
    }
    return reply.code(200).send({ skill });
  });

  app.post<{ Body: unknown }>('/v1/skills', async (request, reply) => {
    const principal = authenticate(request, reply);
    if (!principal) return;
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', 'body must be a JSON object');
    }
    const slug = typeof body['slug'] === 'string' ? body['slug'].trim() : '';
    if (!SKILL_SLUG_PATTERN.test(slug)) {
      return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', 'slug must match ^[a-z0-9][a-z0-9-]{0,63}$');
    }
    const existing = await options.store.getRuntimeSkill(options.tenantId, slug);
    if (existing !== undefined) {
      return sendError(reply, 409, 'RUNTIME_SKILL_ALREADY_EXISTS', `Runtime skill '${slug}' already exists`);
    }
    const skillMd = typeof body['skillMd'] === 'string' ? body['skillMd'] : '';
    if (!skillMd || Buffer.byteLength(skillMd, 'utf8') > MAX_SKILL_MD_BYTES) {
      return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', 'skillMd must be a non-empty string within 512 KiB');
    }
    const fm = parseSkillFrontmatter(skillMd);
    const name = typeof body['name'] === 'string' && body['name'].trim() ? body['name'].trim() : (fm.name ?? slug);
    const description = typeof body['description'] === 'string' ? body['description'].trim() : (fm.description ?? '');
    const version = typeof body['version'] === 'string' && body['version'].trim() ? body['version'].trim() : (fm.version ?? '1.0.0');
    const parsedAssets = parseAssets(body['assets']);
    if (parsedAssets.error) return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', parsedAssets.error);
    const parsedTags = parseTags(body['tags'] ?? fm.tags);
    if (parsedTags.error) return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', parsedTags.error);
    const sourceKind = typeof body['sourceKind'] === 'string' && SOURCE_KINDS.has(body['sourceKind'] as RuntimeSkillSourceKind)
      ? (body['sourceKind'] as RuntimeSkillSourceKind)
      : 'manual';
    const enabled = typeof body['enabled'] === 'boolean' ? body['enabled'] : true;
    const assets = parsedAssets.assets ?? [];
    const digest = computeSkillDigest(skillMd, assets);

    const skill: RuntimeSkillRecord = await options.store.upsertRuntimeSkill(
      options.tenantId,
      slug,
      {
        name,
        description,
        version,
        skillMd,
        assets,
        tags: parsedTags.tags ?? [],
        sourceKind,
        enabled,
        digest,
        updatedBy: principal.principalId,
      },
      now().toISOString()
    );
    return reply.code(201).send({ skill });
  });

  app.put<{ Params: { slug: string }; Body: unknown }>('/v1/skills/:slug', async (request, reply) => {
    const principal = authenticate(request, reply);
    if (!principal) return;
    const existing = await options.store.getRuntimeSkill(options.tenantId, request.params.slug);
    if (existing === undefined) {
      return sendError(reply, 404, 'RUNTIME_SKILL_NOT_FOUND', `Runtime skill '${request.params.slug}' was not found`);
    }
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', 'body must be a JSON object');
    }
    const skillMd = typeof body['skillMd'] === 'string' ? body['skillMd'] : existing.skillMd;
    if (!skillMd || Buffer.byteLength(skillMd, 'utf8') > MAX_SKILL_MD_BYTES) {
      return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', 'skillMd must be a non-empty string within 512 KiB');
    }
    const parsedAssets = body['assets'] === undefined ? { assets: existing.assets } : parseAssets(body['assets']);
    if (parsedAssets.error) return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', parsedAssets.error);
    const parsedTags = body['tags'] === undefined ? { tags: existing.tags } : parseTags(body['tags']);
    if (parsedTags.error) return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', parsedTags.error);

    const name = typeof body['name'] === 'string' && body['name'].trim() ? body['name'].trim() : existing.name;
    const description = typeof body['description'] === 'string' ? body['description'].trim() : existing.description;
    const version = typeof body['version'] === 'string' && body['version'].trim() ? body['version'].trim() : existing.version;
    const enabled = typeof body['enabled'] === 'boolean' ? body['enabled'] : existing.enabled;
    const assets = parsedAssets.assets ?? [];
    const digest = computeSkillDigest(skillMd, assets);

    const skill = await options.store.upsertRuntimeSkill(
      options.tenantId,
      existing.slug,
      {
        name,
        description,
        version,
        skillMd,
        assets,
        tags: parsedTags.tags ?? [],
        sourceKind: existing.sourceKind,
        enabled,
        digest,
        updatedBy: principal.principalId,
      },
      now().toISOString()
    );
    return reply.code(200).send({ skill });
  });

  app.delete<{ Params: { slug: string } }>('/v1/skills/:slug', async (request, reply) => {
    if (!authenticate(request, reply)) return;
    const deleted = await options.store.deleteRuntimeSkill(options.tenantId, request.params.slug);
    if (!deleted) {
      return sendError(reply, 404, 'RUNTIME_SKILL_NOT_FOUND', `Runtime skill '${request.params.slug}' was not found`);
    }
    return reply.code(200).send({ deleted: true, slug: request.params.slug });
  });

  app.post<{ Body: unknown }>('/v1/skills/import', async (request, reply) => {
    const principal = authenticate(request, reply);
    if (!principal) return;
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', 'body must be a JSON object');
    }

    const overwrite = body['overwrite'] === true;
    let skillMd = '';
    let rawAssets: unknown = body['assets'];
    let sourceKind: RuntimeSkillSourceKind =
      typeof body['sourceKind'] === 'string' && SOURCE_KINDS.has(body['sourceKind'] as RuntimeSkillSourceKind)
        ? (body['sourceKind'] as RuntimeSkillSourceKind)
        : 'directory';

    if (typeof body['archiveBase64'] === 'string' && body['archiveBase64'].trim().length > 0) {
      sourceKind = 'zip';
      let entries: Array<{ path: string; content: string }>;
      try {
        const buf = Buffer.from(body['archiveBase64'], 'base64');
        entries = extractZipEntries(buf);
      } catch (cause) {
        return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', cause instanceof Error ? cause.message : 'Invalid ZIP archive');
      }
      const skillEntry = entries.find((e) => e.path.toLowerCase() === 'skill.md');
      if (!skillEntry) {
        return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', 'ZIP archive must contain SKILL.md at root');
      }
      skillMd = skillEntry.content;
      rawAssets = entries.filter((e) => e !== skillEntry);
    } else if (typeof body['skillMd'] === 'string') {
      skillMd = body['skillMd'];
    } else {
      return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', 'Provide either skillMd or archiveBase64');
    }

    if (!skillMd || Buffer.byteLength(skillMd, 'utf8') > MAX_SKILL_MD_BYTES) {
      return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', 'skillMd must be a non-empty string within 512 KiB');
    }

    const parsedAssets = parseAssets(rawAssets);
    if (parsedAssets.error) return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', parsedAssets.error);

    const fm = parseSkillFrontmatter(skillMd);
    const name = typeof body['name'] === 'string' && body['name'].trim()
      ? body['name'].trim()
      : (fm.name ?? '');
    const requestedSlug = typeof body['slug'] === 'string' ? body['slug'].trim() : '';
    const slug = requestedSlug || normalizeSlug(name);
    if (!SKILL_SLUG_PATTERN.test(slug)) {
      return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', 'Cannot derive valid slug; provide slug matching ^[a-z0-9][a-z0-9-]{0,63}$');
    }

    const existing = await options.store.getRuntimeSkill(options.tenantId, slug);
    if (existing !== undefined && !overwrite) {
      return sendError(reply, 409, 'RUNTIME_SKILL_ALREADY_EXISTS', `Runtime skill '${slug}' already exists`);
    }

    const description = typeof body['description'] === 'string' ? body['description'].trim() : (fm.description ?? '');
    const version = typeof body['version'] === 'string' && body['version'].trim() ? body['version'].trim() : (fm.version ?? '1.0.0');
    const parsedTags = parseTags(body['tags'] ?? fm.tags);
    if (parsedTags.error) return sendError(reply, 400, 'RUNTIME_SKILL_INVALID', parsedTags.error);
    const assets = parsedAssets.assets ?? [];
    const digest = computeSkillDigest(skillMd, assets);

    const skill = await options.store.upsertRuntimeSkill(
      options.tenantId,
      slug,
      {
        name: name || slug,
        description,
        version,
        skillMd,
        assets,
        tags: parsedTags.tags ?? [],
        sourceKind,
        enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : true,
        digest,
        updatedBy: principal.principalId,
      },
      now().toISOString()
    );
    return reply.code(201).send({ skill });
  });
}
