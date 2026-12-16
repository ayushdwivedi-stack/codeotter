<div align="center">

<img src="assets/banners/hero-score-card.png" alt="CodeOtter AI Code Review" width="520" />

# 🦦 CodeOtter

### Self-hosted AI code review that scores every pull request.

**6 scores from 0 to 100 · 9 yes/no merge gates · local models or bring your own keys · $0 per seat**

<p>
  <a href="#-deploy-in-one-click"><strong>Deploy</strong></a> &middot;
  <a href="https://codeotter.io?utm_source=github&utm_medium=readme"><strong>Website</strong></a> &middot;
  <a href="https://docs.codeotter.io/docs?utm_source=github&utm_medium=readme"><strong>Docs</strong></a> &middot;
  <a href="#-features"><strong>Features</strong></a> &middot;
  <a href="#-why-codeotter"><strong>Why CodeOtter</strong></a> &middot;
  <a href="#-sponsors"><strong>Sponsors</strong></a>
</p>

<p>
  <a href="https://github.com/dharmeshgurnani/CodeOtter"><img src="https://img.shields.io/github/stars/dharmeshgurnani/CodeOtter?style=social" alt="GitHub Stars" /></a>
  <a href="https://www.npmjs.com/package/codeotter"><img src="https://img.shields.io/npm/v/codeotter?color=c2410c" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/codeotter"><img src="https://img.shields.io/npm/dw/codeotter?color=c2410c" alt="npm downloads per week" /></a>
  <a href="https://github.com/dharmeshgurnani/CodeOtter/actions/workflows/ci.yml"><img src="https://github.com/dharmeshgurnani/CodeOtter/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-c2410c.svg" alt="AGPL-3.0" /></a>
  <a href="https://www.bestpractices.dev/projects/16972"><img src="https://www.bestpractices.dev/projects/16972/badge" alt="OpenSSF Best Practices" /></a>
  <a href="https://docs.codeotter.io/docs/security?utm_source=github&utm_medium=readme"><img src="https://img.shields.io/badge/Privacy-Zero_Telemetry-15803d.svg" alt="Zero Telemetry" /></a>
  <a href="https://docs.codeotter.io/docs/local-gguf-sidecar?utm_source=github&utm_medium=readme"><img src="https://img.shields.io/badge/Models-Local_GGUF_%7C_BYOK-b45309.svg" alt="Local or BYOK" /></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node-%3E%3D22-111111.svg" alt="Node Version" /></a>
</p>

<p>
  <a href="assets/videos/codeotter-cinematic-film-silent.mp4"><picture><source srcset="assets/videos/hero-showcase.gif" type="image/gif"><img src="assets/videos/hero-showcase.jpg" alt="CodeOtter review dashboard" width="960" /></picture></a>
</p>

**⭐ Star the repo to follow releases.** New git providers, local models and review features ship every few weeks.

</div>

---

## ⚡ Run it from npm

No clone and no build. Needs Node 22.18 or later. The npm package is the CLI, the terminal UI and the MCP server; the web app runs from a clone or Docker (below).

```bash
npx -y codeotter --version
```

In a git repository, review your unstaged changes (`--staged` for staged ones, `--base main` for the commits on your branch). A fresh install has no model, so name one on the first run:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
npx -y codeotter review --provider anthropic --model claude-sonnet-5-5

