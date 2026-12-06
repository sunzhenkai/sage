import type { PackageRunContract } from '@sage/task-domain';

/**
 * 包运行输出契约强制（物化点管线）：剥离 <think> 段 → JSON 围栏解包 →
 * 按 JSON Schema 核心子集校验。未声明 schema 的 Task 不进入本管线（行为零变化）。
 * 支持的关键字子集：type / properties / required / items / enum / const（嵌套）。
 * 未知关键字宽松跳过（fail-open on unknown keywords），已知关键字严格判定。
 */

export const OUTPUT_CONTRACT_VIOLATION_CODE = 'PACKAGE_OUTPUT_CONTRACT_VIOLATION' as const;

export class OutputContractViolation extends Error {
  constructor(detail: string) {
    super(`${OUTPUT_CONTRACT_VIOLATION_CODE}:${detail}`);
    this.name = 'OutputContractViolation';
  }
}

/** 剥离内联 <think>…</think> 段（大小写不敏感；未闭合的开标签视为思考至结尾，全部剥离）。 */
export function stripThinkSegments(text: string): string {
  let result = '';
  let cursor = 0;
  let thinking = false;
  const pattern = /<think>|<\/think>/gi;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (!thinking) result += text.slice(cursor, index);
    thinking = match[0].toLowerCase() === '<think>';
    cursor = index + match[0].length;
  }
  if (!thinking) result += text.slice(cursor);
  return result.trim();
}

/** 单一 ```json 围栏块解包；其余形态返回原文。 */
export function unwrapJsonFence(text: string): string {
  const match = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?\s*```\s*$/.exec(text);
  return match === null ? text : match[1]!;
}

/** 从带说明文字的模型回复中提取唯一代码围栏块（优先唯一 json 围栏，多块不猜）。 */
function extractEmbeddedJsonFence(text: string): string | undefined {
  const blocks: Array<{ readonly lang: string; readonly body: string }> = [];
  const pattern = /```([a-zA-Z0-9_-]*)[ \t]*\n([\s\S]*?)\n?[ \t]*```/g;
  for (const match of text.matchAll(pattern)) {
    blocks.push({ lang: (match[1] ?? '').toLowerCase(), body: match[2] ?? '' });
  }
  if (blocks.length === 0) return undefined;
  const jsonBlocks = blocks.filter((b) => b.lang === 'json');
  if (jsonBlocks.length === 1) return jsonBlocks[0]!.body;
  if (jsonBlocks.length > 1) return undefined;
  return blocks.length === 1 ? blocks[0]!.body : undefined;
}

/**
 * 若声明了 schema 且 output.files 除首文件外还声明了 `.md` 文件，返回首个待从 JSON `markdown` 字段派生的 `.md` 文件名。
 */
export function findDerivedMarkdownFile(contract: PackageRunContract): string | undefined {
  if (contract.schema === undefined) return undefined;
  const files = contract.files ?? [];
  if (files.length < 2) return undefined;
  return files.slice(1).find((name) => name.toLowerCase().endsWith('.md'));
}

/** 将包运行声明的 JSON Schema 注入模型输入，明确无文件工具时直接输出符合契约的纯 JSON。 */
export function formatOutputContractInstruction(contract: PackageRunContract): string | undefined {
  if (contract.schema === undefined) return undefined;
  const targetFile = contract.files?.[0] ?? 'report.json';
  const derivedMdFile = findDerivedMarkdownFile(contract);
  const lines = [
    '## Output Contract (REQUIRED)',
    `If no filesystem write tool is available, do NOT try to write to SAGE_OUTPUT_DIR; return ONLY a single valid JSON value matching the JSON Schema below (the platform will materialize your final response into \`${targetFile}\`).`,
  ];
  if (derivedMdFile !== undefined) {
    lines.push(
      `Because the task also declares \`${derivedMdFile}\`, include a non-empty top-level string property \`markdown\` in that JSON object; the platform will materialize its value into \`${derivedMdFile}\` automatically.`
    );
  }
  lines.push(
    'Do NOT include any prose, apology, or commentary before or after the JSON.',
    '```json',
    contract.schema.trim(),
    '```'
  );
  return lines.join('\n');
}

type JsonValue = null | boolean | number | string | JsonValue[] | { readonly [key: string]: JsonValue };

const jsonTypeOf = (value: JsonValue): string => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  return typeof value;
};

