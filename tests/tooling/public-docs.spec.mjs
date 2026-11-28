import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { marked } from 'marked';
import GithubSlugger from 'github-slugger';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '../..');
function collectMarkdown(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return collectMarkdown(path);
    return entry.isFile() && entry.name.toLowerCase().endsWith('.md') ? [relative(root, path).split(sep).join('/')] : [];
  });
}
const publicDocs = [...new Set([
  'README.md', 'README.zh-CN.md', 'tests/e2e/README.md',
  ...collectMarkdown(resolve(root, 'docs')),
  ...collectMarkdown(resolve(root, 'examples')),
  ...collectMarkdown(resolve(root, 'tests/e2e')),
])];

// 这是针对已知项目标记与常见凭据格式的补充门禁，不是全面的秘密扫描器。
const forbiddenPublicMarkers = [
  ['internal materials', /内部资料/i],
  ['synthetic company marker', /\bCOMPANY_SOURCE_MARKER\b/i],
  ['user home project path', /\/home\/[^/\s]+\/project\//i],
  ['Windows user project path', /\b[A-Z]:\\(?:Users|home)\\[^\\/\s]+\\(?:project|work|workspace)\\/i],
  ['WSL UNC path', /\\\\wsl(?:\.localhost|\$)\\[^\s)]+/i],
  ['synthetic project marker', /\bINTERNAL_PROJECT_MARKER\b/i],
  ['internal hostname suffix', /\b[a-z0-9.-]+\.(?:internal|corp)\b/i],
];
const credentialFormats = [
  ['GitHub classic token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/i],
  ['GitHub fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{20,}\b/i],
  ['AWS access key ID', /\bAKIA[0-9A-Z]{16}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['PEM private key header', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
];

function findPublicDocPolicyViolations(text) {
  return [
    ...forbiddenPublicMarkers.filter(([, pattern]) => pattern.test(text)).map(([name]) => `private marker: ${name}`),
    ...credentialFormats.filter(([, pattern]) => pattern.test(text)).map(([name]) => `credential format: ${name}`),
  ];
}

function extractMarkdownLinkTargets(text) {
  const links = [];
  const visit = tokens => {
    for (const token of tokens ?? []) {
      if (token.type === 'link' || token.type === 'image') links.push(token.href);
      visit(token.tokens);
    }
  };
  visit(marked.lexer(text));
  return links;
}

function parseCanonicalOpenApiSource(text) {
  const source = ts.createSourceFile('api-contract.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    const declaration = statement.declarationList.declarations.find(item => ts.isIdentifier(item.name) && item.name.text === 'tenantApiOpenApi');
    if (!declaration?.initializer) continue;
    const initializer = ts.isAsExpression(declaration.initializer) ? declaration.initializer.expression : declaration.initializer;
    if (!ts.isObjectLiteralExpression(initializer)) throw new Error('CANONICAL_OPENAPI_SOURCE_SHAPE_INVALID');
    return JSON.parse(initializer.getText(source));
  }
  throw new Error('CANONICAL_OPENAPI_EXPORT_NOT_FOUND');
}

function readCanonicalOpenApi() {
  const source = readFileSync(resolve(root, 'packages/tenant-contracts/src/api-contract.ts'), 'utf8');
  return parseCanonicalOpenApiSource(source);
}

function resolveRepositoryDocTarget(root, file, target) {
  const path = decodeURIComponent(target.split(/[?#]/, 1)[0]);
  if (!path) return file;
  const resolvedTarget = resolve(dirname(file), path);
  const fromRoot = relative(root, resolvedTarget);
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) return undefined;
  return resolvedTarget;
}

function collectHeadingText(tokens) {
  return (tokens ?? []).map(token => {
    if (token.type === 'html') return '';
    if (Array.isArray(token.tokens)) return collectHeadingText(token.tokens);
    return token.text ?? '';
  }).join('').replace(/<[^>]*>/g, '');
}

function collectMarkdownAnchors(content) {
  const anchors = new Set();
  const slugger = new GithubSlugger();
  const visit = tokens => {
    for (const token of tokens ?? []) {
      if (token.type === 'heading') anchors.add(slugger.slug(collectHeadingText(token.tokens)));
      if (token.type === 'html') {
        for (const match of token.raw.matchAll(/<(?:a|h[1-6])\b[^>]*\b(?:id|name)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) {
          anchors.add(match[1] ?? match[2] ?? match[3]);
        }
      }
      visit(token.tokens);
    }
  };
  visit(marked.lexer(content));
  return anchors;
}

function findMissingRepositoryLinks(root, relativeFile, content) {
  const file = resolve(root, relativeFile);
  const missing = [];
  for (const target of extractMarkdownLinkTargets(content)) {
    if (/^(?:https?:|mailto:|\/\/)/i.test(target)) continue;
    try {
      const hashIndex = target.indexOf('#');
      const fragment = hashIndex < 0 ? '' : decodeURIComponent(target.slice(hashIndex + 1));
      const targetPath = hashIndex < 0 ? target : target.slice(0, hashIndex);
      const resolvedTarget = resolveRepositoryDocTarget(root, file, targetPath);
      if (!resolvedTarget || !existsSync(resolvedTarget)) {
        missing.push(`${relativeFile} -> ${target}`);
      } else if (hashIndex >= 0 && fragment && !collectMarkdownAnchors(readFileSync(resolvedTarget, 'utf8')).has(fragment)) {
        missing.push(`${relativeFile} -> ${target}`);
      }
    } catch {
      missing.push(`${relativeFile} -> ${target}`);
    }
  }
  return missing;
}

test('public documentation local links resolve inside the repository', () => {
  const missing = [];
  for (const relativeFile of publicDocs) {
    missing.push(...findMissingRepositoryLinks(root, relativeFile, readFileSync(resolve(root, relativeFile), 'utf8')));
  }
  assert.deepEqual(missing, []);
});

test('canonical OpenAPI loader selects the named export rather than file delimiters', () => {
  const source = 'const unrelated = {}; export const tenantApiOpenApi = {"openapi":"3.1.0"} as const; const suffix = "} as const;";';
  assert.deepEqual(parseCanonicalOpenApiSource(source), { openapi: '3.1.0' });
});

test('public documentation local links reject fragments absent from the target headings', () => {
  assert.deepEqual(findMissingRepositoryLinks(root, 'docs/index.md', '[missing](api-reference.md#heading-that-does-not-exist)'), [
    'docs/index.md -> api-reference.md#heading-that-does-not-exist',
  ]);
  const anchors = collectMarkdownAnchors('## Existing **heading**\n\n## Same\n\n## Same\n\n<a id="explicit-anchor"></a>');
  assert.ok(anchors.has('existing-heading'));
  assert.ok(anchors.has('same'));
  assert.ok(anchors.has('same-1'));
  assert.ok(anchors.has('explicit-anchor'));
  assert.deepEqual(findMissingRepositoryLinks(root, 'docs/index.md', '[valid](api-reference.md#updates-and-pagination)'), []);
  assert.deepEqual(findMissingRepositoryLinks(root, 'docs/index.md', '[query only](api-reference.md?view=full)'), []);
  assert.deepEqual(findMissingRepositoryLinks(root, 'docs/index.md', '[query and fragment](api-reference.md?view=full#updates-and-pagination)'), []);
  assert.deepEqual(findMissingRepositoryLinks(root, 'docs/index.md', '[bad queried fragment](api-reference.md?view=full#missing)'), [
    'docs/index.md -> api-reference.md?view=full#missing',
  ]);
  assert.deepEqual(findMissingRepositoryLinks(root, 'docs/index.md', '[same page](#start-here)'), []);
});

test('public link extraction handles images, reference links, titles, and nested destination parentheses', () => {
  assert.deepEqual(extractMarkdownLinkTargets(`
[single quote](one.md 'title')
[nested](path/file_(two).md)
![image](image.svg)
[reference][local-ref]

[local-ref]: ref.md "title"
\`\`\`md
[code](ignored.md)
\`\`\`
`), ['one.md', 'path/file_(two).md', 'image.svg', 'ref.md']);
});

test('public documentation link validator rejects absolute and repository-escaping targets', () => {
  const file = resolve(root, 'docs/example.md');
  assert.equal(resolveRepositoryDocTarget(root, file, '/etc/passwd'), undefined);
  assert.equal(resolveRepositoryDocTarget(root, file, '../../../etc/passwd'), undefined);
});

test('public documentation contains none of the selected private markers or common credential formats', () => {
  const findings = publicDocs.flatMap(relativeFile => {
    const text = readFileSync(resolve(root, relativeFile), 'utf8');
    return findPublicDocPolicyViolations(text).map(finding => `${relativeFile}: ${finding}`);
  });
  assert.deepEqual(findings, []);
});

test('root READMEs describe reproducible checks without stale unversioned pass claims', () => {
  const english = readFileSync(resolve(root, 'README.md'), 'utf8');
  const chinese = readFileSync(resolve(root, 'README.zh-CN.md'), 'utf8');

  assert.match(english, /Run `npm run gate` against the exact checkout you plan to use\. It runs the foundation checks, HTTP and workflow suites, browser tests against a disposable Nest\/PostgreSQL host, and the AI integration suite\./);
  assert.match(chinese, /请在准备使用的确切代码版本上运行 `npm run gate`。该命令会运行基础门禁、HTTP 和 workflow 测试、一次性 Nest\/PostgreSQL 宿主的浏览器测试，以及 AI 集成测试。/);
  assert.doesNotMatch(english, /On 2026-11-28, `npm run gate` passed/);
  assert.doesNotMatch(chinese, /2026-11-28，`npm run gate`通过/);
  assert.doesNotMatch(english, /final manual review of the current diff is in progress/i);
  assert.doesNotMatch(chinese, /当前代码差异仍在进行最终人工复核/);
});

test('public documentation policy detects representative secret and private-path formats', () => {
  const samples = [
    ['classic token', `ghp_${'x'.repeat(20)}`],
    ['fine-grained token', `github_pat_${'x'.repeat(24)}`],
    ['AWS key ID', `AKIA${'A'.repeat(16)}`],
    ['Google API key', `AIza${'A'.repeat(35)}`],
    ['Slack token', `xoxb-${'x'.repeat(20)}`],
    ['private key header', ['-----BEGIN ', 'PRIVATE KEY-----'].join('')],
    ['synthetic company marker', 'COMPANY_SOURCE_MARKER'],
    ['user home path', '/home/alex/project/private-repo'],
    ['generic project marker', 'INTERNAL_PROJECT_MARKER'],
    ['Windows home path', String.raw`C:\Users\testuser\work\private-repo`],
    ['WSL UNC path', String.raw`\\wsl$\Distro\home\user\project\private-repo`],
    ['internal host', 'tenant-db.internal'],
  ];
  for (const [label, sample] of samples) {
    assert.notDeepEqual(findPublicDocPolicyViolations(sample), [], `expected policy to detect ${label}`);
  }
  assert.deepEqual(findPublicDocPolicyViolations('provider-alpha is an unrelated service name'), []);
});

test('API reference links stable sections to the machine-readable contract', () => {
  const text = readFileSync(resolve(root, 'docs/api-reference.md'), 'utf8');
  for (const heading of [
    '## Updates and pagination',
    '## Accepted jobs',
    '## Provisioning provider retries',
    '## Secrets and resolved configuration',
    '## Tenant moves and published routes',
  ]) assert.ok(text.includes(heading), `missing API reference section: ${heading}`);
  assert.ok(text.includes('same `operationKey` and pinned `migrationPolicyId`'));
  assert.ok(text.includes('must not start a duplicate migration'));
  assert.ok(text.includes('An uncertain `ADOPT` remains blocked without an automatic provider replay'));
  assert.ok(text.includes('../packages/tenant-contracts/src/api-contract.ts'));

  const api = readCanonicalOpenApi();
  const schemas = api.components.schemas;
  const operations = Object.values(api.paths).flatMap(methods => Object.values(methods));
  assert.ok(operations.some(operation => operation.parameters?.some(parameter => parameter.name === 'Idempotency-Key')));
  assert.ok(Object.values(schemas).some(schema => Object.hasOwn(schema.properties ?? {}, 'nextCursor')));
  assert.ok(operations.some(operation => Object.hasOwn(operation.responses ?? {}, '202')));
  assert.equal(schemas.ResolvedConfig.properties.secretConfigured.type, 'boolean');
  assert.equal(Object.hasOwn(schemas.ResolvedConfig.properties, 'secretRef'), false);
  assert.ok(Object.hasOwn(schemas.MovePreview.properties, 'configurationChanges'));
  assert.ok(Object.hasOwn(schemas.MovePreview.properties, 'administratorChanges'));
  assert.deepEqual(schemas.ModuleRoute.properties.matchedRule.enum, ['EXACT', 'TENANT_DEFAULT', 'MODULE_DEFAULT']);
});

test('AI integration guide marks the host security boundary outside the canonical API', () => {
  const text = readFileSync(resolve(root, 'docs/ai-agent-integration.md'), 'utf8');
  assert.match(text, /^## Keep the host's security decisions in the host$/m);
  const paths = Object.keys(readCanonicalOpenApi().paths);
  assert.equal(paths.some(path => /bootstrap/i.test(path)), false, 'host bootstrap must stay outside the canonical HTTP contract');
});

test('Nest PostgreSQL example documents the restricted data-role and PUBLIC privilege contract', () => {
  for (const file of ['examples/nest-postgres/README.md', 'examples/nest-postgres/README.zh-CN.md']) {
    const text = readFileSync(resolve(root, file), 'utf8');
    assert.match(text, /REVOKE ALL PRIVILEGES ON DATABASE tenant_data FROM PUBLIC/);
    assert.match(text, /GRANT CONNECT ON DATABASE tenant_data TO example_runtime/);
    assert.match(text, /REVOKE ALL ON SCHEMA public FROM PUBLIC/);
    assert.match(text, /SUPERUSER[\s\S]*?BYPASSRLS[\s\S]*?CREATEDB[\s\S]*?CREATEROLE/);
    assert.match(text, /SECURITY DEFINER/);
    assert.match(text, /separate from the control database|与控制库分开/);
  }
});

test('public status documents bounded independent template validation without generalizing to arbitrary apps', () => {
  for (const file of ['README.md', 'README.zh-CN.md', 'examples/nest-postgres/README.md', 'examples/nest-postgres/README.zh-CN.md']) {
    const text = readFileSync(resolve(root, file), 'utf8');
    assert.doesNotMatch(text, /clean-host integration has not yet been validated|本次改动的命令和结果尚未验证/);
  }
  assert.match(readFileSync(resolve(root, 'README.md'), 'utf8'), /separate blank-host checks described in the example guide cover that documented template path; they do not establish compatibility with arbitrary applications/i);
  assert.match(readFileSync(resolve(root, 'README.zh-CN.md'), 'utf8'), /示例指南中记录的空白宿主检查只覆盖文档所述的模板接入路径，不能据此推断任意应用都已兼容/);
  assert.match(readFileSync(resolve(root, 'examples/nest-postgres/README.md'), 'utf8'), /The repository example integration passed for this change set/);
  assert.match(readFileSync(resolve(root, 'examples/nest-postgres/README.zh-CN.md'), 'utf8'), /仓库示例集成已通过本次变更的验证/);
});
