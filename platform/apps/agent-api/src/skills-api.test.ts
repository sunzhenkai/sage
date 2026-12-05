import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import type { RuntimeSkillRecord, RuntimeSkillStore, RuntimeSkillWrite } from '@sage/task-domain';
import { registerSkillsRoutes } from './skills-api.js';

function makeMemorySkillStore(): RuntimeSkillStore {
  const map = new Map<string, RuntimeSkillRecord>();
  return {
    listRuntimeSkills: async (tenantId) => [...map.values()].filter((s) => s.tenantId === tenantId),
    getRuntimeSkill: async (tenantId, slug) => map.get(`${tenantId}/${slug}`),
    upsertRuntimeSkill: async (tenantId, slug, write: RuntimeSkillWrite, nowIso: string) => {
      const prev = map.get(`${tenantId}/${slug}`);
      const rec: RuntimeSkillRecord = {
        tenantId,
        slug,
        name: write.name,
        description: write.description ?? '',
        version: write.version ?? '1.0.0',
        skillMd: write.skillMd,
        assets: write.assets ?? [],
        tags: write.tags ?? [],
        sourceKind: write.sourceKind ?? 'manual',
        enabled: write.enabled ?? true,
        digest: write.digest,
        createdAt: prev?.createdAt ?? nowIso,
        updatedAt: nowIso,
        ...(write.updatedBy ? { updatedBy: write.updatedBy } : {}),
      };
      map.set(`${tenantId}/${slug}`, rec);
      return rec;
    },
    deleteRuntimeSkill: async (tenantId, slug) => map.delete(`${tenantId}/${slug}`),
  };
}

/** 构造最小 Stored (method=0) ZIP 归档用于测试。 */
function makeStoredZip(files: Array<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const dataBuf = Buffer.from(file.content, 'utf8');
    const local = Buffer.alloc(30 + nameBuf.length + dataBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    dataBuf.copy(local, 30 + nameBuf.length);
    localParts.push(local);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(dataBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);

    offset += local.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe('skills-api', () => {
  it('supports CRUD and rejects path traversal assets', async () => {
    const app = Fastify();
    registerSkillsRoutes(app, {
      tenantId: 'tenant-local',
      store: makeMemorySkillStore(),
      authenticator: { authenticateRequest: () => ({ principalId: 'u-1', tenantId: 'tenant-local' }) },
      now: () => new Date('2026-12-05T00:00:00Z'),
    });

    const bad = await app.inject({
      method: 'POST',
      url: '/v1/skills',
      payload: {
        slug: 'bad-skill',
        skillMd: '# Bad',
        assets: [{ path: '../secret.txt', content: 'nope' }],
      },
    });
    expect(bad.statusCode).toBe(400);

    const created = await app.inject({
      method: 'POST',
      url: '/v1/skills',
      payload: {
        slug: 'ops-check',
        skillMd: '---\nname: Ops Check\ndescription: Inspect nodes\n---\nRun checks.',
        assets: [{ path: 'references/checklist.md', content: '- item 1' }],
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().skill.name).toBe('Ops Check');
    expect(created.json().skill.digest).toMatch(/^sha256:/);

    const list = await app.inject({ method: 'GET', url: '/v1/skills' });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(1);

    const updated = await app.inject({
      method: 'PUT',
      url: '/v1/skills/ops-check',
      payload: { enabled: false },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().skill.enabled).toBe(false);

    const del = await app.inject({ method: 'DELETE', url: '/v1/skills/ops-check' });
    expect(del.statusCode).toBe(200);
  });

  it('imports SKILL.md + assets from base64 ZIP archive and strips common top-level dir', async () => {
    const app = Fastify();
    registerSkillsRoutes(app, {
      tenantId: 'tenant-local',
      store: makeMemorySkillStore(),
      authenticator: { authenticateRequest: () => ({ principalId: 'u-1', tenantId: 'tenant-local' }) },
    });

    const zipBuf = makeStoredZip([
      {
        name: 'my-skill-pkg/SKILL.md',
        content: '---\nname: Release Auditor\ndescription: Audits release artifacts\nversion: 2.0.0\n---\n# Auditor',
      },
      {
        name: 'my-skill-pkg/references/rules.md',
        content: 'Rule 1',
      },
    ]);

    const res = await app.inject({
      method: 'POST',
      url: '/v1/skills/import',
      payload: { archiveBase64: zipBuf.toString('base64') },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json().skill;
    expect(body.slug).toBe('release-auditor');
    expect(body.sourceKind).toBe('zip');
    expect(body.assets).toEqual([{ path: 'references/rules.md', content: 'Rule 1' }]);
  });
});
