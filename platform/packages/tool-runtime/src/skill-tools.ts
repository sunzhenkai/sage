import type { RuntimeToolBinding, RuntimeToolExecutionResult } from './net-probe.js';

export const RUNTIME_SKILLS_CAPABILITY_REF = 'capability://runtime-skills/v1' as const;

export interface RuntimeSkillToolData {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly skillMd: string;
  readonly assets: readonly { readonly path: string; readonly content: string }[];
}

export function formatSkillCatalogPrompt(skills: readonly RuntimeSkillToolData[]): string {
  if (skills.length === 0) return '';
  const lines = [
    '## Available Skills',
    'The following skills are bound to this task. Call `skill_read(slug, assetPath?)` to load a skill\'s full `SKILL.md` instructions or supporting asset files when needed:',
  ];
  for (const s of skills) {
    lines.push(`- \`${s.slug}\` (${s.name}): ${s.description || 'No description'}`);
  }
  return lines.join('\n');
}

export function formatAcpSkillCatalogPrompt(skills: readonly RuntimeSkillToolData[]): string {
  if (skills.length === 0) return '';
  const lines = [
    '## Available Skills in Workspace',
    'The following skills have been materialized under `.agents/skills/<slug>/` in your working directory (each with `SKILL.md` and supporting assets):',
  ];
  for (const s of skills) {
    lines.push(`- \`${s.slug}\` (${s.name}) -> \`.agents/skills/${s.slug}/SKILL.md\`: ${s.description || 'No description'}`);
  }
  return lines.join('\n');
}

export function createSkillReadTool(skills: readonly RuntimeSkillToolData[]): RuntimeToolBinding {
  const bySlug = new Map(skills.map((s) => [s.slug, s]));
  return {
    name: 'skill_read',
    capabilityRef: RUNTIME_SKILLS_CAPABILITY_REF,
    description: 'Read the SKILL.md instructions or a specific supporting asset file of a skill bound to this task.',
    parameters: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Skill slug identifier' },
        assetPath: { type: 'string', description: 'Optional relative asset path inside the skill directory' },
      },
      required: ['slug'],
      additionalProperties: false,
    },
    execute: async (rawInput: unknown): Promise<RuntimeToolExecutionResult> => {
      if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
        return {
          content: JSON.stringify({ ok: false, errorCode: 'SKILL_INPUT_INVALID', message: 'Input must be an object' }),
          isError: true,
        };
      }
      const rec = rawInput as Record<string, unknown>;
      const slug = typeof rec['slug'] === 'string' ? rec['slug'].trim() : '';
      const assetPath = typeof rec['assetPath'] === 'string' ? rec['assetPath'].trim() : undefined;
      const skill = bySlug.get(slug);
      if (!skill) {
        return {
          content: JSON.stringify({ ok: false, errorCode: 'SKILL_NOT_GRANTED', message: `Skill '${slug}' is not bound to this task` }),
          isError: true,
        };
      }
      if (!assetPath) {
        return {
          content: JSON.stringify({
            ok: true,
            slug: skill.slug,
            name: skill.name,
            skillMd: skill.skillMd,
            assets: skill.assets.map((a) => a.path),
          }),
          isError: false,
        };
      }
      const asset = skill.assets.find((a) => a.path === assetPath);
      if (!asset) {
        return {
          content: JSON.stringify({
            ok: false,
            errorCode: 'SKILL_ASSET_NOT_FOUND',
            message: `Asset '${assetPath}' was not found in skill '${slug}'`,
          }),
          isError: true,
        };
      }
      return {
        content: JSON.stringify({ ok: true, slug: skill.slug, assetPath: asset.path, content: asset.content }),
        isError: false,
      };
    },
  };
}
