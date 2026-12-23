import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = new URL('..', import.meta.url).pathname;
const workspaceRoots = ['packages', 'apps', 'examples'];
const ignoredDirectories = new Set(['node_modules', 'dist', 'dist-types', '.evidence', '.git']);
const testFilePattern = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

const vitestFlagsWithValue = new Set([
  '--config',
  '-c',
  '--root',
  '-r',
  '--dir',
  '--exclude',
  '--environment',
  '--reporter',
  '--outputFile',
  '--project',
  '--pool',
  '--testTimeout',
  '--hookTimeout',
  '--maxConcurrency',
  '--maxWorkers',
  '--minWorkers',
  '--shard',
  '--mode',
  '-t',
  '--testNamePattern',
]);

async function walkTestFiles(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (ignoredDirectories.has(entry.name)) continue;
      files.push(...(await walkTestFiles(fullPath)));
    } else if (testFilePattern.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

function tokenizeCommand(command) {
  const tokens = [];
  const pattern = /'([^']*)'|"([^"]*)"|(\S+)/g;
  for (const match of command.matchAll(pattern)) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

function splitShellSegments(command) {
  return command
    .split(/(?:&&|\|\||;)/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function extractReferencedSubScript(segment) {
  const match = segment.match(/^(?:corepack\s+)?(?:pnpm|npm)\s+(?:run\s+)?(test:[\w:-]+)(?:\s|$)/);
  return match ? match[1] : undefined;
}

function inspectVitestSegment(segment) {
  const tokens = tokenizeCommand(segment);
  const vitestIndex = tokens.findIndex((token) => token === 'vitest' || token.endsWith('/vitest'));
  if (vitestIndex === -1) return { isVitest: false, hardcodedFiles: [], excludesDist: false, scopedDirs: [] };

  const excludes = [];
  const positional = [];
  let skipNext = false;

  for (let i = vitestIndex + 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token === '--exclude') {
      if (i + 1 < tokens.length) {
        excludes.push(tokens[i + 1]);
        skipNext = true;
      }
      continue;
    }
    if (token.startsWith('--exclude=')) {
      excludes.push(token.slice('--exclude='.length));
      continue;
    }
    if (token.startsWith('-')) {
      if (!token.includes('=') && vitestFlagsWithValue.has(token)) {
        skipNext = true;
      }
      continue;
    }
    if (positional.length === 0 && (token === 'run' || token === 'watch' || token === 'related' || token === 'list')) {
      continue;
    }
    positional.push(token);
  }

  const hardcodedFiles = positional.filter(
    (arg) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(arg) || /\*(?:\.[cm]?[jt]sx?)?$/.test(arg),
  );
  const scopedDirs = positional.filter((arg) => !hardcodedFiles.includes(arg));
  const excludesDist = excludes.some((pattern) => /(?:^|\/)dist(?:\/|\*\*|$)/.test(pattern));

  return { isVitest: true, hardcodedFiles, excludesDist, scopedDirs };
}

export function findWorkspaceTestScriptViolations({ workspacePackageDir, packageJson, testFiles }) {
  if (testFiles.length === 0) return [];

  const scripts = packageJson?.scripts ?? {};
  const testScript = typeof scripts.test === 'string' ? scripts.test.trim() : '';
  if (!testScript) {
    return [`${workspacePackageDir}: missing scripts.test (found ${testFiles.length} test file(s))`];
  }

  const failures = [];
  const visited = new Set(['test']);
  const queue = [{ name: 'test', command: testScript }];
  let invokedVitest = false;

  while (queue.length > 0) {
    const current = queue.shift();
    for (const segment of splitShellSegments(current.command)) {
      const subScript = extractReferencedSubScript(segment);
      if (subScript) {
        if (!visited.has(subScript)) {
          visited.add(subScript);
          const subCommand = typeof scripts[subScript] === 'string' ? scripts[subScript].trim() : '';
          if (!subCommand) {
            failures.push(`${workspacePackageDir}: scripts.${current.name} references missing scripts.${subScript}`);
          } else {
            queue.push({ name: subScript, command: subCommand });
          }
        }
        continue;
      }

      const result = inspectVitestSegment(segment);
      if (!result.isVitest) continue;
      invokedVitest = true;

      if (result.hardcodedFiles.length > 0) {
        failures.push(
          `${workspacePackageDir}: scripts.${current.name} hardcodes test file filter(s): ${result.hardcodedFiles.join(', ')}`,
        );
      }
      if (result.scopedDirs.length === 0 && !result.excludesDist) {
        failures.push(
          `${workspacePackageDir}: scripts.${current.name} must exclude dist artifacts (e.g. --exclude '**/dist/**' --exclude '**/dist-types/**') or scope vitest to src`,
        );
      }
    }
  }

  if (!invokedVitest) {
    failures.push(`${workspacePackageDir}: scripts.test must invoke vitest to execute discovered test files`);
  }

  return failures;
}

export async function checkWorkspaceTestScripts({ workspaceRoot = root } = {}) {
  const failures = [];
  for (const group of workspaceRoots) {
    const groupDir = join(workspaceRoot, group);
    let entries;
    try {
      entries = await readdir(groupDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const packageDir = join(groupDir, entry.name);
      const manifestPath = join(packageDir, 'package.json');
      let rawManifest;
      try {
        rawManifest = await readFile(manifestPath, 'utf8');
      } catch {
        continue;
      }
      const packageJson = JSON.parse(rawManifest);
      const testFiles = (await walkTestFiles(packageDir)).map((file) =>
        relative(packageDir, file).replaceAll('\\', '/'),
      );
      const workspacePackageDir = `${group}/${entry.name}`;
      failures.push(
        ...findWorkspaceTestScriptViolations({
          workspacePackageDir,
          packageJson,
          testFiles,
        }),
      );
    }
  }
  return failures;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const failures = await checkWorkspaceTestScripts();
  if (failures.length > 0) {
    console.error(`Workspace test script violations:\n${failures.map((failure) => `- ${failure}`).join('\n')}`);
    process.exit(1);
  }
  console.log('Workspace test scripts: OK');
}