/** JSON Schema 核心子集校验：返回违规定义（instance path → 原因）；空数组即通过。 */
export function validateJsonSchemaSubset(value: JsonValue, schema: unknown, path = '$'): string[] {
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [`${path}: schema forbids any value`];
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return [];
  const node = schema as Readonly<Record<string, unknown>>;
  const violations: string[] = [];
  if (typeof node.type === 'string') {
    const actual = jsonTypeOf(value);
    const expected = node.type === 'integer' ? 'number' : node.type;
    if (actual !== expected || (node.type === 'integer' && typeof value === 'number' && !Number.isInteger(value))) {
      violations.push(`${path}: expected ${String(node.type)}, got ${actual}`);
    }
  }
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    if (!node.enum.some((candidate) => JSON.stringify(candidate) === JSON.stringify(value))) {
      violations.push(`${path}: value not in enum`);
    }
  }
  if (node.const !== undefined && JSON.stringify(node.const) !== JSON.stringify(value)) {
    violations.push(`${path}: value does not match const`);
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const properties = typeof node.properties === 'object' && node.properties !== null && !Array.isArray(node.properties)
      ? node.properties as Readonly<Record<string, unknown>>
      : {};
    for (const key of Array.isArray(node.required) ? node.required : []) {
      if (typeof key === 'string' && !(key in value)) violations.push(`${path}: missing required property '${key}'`);
    }
    for (const [key, child] of Object.entries(properties)) {
      if (key in value) violations.push(...validateJsonSchemaSubset((value as Readonly<Record<string, JsonValue>>)[key]!, child, `${path}.${key}`));
    }
  }
  if (Array.isArray(value) && node.items !== undefined) {
    value.forEach((item, index) => { violations.push(...validateJsonSchemaSubset(item, node.items, `${path}[${index}]`)); });
  }
  return violations;
}

/**
 * 强制管线：剥离 →（声明 schema 时）解包 + JSON 解析 + 子集校验。
 * 返回应物化的输出（声明 schema 时为解包后的 JSON 文本；剥离失败解包即空文本为违约）。
 * 任何违约抛 OutputContractViolation（slice 以稳定错误码失败，可重试）。
 */
export function enforceOutputContract(rawOutput: string, contract: PackageRunContract): string {
  if (contract.schema === undefined) return rawOutput;
  const stripped = stripThinkSegments(rawOutput);
  if (stripped.length === 0) throw new OutputContractViolation('output is empty after stripping reasoning segments');
  const unwrapped = unwrapJsonFence(stripped);
  let instance: JsonValue;
  try {
    instance = JSON.parse(unwrapped) as JsonValue;
  } catch {
    const embedded = extractEmbeddedJsonFence(stripped);
    if (embedded === undefined) {
      throw new OutputContractViolation('output is not valid JSON while the task declares an output schema');
    }
    try {
      instance = JSON.parse(embedded) as JsonValue;
    } catch {
      throw new OutputContractViolation('output is not valid JSON while the task declares an output schema');
    }
  }
  let schema: unknown;
  try {
    schema = JSON.parse(contract.schema);
  } catch {
    throw new OutputContractViolation('declared output schema is not valid JSON');
  }
  const violations = validateJsonSchemaSubset(instance, schema);
  if (violations.length > 0) throw new OutputContractViolation(violations.join('; '));
  const derivedMdFile = findDerivedMarkdownFile(contract);
  if (derivedMdFile !== undefined) {
    const markdownValue =
      typeof instance === 'object' && instance !== null && !Array.isArray(instance)
        ? (instance as Readonly<Record<string, JsonValue>>).markdown
        : undefined;
    if (typeof markdownValue !== 'string' || markdownValue.trim().length === 0) {
      throw new OutputContractViolation(
        `missing or invalid top-level string 'markdown' required to materialize '${derivedMdFile}'`
      );
    }
  }
  return JSON.stringify(instance, null, 2);
}

/**
 * 从已通过 `enforceOutputContract` 校验的 JSON 文本中提取派生 `.md` 产物（若契约声明）。
 * 仅用于 Live 无文件写盘路径；不从原 JSON 中删除 `markdown` 字段。
 */
export function extractDerivedMarkdownOutput(
  validatedJson: string,
  contract: PackageRunContract
): { readonly fileName: string; readonly content: string } | undefined {
  const fileName = findDerivedMarkdownFile(contract);
  if (fileName === undefined) return undefined;
  const parsed = JSON.parse(validatedJson) as JsonValue;
  const markdownValue =
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Readonly<Record<string, JsonValue>>).markdown
      : undefined;
  if (typeof markdownValue !== 'string' || markdownValue.trim().length === 0) {
    throw new OutputContractViolation(
      `missing or invalid top-level string 'markdown' required to materialize '${fileName}'`
    );
  }
  return { fileName, content: markdownValue };
}