# or a local model, no key
ollama pull qwen2.5-coder
npx -y codeotter review --provider ollama
```

Use it from Claude Code, Cursor or any MCP client that reads `mcpServers` JSON:

```json
{ "mcpServers": { "codeotter": { "command": "npx", "args": ["-y", "codeotter", "mcp"] } } }
```

Codex: `codex mcp add codeotter -- npx -y codeotter mcp`. The MCP tools read their model from `~/.codeotter/.env` (`LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`). Details: [Quickstart](https://docs.codeotter.io/docs/quickstart?utm_source=github&utm_medium=readme), [CLI](https://docs.codeotter.io/docs/cli?utm_source=github&utm_medium=readme), [MCP](https://docs.codeotter.io/docs/mcp?utm_source=github&utm_medium=readme).

CodeOtter's MCP server is also listed on [Glama](https://glama.ai/mcp/servers/dharmeshgurnani/codeotter), a directory of MCP servers. The badge shows the rating Glama gives it:

[![dharmeshgurnani/codeotter MCP server](https://glama.ai/mcp/servers/dharmeshgurnani/codeotter/badges/score.svg)](https://glama.ai/mcp/servers/dharmeshgurnani/codeotter)

---

## 🔍 GitHub Action

There are two actions. A repository needs at most one:

| Your situation | Use |
|---|---|
| A model key (or Ollama) and no CodeOtter server | The **standalone action**, `dharmeshgurnani/CodeOtter`, below |
| A CodeOtter server without a GitHub webhook, reachable from the runner, where reviews should start at once | The **server action**, [`dharmeshgurnani/codeotter-action`](https://github.com/dharmeshgurnani/codeotter-action) |
| A CodeOtter server with a GitHub App webhook, or where its 2-minute poll is soon enough | Neither: the server already reviews each pull request |

Full comparison: [GitHub Actions](https://docs.codeotter.io/docs/github-action?utm_source=github&utm_medium=readme).

### Standalone action

Review each pull request with your own model key. The action runs `npx codeotter pr <number> --post-comment` on the runner and keeps one scorecard comment on the pull request, updated on every push. Add `.github/workflows/codeotter-review.yml`:

```yaml
name: CodeOtter review
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
permissions:
  contents: read
  pull-requests: write
concurrency:
  group: codeotter-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  review:
    if: ${{ !github.event.pull_request.draft }}
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v7   # lets the review read AGENTS.md / CLAUDE.md and the repo
      - uses: dharmeshgurnani/CodeOtter@v0.13.0
        with:
          provider: anthropic
          api-key: ${{ secrets.ANTHROPIC_API_KEY }}
