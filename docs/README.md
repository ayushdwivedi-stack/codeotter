# CodeOtter documentation

**Everything in this folder is published to [docs.codeotter.io](https://docs.codeotter.io/docs).**
When a pull request that changes `docs/` is merged into `main`, the site rebuilds automatically, usually within a
few minutes. This README is the only file here that is not published.

Pull requests are welcome, from typo fixes to new guides. Every page on the site has an **Edit on GitHub** link that
opens its source file here.

## What goes where

| Path | What it is | URL |
| --- | --- | --- |
| `docs/<slug>.mdx` | One page | `docs.codeotter.io/docs/<slug>` |
| `docs/index.mdx` | The docs home page | `docs.codeotter.io/docs` |
| `docs/meta.json` | Sidebar order and section headings | |
| `docs/images/<name>.png` | Images, referenced as `/images/<name>.png` | |

Only `.mdx`/`.md` pages, `meta.json` and files in `images/` are accepted. The **validate-docs** workflow rejects
anything else.

## Page format (Fumadocs MDX)

The site is built with [Fumadocs](https://fumadocs.dev). Pages are MDX: Markdown plus a fixed set of Fumadocs
components. Every page starts with frontmatter:

```mdx
---
title: Docker quickstart
description: One-click VPS install, Compose file and automatic updates.
---

Intro paragraph. The title is rendered for you, so don't repeat it as a `#` heading.

## First section
```

Frontmatter keys: `title` (required), `description` (required, also used for search results and SEO), and
optionally `icon` and `full`.

File names are lowercase-kebab-case, because they become the URL. **Don't rename existing pages**: other sites
link to them and `codeotter.io/docs/*` redirects by slug.

### Adding a page to the sidebar

Add the file name without the extension to `pages` in `meta.json`, under the right section:

```json
{
  "pages": ["---Git providers---", "forgejo", "gitea", "your-new-page"]
}
```

`"---Name---"` entries are section headings. A page that is not listed in `meta.json` is still published at its URL,
but it does not appear in the sidebar.

### Links and images

- Link to other pages with `/docs/<slug>`, e.g. `[Docker quickstart](/docs/docker-quickstart)`.
- Put images in `docs/images/` and reference them as `![Alt text](/images/name.png)`. PNG, JPG, GIF or WebP,
  1 MB at most, and always with alt text. SVG is not accepted.

## Fumadocs components you can use

Use these without importing them. Their full options are in the
[Fumadocs UI docs](https://fumadocs.dev/docs/ui/components).

**Callout:** a note, tip or warning. `type` is `info` (default), `warn`, `error` or `success`.

```mdx
<Callout type="warn" title="This runs the pull request's code">
  Only enable this for repositories you trust.
</Callout>
```

**Steps / Step:** numbered setup steps.

```mdx
<Steps>
<Step>
### Install
Run `npx codeotter`.
</Step>
<Step>
### Configure
Set `LLM_MODEL`.
</Step>
</Steps>
```

**Tabs / Tab:** alternatives such as package managers or platforms. `items` must be a list of plain strings,
and each `Tab` `value` must match one of them.

```mdx
<Tabs items={['Hosted model', 'Local model (Ollama)']}>
<Tab value="Hosted model">...</Tab>
<Tab value="Local model (Ollama)">...</Tab>
</Tabs>
```

**Cards / Card:** a grid of links.

```mdx
<Cards>
  <Card title="Quickstart" href="/docs/quickstart" description="Review your first diff." />
</Cards>
```

**Accordions / Accordion:** collapsible questions and answers.

```mdx
<Accordions>
  <Accordion title="Does CodeOtter send my code anywhere?">Only to the model you configure.</Accordion>
</Accordions>
```

**Files / Folder / File:** a file tree.

```mdx
<Files>
  <Folder name="core" defaultOpen>
    <File name="server.ts" />
  </Folder>
</Files>
```

You can also use these HTML tags: `<br>`, `<details>`, `<summary>`, `<kbd>`, `<sub>`, `<sup>`. Code blocks
(three backticks with a language) and tables are plain Markdown.

## What is not allowed

These pages are built on our servers, so the check blocks anything that could run code:

- `import` or `export` lines.
- JavaScript expressions in braces, such as `{1 + 1}` or `title={someVariable}`. Attribute values are plain
  strings. The only exception is `items={['A', 'B']}` on `Tabs`.
- Components other than the ones listed above, including `<script>`, `<iframe>` and `<style>`.
- Event handlers (`onClick=...`), `style`, spread attributes (`{...props}`) and `javascript:` links.

**Placeholders in angle brackets need backticks.** MDX reads a bare `<APP_URL>` as a component and fails. Write
`` `<APP_URL>` `` instead. For a literal `{` or `}` in text, use backticks or escape it as `\{`.

## Checking your change

The **validate-docs** workflow runs on every pull request that touches `docs/` and lists every problem with its line
number. To run it locally (Node 22+):

```bash
npm ci --prefix .github/scripts/docs-check
node .github/scripts/docs-check/check-docs.mjs docs
```

## Style

- Write for someone installing or running CodeOtter: short sentences, concrete commands, real values.
- Document what ships today. Planned work belongs on [the GitHub project](https://github.com/users/dharmeshgurnani/projects/4).
- When a code change alters behaviour, update the docs in the same pull request.
