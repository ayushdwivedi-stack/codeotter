#!/usr/bin/env node
// Validates the docs/ folder before it is published.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, extname, basename, sep } from 'node:path';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkMdx from 'remark-mdx';
import remarkFrontmatter from 'remark-frontmatter';
import { visit } from 'unist-util-visit';
import { parse as parseYaml } from 'yaml';

const docsDir = process.argv[2] ?? 'docs';

const COMPONENTS = new Set([
  'Callout',
  'Cards',
  'Card',
  'Steps',
  'Step',
  'Tabs',
  'Tab',
  'Accordions',
  'Accordion',
  'Files',
  'Folder',
  'File',
]);
const HTML_TAGS = new Set(['br', 'details', 'summary', 'kbd', 'sub', 'sup']);
const ARRAY_ATTRS = new Set(['items']);
const BLOCKED_ATTRS = new Set(['dangerouslySetInnerHTML', 'style', 'ref', 'srcdoc']);

const FRONTMATTER_KEYS = new Set(['title', 'description', 'icon', 'full']);
const META_KEYS = new Set(['title', 'description', 'pages', 'root', 'icon', 'defaultOpen']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const MAX_IMAGE_BYTES = 1024 * 1024;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const STRING_ARRAY = /^\s*\[\s*(?:(?:'[^'\\]*'|"[^"\\]*")\s*(?:,\s*(?:'[^'\\]*'|"[^"\\]*")\s*)*,?\s*)?\]\s*$/;
const UNSAFE_URL = /^\s*(?:javascript|vbscript|data):/i;

const errors = [];
const fail = (file, msg, node) => {
  const line = node?.position?.start?.line;
  errors.push(`${file}${line ? `:${line}` : ''}  ${msg}`);
};

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const processor = unified().use(remarkParse).use(remarkFrontmatter, ['yaml']).use(remarkMdx);

function checkPage(file, text) {
  let tree;
  try {
    tree = processor.parse(text);
  } catch (err) {
    const line = err.line ?? err.place?.line ?? err.position?.start?.line;
    fail(file, `MDX syntax error: ${err.reason ?? err.message}`, line ? { position: { start: { line } } } : undefined);
    return;
  }

  const fm = tree.children[0]?.type === 'yaml' ? tree.children[0] : null;
  if (!fm) {
    fail(file, 'missing frontmatter (--- title: ... description: ... ---)');
  } else {
    let data;
    try {
      data = parseYaml(fm.value) ?? {};
    } catch (err) {
      fail(file, `invalid frontmatter YAML: ${err.message}`, fm);
      data = {};
    }
    for (const key of ['title', 'description']) {
      if (typeof data[key] !== 'string' || !data[key].trim()) fail(file, `frontmatter needs a "${key}" string`, fm);
    }
    for (const key of Object.keys(data)) {
      if (!FRONTMATTER_KEYS.has(key)) fail(file, `unknown frontmatter key "${key}" (allowed: ${[...FRONTMATTER_KEYS].join(', ')})`, fm);
    }
  }

  visit(tree, (node) => {
    switch (node.type) {
      case 'mdxjsEsm':
        fail(file, 'import/export statements are not allowed; the listed Fumadocs components are available without imports', node);
        break;
      case 'mdxFlowExpression':
      case 'mdxTextExpression':
        fail(file, 'JavaScript {expressions} are not allowed. To show literal braces, put them in `code`', node);
        break;
      case 'mdxJsxFlowElement':
      case 'mdxJsxTextElement': {
        const name = node.name;
        if (name === null) break;
        if (!COMPONENTS.has(name) && !HTML_TAGS.has(name)) {
          fail(
            file,
            `<${name}> is not an allowed component. Allowed: ${[...COMPONENTS, ...HTML_TAGS].join(', ')}. ` +
              'If this is a placeholder like <APP_URL>, wrap it in `backticks`',
            node,
          );
        }
        for (const attr of node.attributes) {
          if (attr.type === 'mdxJsxExpressionAttribute') {
            fail(file, `spread attributes {...} are not allowed on <${name}>`, node);
            continue;
          }
          if (/^on/i.test(attr.name) || BLOCKED_ATTRS.has(attr.name)) {
            fail(file, `attribute "${attr.name}" is not allowed on <${name}>`, node);
          }
          const value = attr.value;
          if (value && typeof value === 'object') {
            if (!(ARRAY_ATTRS.has(attr.name) && STRING_ARRAY.test(value.value))) {
              fail(
                file,
                `attribute ${attr.name}={...} on <${name}> must be a plain string; only items={['A', 'B']} may use an array`,
                node,
              );
            }
          } else if (typeof value === 'string' && /^(href|src)$/i.test(attr.name) && UNSAFE_URL.test(value)) {
            fail(file, `unsafe URL in ${attr.name} on <${name}>`, node);
          }
        }
        break;
      }
      case 'link':
      case 'image':
      case 'definition':
        if (UNSAFE_URL.test(node.url)) fail(file, `unsafe URL "${node.url}"`, node);
        break;
      case 'html':
        fail(file, 'raw HTML is not allowed; use Markdown or an allowed component', node);
        break;
    }
  });
}

function checkMeta(file, text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    fail(file, `invalid JSON: ${err.message}`);
    return;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    fail(file, 'meta.json must be a JSON object');
    return;
  }
  for (const key of Object.keys(data)) {
    if (!META_KEYS.has(key)) fail(file, `unknown meta.json key "${key}" (allowed: ${[...META_KEYS].join(', ')})`);
  }
  if ('pages' in data && !(Array.isArray(data.pages) && data.pages.every((p) => typeof p === 'string'))) {
    fail(file, '"pages" must be an array of strings');
  }
}

let files;
try {
  files = walk(docsDir);
} catch {
  console.error(`No ${docsDir}/ folder found.`);
  process.exit(1);
}

for (const full of files) {
  const file = relative('.', full).split(sep).join('/');
  const rel = relative(docsDir, full).split(sep).join('/');
  const ext = extname(full).toLowerCase();
  const stem = basename(full, extname(full));

  if (rel === 'README.md') continue;

  if (rel.startsWith('images/')) {
    if (!IMAGE_EXTS.has(ext)) fail(file, `images must be ${[...IMAGE_EXTS].join(', ')} (SVG is not accepted)`);
    else if (statSync(full).size > MAX_IMAGE_BYTES) fail(file, 'image is larger than 1 MB; compress it first');
    continue;
  }
  if (basename(full) === 'meta.json') {
    checkMeta(file, readFileSync(full, 'utf8'));
    continue;
  }
  if (ext === '.md' || ext === '.mdx') {
    if (!SLUG.test(stem)) fail(file, 'file names must be lowercase-kebab-case (they become the page URL)');
    checkPage(file, readFileSync(full, 'utf8'));
    continue;
  }
  fail(file, 'only .md, .mdx, meta.json and images/ are allowed in docs/');
}

if (errors.length) {
  console.error(`docs check failed with ${errors.length} problem(s):\n`);
  for (const e of errors) console.error(`  ${e}`);
  console.error('\nSee docs/README.md for what is allowed.');
  process.exit(1);
}
console.log(`docs check passed (${files.length} files).`);
