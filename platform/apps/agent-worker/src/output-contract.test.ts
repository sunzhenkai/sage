import { describe, expect, it } from 'vitest';
import { ApplicationFailure } from '@temporalio/activity';
import {
  stripThinkSegments,
  unwrapJsonFence,
  validateJsonSchemaSubset,
  enforceOutputContract,
  extractDerivedMarkdownOutput,
  findDerivedMarkdownFile,
  formatOutputContractInstruction
} from './output-contract.js';
import { classifySliceFailure } from './activities.js';

describe('stripThinkSegments', () => {
  it('removes paired think segments and trims', () => {
    expect(stripThinkSegments('<think>reasoning</think>\n\n# Answer\n\nbody')).toBe('# Answer\n\nbody');
    expect(stripThinkSegments('before<think>r</think>after')).toBe('beforeafter');
  });
  it('is case-insensitive and handles multiple segments', () => {
    expect(stripThinkSegments('<THINK>a</THINK>x<think>b</think>y')).toBe('xy');
  });
  it('strips to the end on an unclosed opening tag', () => {
    expect(stripThinkSegments('visible<think>never closed')).toBe('visible');
  });
  it('keeps text after a stray closing tag', () => {
    expect(stripThinkSegments('</think>kept')).toBe('kept');
  });
  it('returns plain text unchanged', () => {
    expect(stripThinkSegments('# report\n\n- item')).toBe('# report\n\n- item');
    expect(stripThinkSegments('')).toBe('');
  });
});

describe('unwrapJsonFence', () => {
  it('unwraps a single fenced json block', () => {
    expect(unwrapJsonFence('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(unwrapJsonFence('```\n{"a":1}\n```')).toBe('{"a":1}');
  });
  it('keeps non-fenced and multi-block text as-is', () => {
    expect(unwrapJsonFence('{"a":1}')).toBe('{"a":1}');
    expect(unwrapJsonFence('```json\n{"a":1}\n```\ntail')).toBe('```json\n{"a":1}\n```\ntail');
  });
});

describe('validateJsonSchemaSubset', () => {
  const schema = {
    type: 'object',
    required: ['overview', 'repos'],
    properties: {
      overview: { type: 'string' },
      repos: { type: 'array', items: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, stars: { type: 'integer' } } } },
      level: { enum: ['low', 'high'] }
    }
  };

  it('accepts a conforming instance', () => {
    expect(validateJsonSchemaSubset({ overview: 'x', repos: [{ name: 'a', stars: 3 }], level: 'low' }, schema)).toEqual([]);
  });

  it('reports missing required, wrong types, bad enum, and nested item violations', () => {
    const violations = validateJsonSchemaSubset({ repos: [{ stars: 'many' }], level: 'mid' }, schema);
    expect(violations.some((item) => item.includes("missing required property 'overview'"))).toBe(true);
    expect(violations.some((item) => item.includes('$.repos[0]: missing required property \'name\''))).toBe(true);
    expect(violations.some((item) => item.includes('$.repos[0].stars: expected integer'))).toBe(true);
    expect(violations.some((item) => item.includes('$.level: value not in enum'))).toBe(true);
  });
});