```

Then add the key as a repository secret named `ANTHROPIC_API_KEY` (Settings → Secrets and variables → Actions).

| Input | Default | What it does |
|---|---|---|
| `provider` | required | `anthropic`, `openai`, `gemini`, `openrouter`, `groq`, `deepseek`, `minimax` or `ollama` |
| `api-key` | empty | The provider's key, from a secret. It reaches the CLI only as the provider's environment variable. Not used with `ollama`. |
| `model` | the provider's default | Model id |
| `base-url` | the provider's default | An OpenAI-compatible endpoint or an Ollama server |
| `fail-on-gate` | `false` | `true` fails the step when the Quality score is below `min-score`. The comment is posted first. |
| `min-score` | `60` | Lowest passing Quality score, 0 to 100 |
| `version` | this action's version | The `codeotter` npm version to run |
| `github-token` | `github.token` | Reads the pull request and writes the comment. Needs `pull-requests: write`. |

- Pull requests from forks and Dependabot get no secrets. Then the action writes a notice, skips the review and the check stays green.
- It runs on `pull_request` events only. Other events fail the step with one line.
- With `provider: ollama` there is no key: start an Ollama server in an earlier step or set `base-url`. The [self-test workflow](.github/workflows/action-self-test.yml) shows one way. Each model call must answer within 5 minutes. On the runner's CPU that fits only a small diff, so for bigger pull requests use a hosted provider or an Ollama server with a GPU.
- It needs Node 22.18 or later. When the runner has an older Node, the action installs Node 22.

**What leaves the runner.** The pull request's diff, title and description, and the repository's `AGENTS.md` / `CLAUDE.md`, go to the provider you choose. With an Ollama server on the runner, they stay on the runner. No telemetry. The action's network calls are the npm registry (to install `codeotter`), the GitHub API (to read the pull request and its diff, and to read and write the scorecard comment), your model provider and, only when the runner's Node is older than 22.18, the Node download by `actions/setup-node`.

---

## 🚀 Deploy in one click

<p>
  <a href="https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fdharmeshgurnani%2FCodeOtter%2Fmain%2Fbin%2Fdeploy%2Fazure.json"><img src="https://aka.ms/deploytoazurebutton" alt="Deploy to Azure" height="32" /></a>
  &nbsp;
  <a href="https://render.com/deploy?repo=https://github.com/dharmeshgurnani/CodeOtter"><img src="https://render.com/images/deploy-to-render-button.svg" alt="Deploy to Render" height="32" /></a>
  &nbsp;
  <a href="https://railway.com/deploy/codeotter"><img src="https://railway.com/button.svg" alt="Deploy on Railway" height="32" /></a>
</p>

Any Linux server (Docker). The installer needs root; in a root shell without sudo, end the line with `| bash` instead:

```bash
curl -fsSL https://raw.githubusercontent.com/dharmeshgurnani/CodeOtter/main/bin/install.sh | sudo bash
```

Local (Node 22.18+ and pnpm; for GitHub repositories, `gh auth status`):

```bash
git clone https://github.com/dharmeshgurnani/CodeOtter.git
cd CodeOtter
pnpm install
pnpm dev      # http://localhost:3000 (or pnpm build && pnpm start for production on :4747)
```

Full guides: **[Quickstart](https://docs.codeotter.io/docs/quickstart?utm_source=github&utm_medium=readme)** · **[Docker quickstart](https://docs.codeotter.io/docs/docker-quickstart?utm_source=github&utm_medium=readme)**.

---

## 🦦 Why CodeOtter

| | Typical hosted AI reviewer | **CodeOtter** |
| :--- | :--- | :--- |
| Price | $24–$30 per developer per month | **$0, free to self-host** |
| Where your code goes | Vendor cloud | **Your server; never leaves it with local models** |
| Air-gapped / offline | No | **Yes, once the runtimes and models are on disk: llama.cpp, ggmlc and CodeT5 sidecars** |
| Models | Vendor's choice | **Claude, OpenAI, MiniMax, OpenRouter or any local GGUF** |
| Scores | Prose opinions | **6 scores from 0 to 100 + 9 merge gates from a System 1 model** |
| Git providers | Usually GitHub first | **GitHub, Forgejo, Gitea; Bitbucket Cloud & Data Center and Azure DevOps stub-tested, not yet run against live servers** |
| Team conventions | Config files per vendor | **Your existing `AGENTS.md` / `CLAUDE.md`** |
| Source | Closed | **Open source, AGPL-3.0** |

---

## ✨ Features

<table>
<tr>
<td width="50%" valign="middle">

### Review Dashboard

Six 0–100 score gauges beside the live review agent, a blast-radius diagram and severity-ranked findings. Re-run scores or the review on its own with one click.

[Review dashboard →](https://docs.codeotter.io/docs/review-features?utm_source=github&utm_medium=readme)

</td>
<td width="50%">
  <a href="assets/videos/codeotter-cinematic-film-silent.mp4"><picture><source srcset="assets/videos/tile-review-dashboard.gif" type="image/gif"><img src="assets/videos/tile-review-dashboard.jpg" alt="CodeOtter 30/70 Review Dashboard and Markdown Terminal" width="100%" /></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Scores &amp; Merge Gates

A System 1 model answers 6 scored rubrics and 9 yes/no merge gates in one pass. Typed answers, not numbers guessed by a chat model.

[Dual engine →](https://docs.codeotter.io/docs/dual-engine?utm_source=github&utm_medium=readme)

</td>
<td width="50%">
  <a href="assets/videos/codeotter-cinematic-film-silent.mp4"><picture><source srcset="assets/videos/tile-system-one.gif" type="image/gif"><img src="assets/videos/tile-system-one.jpg" alt="System 1 Rubric Scores and Pre-Merge Safety Gates" width="100%" /></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Offline Models

Download open-weight GGUF and CodeT5 models from Hugging Face in one click. CodeOtter runs the sidecars and picks up your GPU.

No telemetry. CodeOtter makes one optional request to GitHub Releases every 6 hours to check for updates; set `CODEOTTER_UPDATE_CHECK=0` to disable.

[Offline mode →](https://docs.codeotter.io/docs/local-gguf-sidecar?utm_source=github&utm_medium=readme)

</td>
<td width="50%">
  <a href="assets/videos/codeotter-cinematic-film-silent.mp4"><picture><source srcset="assets/videos/tile-local-models.gif" type="image/gif"><img src="assets/videos/tile-local-models.jpg" alt="One-click Local Models Manager in CodeOtter" width="100%" /></picture></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Every Git Provider

Reviews follow your `AGENTS.md` / `CLAUDE.md` and post committable fixes inline. Works with GitHub, Forgejo and Gitea. Bitbucket Cloud, Bitbucket Data Center and Azure DevOps are stub-tested, not yet run against live servers.

[Review features →](https://docs.codeotter.io/docs/review-features?utm_source=github&utm_medium=readme)

</td>
<td width="50%">
  <a href="assets/videos/codeotter-cinematic-film-silent.mp4"><picture><source srcset="assets/videos/tile-github-sync.gif" type="image/gif"><img src="assets/videos/tile-github-sync.jpg" alt="Repository Guidelines and Automated GitHub PR Comments" width="100%" /></picture></a>
</td>
</tr>
</table>

**Also included:**
[PR commands](https://docs.codeotter.io/docs/review-features?utm_source=github&utm_medium=readme) (`/review` `/describe` `/improve` `/ask` `/docs` `/changelog`) ·
[incremental reviews and team learnings](https://docs.codeotter.io/docs/review-features?utm_source=github&utm_medium=readme) ·
[webhooks from your own GitHub App](https://docs.codeotter.io/docs/review-features?utm_source=github&utm_medium=readme) ·
[CLI, terminal UI and MCP server](https://docs.codeotter.io/docs/cli?utm_source=github&utm_medium=readme) ·
[fast triage in CI](https://docs.codeotter.io/docs/ci-triage?utm_source=github&utm_medium=readme) ·
[accounts, roles and invites](https://docs.codeotter.io/docs/accounts-and-roles?utm_source=github&utm_medium=readme) ·
[zero telemetry](https://docs.codeotter.io/docs/security?utm_source=github&utm_medium=readme)

---

## Supported Models &amp; Providers

Works with **any local open-weight model or hosted API** — mix and match System 1 and System 2 engines freely.

<p>
  <a href="https://huggingface.co/Anthropic"><kbd><img src="https://cdn-avatars.huggingface.co/v1/production/uploads/1670531762351-6200d0a443eb0913fa2df7cc.png" alt="Anthropic" width="16" valign="middle" /> Claude Opus / Sonnet</kbd></a> &nbsp;
  <a href="https://huggingface.co/openai"><kbd><img src="https://cdn-avatars.huggingface.co/v1/production/uploads/68783facef79a05727260de3/UPX5RQxiPGA-ZbBmArIKq.png" alt="OpenAI" width="16" valign="middle" /> OpenAI GPT-5</kbd></a> &nbsp;
  <a href="https://huggingface.co/Qwen"><kbd><img src="https://cdn-avatars.huggingface.co/v1/production/uploads/6215ca5692c0ecfba9186921/hrRM50-6XcdWgg2AKpENG.jpeg" alt="Qwen" width="16" valign="middle" /> Qwen2.5-Coder (1.5B / 7B)</kbd></a> &nbsp;
  <a href="https://huggingface.co/MiniMaxAI"><kbd><img src="https://cdn-avatars.huggingface.co/v1/production/uploads/676e38ad04af5bec20bc9faf/dUd-LsZEX0H_d4qefO_g6.jpeg" alt="MiniMax" width="16" valign="middle" /> MiniMax-M3</kbd></a> &nbsp;
  <a href="https://huggingface.co/deepseek-ai"><kbd><img src="https://cdn-avatars.huggingface.co/v1/production/uploads/6538815d1bdb3c40db94fbfa/xMBly9PUMphrFVMxLX4kq.png" alt="DeepSeek" width="16" valign="middle" /> DeepSeek-Coder / V3</kbd></a> &nbsp;
  <a href="https://huggingface.co/meta-llama"><kbd><img src="https://cdn-avatars.huggingface.co/v1/production/uploads/646cf8084eefb026fb8fd8bc/oCTqufkdTkjyGodsx1vo1.png" alt="Meta Llama" width="16" valign="middle" /> Llama 3.1 / 3.3</kbd></a> &nbsp;
  <a href="https://huggingface.co/microsoft/codereviewer"><kbd><img src="https://cdn-avatars.huggingface.co/v1/production/uploads/1583646260758-5e64858c87403103f9f1055d.png" alt="Microsoft" width="16" valign="middle" /> Microsoft CodeReviewer</kbd></a> &nbsp;
  <a href="https://huggingface.co/mys/laya-typed-decisions-GGUF"><kbd><img src="https://cdn-avatars.huggingface.co/v1/production/uploads/1596903074565-noauth.jpeg" alt="Laya" width="16" valign="middle" /> Laya Typed-Decisions</kbd></a> &nbsp;
  <a href="https://huggingface.co/mys/kev-0.8b-GGUF"><kbd><img src="https://cdn-avatars.huggingface.co/v1/production/uploads/6215ca5692c0ecfba9186921/hrRM50-6XcdWgg2AKpENG.jpeg" alt="Kev" width="16" valign="middle" /> Kev 0.8B (S1)</kbd></a> &nbsp;
  <a href="https://console.typesafe.ai"><kbd><img src="https://cdn-avatars.huggingface.co/v1/production/uploads/1596903074565-noauth.jpeg" alt="TypeSafe Jev" width="16" valign="middle" /> TypeSafe Jev</kbd></a> &nbsp;
  <a href="https://openrouter.ai/cloudflare/clef"><kbd><img src="https://www.cloudflare.com/favicon.ico" alt="Cloudflare Clef" width="16" valign="middle" /> Cloudflare Clef</kbd></a> &nbsp;
  <a href="https://ollama.com"><kbd><img src="https://cdn-avatars.huggingface.co/v1/production/uploads/noauth/MMgt1jNfE_ML3JWg3hz41.png" alt="Ollama" width="16" valign="middle" /> Ollama</kbd></a> &nbsp;
  <a href="https://openrouter.ai"><kbd><img src="https://huggingface.co/front/assets/huggingface_logo-noborder.svg" alt="OpenRouter" width="16" valign="middle" /> OpenRouter</kbd></a> &nbsp;
  <kbd>+ any OpenAI-compatible or local GGUF endpoint</kbd>
</p>

---

## 📚 Documentation

All documentation lives at **[docs.codeotter.io](https://docs.codeotter.io/docs?utm_source=github&utm_medium=readme)** ([source](docs/), pull requests welcome).

| Topic | Guide |
| :--- | :--- |
| Run locally | [Quickstart](https://docs.codeotter.io/docs/quickstart?utm_source=github&utm_medium=readme) |
| Deploy | [Docker quickstart](https://docs.codeotter.io/docs/docker-quickstart?utm_source=github&utm_medium=readme) · [Accounts and roles](https://docs.codeotter.io/docs/accounts-and-roles?utm_source=github&utm_medium=readme) |
| Models | [BYOK provider config](https://docs.codeotter.io/docs/byok-config?utm_source=github&utm_medium=readme) · [Local GGUF & sidecars (offline)](https://docs.codeotter.io/docs/local-gguf-sidecar?utm_source=github&utm_medium=readme) |
| Git providers | [Bitbucket](https://docs.codeotter.io/docs/bitbucket?utm_source=github&utm_medium=readme) · [Azure DevOps](https://docs.codeotter.io/docs/azure-devops?utm_source=github&utm_medium=readme) · [Forgejo](https://docs.codeotter.io/docs/forgejo?utm_source=github&utm_medium=readme) · [Gitea](https://docs.codeotter.io/docs/gitea?utm_source=github&utm_medium=readme) |
| Reviews | [Dual engine](https://docs.codeotter.io/docs/dual-engine?utm_source=github&utm_medium=readme) · [Review features](https://docs.codeotter.io/docs/review-features?utm_source=github&utm_medium=readme) · [`AGENTS.md` / `CLAUDE.md`](https://docs.codeotter.io/docs/repository-guidelines?utm_source=github&utm_medium=readme) · [Fast triage in CI](https://docs.codeotter.io/docs/ci-triage?utm_source=github&utm_medium=readme) |
| Terminal | [CLI, TUI & MCP server](https://docs.codeotter.io/docs/cli?utm_source=github&utm_medium=readme) |
| Reference | [Security & privacy](https://docs.codeotter.io/docs/security?utm_source=github&utm_medium=readme) · [Development & integration tests](https://docs.codeotter.io/docs/development?utm_source=github&utm_medium=readme) |

---

## ⭐ Star History

If CodeOtter saves you a review cycle or a per-seat bill, **[give it a star](https://github.com/dharmeshgurnani/CodeOtter)**. It is the main way other teams find it.

<p align="center">
  <a href="https://star-history.com/#dharmeshgurnani/CodeOtter&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=dharmeshgurnani/CodeOtter&type=Date&theme=dark" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=dharmeshgurnani/CodeOtter&type=Date" />
      <img alt="CodeOtter Star History Chart" src="https://api.star-history.com/svg?repos=dharmeshgurnani/CodeOtter&type=Date" width="100%" />
    </picture>
  </a>
</p>

---

## 💛 Sponsors

CodeOtter is free to self-host with no paid tier. Sponsorship pays for maintainer time and for the model credits that review every CodeOtter pull request with CodeOtter.

<p align="center">
  <a href="https://github.com/sponsors/dharmeshgurnani"><img src="https://img.shields.io/badge/Sponsor-GitHub_Sponsors-db2777.svg?logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub" /></a>
</p>

| | What you get |
| :--- | :--- |
| **Individual** | Name in the release notes |
| **Company** | Logo and link here and on [codeotter.io](https://codeotter.io?utm_source=github&utm_medium=readme) |
| **AI and infrastructure partners** | Model or compute credits; listed as a supported provider or deploy target |

Company and partner sponsorship: **sponsors@codeotter.io**.

<!-- sponsors -->
<p align="center"><em>Your logo here.</em></p>
<!-- /sponsors -->

---

## 🤝 Contributors

CodeOtter is built with its contributors. Thank you:

| Contributor | Contributions |
| :--- | :--- |
| [@kartikbhai23](https://github.com/kartikbhai23) | Gemini, Groq and DeepSeek in Settings ([#112](https://github.com/dharmeshgurnani/CodeOtter/pull/112)); GitHub CLI install hint for `codeotter pr` ([#113](https://github.com/dharmeshgurnani/CodeOtter/pull/113)) |
| [@chenxiaokeng666-prog](https://github.com/chenxiaokeng666-prog) | Diff parser fix for hunk lines starting with `--` / `++` ([#110](https://github.com/dharmeshgurnani/CodeOtter/pull/110)); unknown flags and stray arguments exit 2 ([#111](https://github.com/dharmeshgurnani/CodeOtter/pull/111)) |
| [@lb1192176991-lab](https://github.com/lb1192176991-lab) | Unknown `--provider` names fail fast ([#126](https://github.com/dharmeshgurnani/CodeOtter/pull/126)); `--name=value` flags ([#129](https://github.com/dharmeshgurnani/CodeOtter/pull/129)) |
| [@Beehtrix](https://github.com/Beehtrix) | JSON answer for an empty diff with `--json` ([#121](https://github.com/dharmeshgurnani/CodeOtter/pull/121)); colours in CI with `FORCE_COLOR` ([#122](https://github.com/dharmeshgurnani/CodeOtter/pull/122)) |
| [@Furox-Art](https://github.com/Furox-Art) | `--min-score` range check ([#125](https://github.com/dharmeshgurnani/CodeOtter/pull/125)) |
| [@frodo233](https://github.com/frodo233) | Tests for the PR scorecard comment ([#130](https://github.com/dharmeshgurnani/CodeOtter/pull/130)) |

<p align="center">
  <a href="https://github.com/dharmeshgurnani/CodeOtter/graphs/contributors"><img src="https://contrib.rocks/image?repo=dharmeshgurnani/CodeOtter" alt="Contributors" /></a>
</p>

Want to be on this list? Start with a [`good first issue`](https://github.com/dharmeshgurnani/CodeOtter/labels/good%20first%20issue) and [`CONTRIBUTING.md`](CONTRIBUTING.md).

---

## 📄 License & Community

- **License**: Open source under the [GNU AGPL-3.0](LICENSE). Free to self-host, modify and redistribute; anyone who runs a modified version as a network service must publish their changes.
- **Contributing**: Contributions and feedback are welcome! Every pull request starts from an [issue](https://github.com/dharmeshgurnani/codeotter/issues/new/choose) (screenshots welcome) and links it with `Closes #N`; the steps are in [`CONTRIBUTING.md`](CONTRIBUTING.md). Start with a [`good first issue`](https://github.com/dharmeshgurnani/CodeOtter/labels/good%20first%20issue).
- **Code of conduct**: [Contributor Covenant 2.1](CODE_OF_CONDUCT.md).
- **What's next**: [Roadmap](https://github.com/users/dharmeshgurnani/projects/4) · [Changelog](CHANGELOG.md)
- **Issues**: [Report a bug](https://github.com/dharmeshgurnani/CodeOtter/issues/new?template=bug.yml) · [Request a feature](https://github.com/dharmeshgurnani/CodeOtter/issues/new?template=feature.yml) · [Security policy](SECURITY.md)
