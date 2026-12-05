import { describe, expect, it } from 'vitest';
import { createSkillReadTool, formatAcpSkillCatalogPrompt, formatSkillCatalogPrompt } from './skill-tools.js';

describe('skill-tools', () => {
  const skills = [
    {
      slug: 'ops-check',
      name: 'Ops Check',
      description: 'Inspect cluster health',
      skillMd: '# Ops Check\nRun health checks.',
      assets: [{ path: 'references/checklist.md', content: 'Check pods' }],
    },
  ];

  it('formats catalog prompt and reads authorized skill + asset only', async () => {
    const prompt = formatSkillCatalogPrompt(skills);
    expect(prompt).toContain('ops-check');
    expect(prompt).toContain('skill_read');

    const acpPrompt = formatAcpSkillCatalogPrompt(skills);
    expect(acpPrompt).toContain('.agents/skills/ops-check/SKILL.md');

    const tool = createSkillReadTool(skills);
    const ac = new AbortController();
    const resMd = await tool.execute({ slug: 'ops-check' }, ac.signal);
    expect(resMd.isError).toBe(false);
    expect(JSON.parse(resMd.content)).toMatchObject({
      ok: true,
      slug: 'ops-check',
      skillMd: '# Ops Check\nRun health checks.',
      assets: ['references/checklist.md'],
    });

    const resAsset = await tool.execute({ slug: 'ops-check', assetPath: 'references/checklist.md' }, ac.signal);
    expect(resAsset.isError).toBe(false);
    expect(JSON.parse(resAsset.content)).toMatchObject({ ok: true, content: 'Check pods' });

    const denied = await tool.execute({ slug: 'other-skill' }, ac.signal);
    expect(denied.isError).toBe(true);
    expect(JSON.parse(denied.content).errorCode).toBe('SKILL_NOT_GRANTED');

    const missingAsset = await tool.execute({ slug: 'ops-check', assetPath: '../escape' }, ac.signal);
    expect(missingAsset.isError).toBe(true);
    expect(JSON.parse(missingAsset.content).errorCode).toBe('SKILL_ASSET_NOT_FOUND');
  });
});