describe('enforceOutputContract', () => {
  it('validates fenced JSON when a schema is declared', () => {
    const schema = JSON.stringify({ type: 'object', required: ['overview'], properties: { overview: { type: 'string' } } });
    expect(enforceOutputContract('```json\n{"overview":"ok"}\n```', { schema })).toContain('overview');
  });

  it('passes plain text through when no schema is declared', () => {
    const body = 'not json at all';
    expect(enforceOutputContract(body, { files: ['brief.md'] })).toBe(body);
    expect(enforceOutputContract(body, { files: ['brief.md'], ...({ schema: undefined } as unknown as { schema?: string }) })).toBe(body);
  });

  it('extracts a single embedded json fence when preceded by prose commentary', () => {
    const schema = JSON.stringify({
      type: 'object',
      required: ['overallStatus', 'summary'],
      properties: {
        overallStatus: { type: 'string', enum: ['ok', 'warning'] },
        summary: { type: 'string' }
      }
    });
    const raw = '全部探测已完成，无文件写入工具故内联返回：\n\n```json\n{"overallStatus":"warning","summary":"done"}\n```';
    expect(JSON.parse(enforceOutputContract(raw, { schema, files: ['report.json'] }))).toEqual({
      overallStatus: 'warning',
      summary: 'done'
    });
  });

  it('rejects output with multiple json fences instead of guessing', () => {
    const schema = JSON.stringify({ type: 'object', required: ['overallStatus'], properties: { overallStatus: { type: 'string' } } });
    const raw = '```json\n{"overallStatus":"ok"}\n```\n\n```json\n{"overallStatus":"warning"}\n```';
    expect(() => enforceOutputContract(raw, { schema })).toThrow('output is not valid JSON');
  });

  it('reports schema violations inside an embedded json fence', () => {
    const schema = JSON.stringify({ type: 'object', required: ['overallStatus', 'headline'], properties: { overallStatus: { type: 'string' }, headline: { type: 'string' } } });
    const raw = '说明文字：\n```json\n{"overallStatus":"ok"}\n```';
    expect(() => enforceOutputContract(raw, { schema })).toThrow("missing required property 'headline'");
  });

  it('extracts derived markdown output for dual-output contracts and keeps markdown in JSON', () => {
    const schema = JSON.stringify({
      type: 'object',
      required: ['headline', 'markdown'],
      properties: { headline: { type: 'string' }, markdown: { type: 'string' } }
    });
    const contract = { schema, files: ['brief.json', 'brief.md'] };
    expect(findDerivedMarkdownFile(contract)).toBe('brief.md');
    const validated = enforceOutputContract('```json\n{"headline":"ok","markdown":"# Brief\\n\\nBody"}\n```', contract);
    expect(JSON.parse(validated)).toEqual({ headline: 'ok', markdown: '# Brief\n\nBody' });
    expect(extractDerivedMarkdownOutput(validated, contract)).toEqual({
      fileName: 'brief.md',
      content: '# Brief\n\nBody'
    });
  });

  it('rejects dual-output contracts when markdown field is missing, non-string, or blank', () => {
    const schema = JSON.stringify({ type: 'object', required: ['headline'], properties: { headline: { type: 'string' } } });
    const contract = { schema, files: ['brief.json', 'brief.md'] };
    expect(() => enforceOutputContract('{"headline":"ok"}', contract)).toThrow("missing or invalid top-level string 'markdown'");
    expect(() => enforceOutputContract('{"headline":"ok","markdown":123}', contract)).toThrow("missing or invalid top-level string 'markdown'");
    expect(() => enforceOutputContract('{"headline":"ok","markdown":"   "}', contract)).toThrow("missing or invalid top-level string 'markdown'");
  });

  it('ignores markdown derivation for single-file or non-markdown second-file contracts', () => {
    const schema = JSON.stringify({ type: 'object', required: ['headline'], properties: { headline: { type: 'string' } } });
    expect(findDerivedMarkdownFile({ schema, files: ['brief.json'] })).toBeUndefined();
    expect(findDerivedMarkdownFile({ schema, files: ['brief.json', 'extra.csv'] })).toBeUndefined();
    const validated = enforceOutputContract('{"headline":"ok"}', { schema, files: ['brief.json', 'extra.csv'] });
    expect(extractDerivedMarkdownOutput(validated, { schema, files: ['brief.json', 'extra.csv'] })).toBeUndefined();
  });
});

describe('formatOutputContractInstruction', () => {
  it('returns undefined when no schema is declared and formats schema + target file otherwise', () => {
    expect(formatOutputContractInstruction({ files: ['report.json'] })).toBeUndefined();
    const schema = JSON.stringify({ type: 'object', required: ['overallStatus'] });
    const instruction = formatOutputContractInstruction({ schema, files: ['report.json'] });
    expect(instruction).toContain('## Output Contract (REQUIRED)');
    expect(instruction).toContain('report.json');
    expect(instruction).not.toContain('property `markdown`');
    expect(instruction).toContain(schema);
  });

  it('documents derived markdown materialization when a second .md file is declared', () => {
    const schema = JSON.stringify({ type: 'object', required: ['headline', 'markdown'] });
    const instruction = formatOutputContractInstruction({ schema, files: ['brief.json', 'brief.md'] });
    expect(instruction).toContain('brief.json');
    expect(instruction).toContain('brief.md');
    expect(instruction).toContain('`markdown`');
  });
});

describe('classifySliceFailure', () => {
  it('marks non-retryable ApplicationFailure as failed', () => {
    const failure = ApplicationFailure.nonRetryable('missing provider', 'PROVIDER_DEPENDENCY_MISSING');
    expect(classifySliceFailure(failure, 1)).toEqual({
      kind: 'failed', failureCode: 'PROVIDER_DEPENDENCY_MISSING', detail: 'missing provider'
    });
  });

  it('retries retryable errors before the last attempt', () => {
    expect(classifySliceFailure(new Error('timeout'), 2)).toEqual({ kind: 'retry' });
  });

  it('marks the last retryable attempt as ACTIVITY_FAILED', () => {
    expect(classifySliceFailure(new Error('timeout'), 5)).toEqual({
      kind: 'failed', failureCode: 'ACTIVITY_FAILED', detail: 'timeout'
    });
  });
});
