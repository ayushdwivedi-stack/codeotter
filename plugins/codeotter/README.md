# CodeOtter Plugin (MCP · Claude Code · OpenAI Codex)

Connect CodeOtter's dual-engine AI code reviews, calibrated quality & blast-radius scoring, outside-caller tracing, and pre-merge safety gates directly into Claude Code, OpenAI Codex, or any MCP-compatible client.

## Claude Code

```bash
/plugin marketplace add dharmeshgurnani/CodeOtter
/plugin install codeotter@codeotter
```

Includes:
- **MCP server** (`codeotter` via stdio; fill in the plugin's server URL and token settings to proxy a team server)
- **Skills**: `codeotter-review`, `codeotter-gates`, `codeotter-fix`
- **Slash commands**: `/codeotter:review`, `/codeotter:gates`, `/codeotter:blast-radius`, `/codeotter:fix`
- **Subagent**: `codeotter-reviewer` (read-only isolated review pass)
- **Pre-PR gate** (manual): run `npx -y codeotter ci --fail-on-gate --base <base>` before `gh pr create`; it exits with code 1 when a merge gate fails

Claude Code asks for three optional settings when you enable the plugin: a CodeOtter server URL, an organization and an MCP access token. Leave all three empty to review locally on your machine, or to use the connection saved by `codeotter connect`. Change them later with `/plugin configure codeotter@codeotter`. The plugin hands the settings to the program as `CODEOTTER_URL`, `CODEOTTER_ORG` and `CODEOTTER_TOKEN`; the same variables exported in your shell do not reach it.

## OpenAI Codex

```bash
codex plugin marketplace add dharmeshgurnani/CodeOtter
```

Or connect directly via MCP in `~/.codex/config.toml`:

```toml
[mcp_servers.codeotter]
command = "npx"
args = ["-y", "codeotter@0.12.0", "mcp"]
```

The three plugin settings are a Claude Code feature. In a client that does not fill them in, the program sees them as not configured and uses the connection saved by `codeotter connect`, or runs in local mode. The `config.toml` snippet above has no plugin settings, so there `codeotter mcp` reads `CODEOTTER_URL`, `CODEOTTER_ORG` and `CODEOTTER_TOKEN` from your shell.

## Remote Self-Hosted CodeOtter Server (Streamable HTTP)

Every CodeOtter server exposes a stateless Streamable HTTP MCP endpoint at `POST /mcp` (scoped with optional `?org=<org>` and authenticated via `Authorization: Bearer <token>`):

```json
{
  "mcpServers": {
    "codeotter": {
      "type": "http",
      "url": "https://codeotter.example.com/mcp?org=acme",
      "headers": {
        "Authorization": "Bearer ${CODEOTTER_TOKEN}"
      }
    }
  }
}
```

Or proxy a remote server over stdio from any client:

```bash
CODEOTTER_URL=https://codeotter.example.com CODEOTTER_ORG=acme CODEOTTER_TOKEN=... codeotter mcp
```

## What this plugin runs, sends and stores

This section describes version 0.12.0. CodeOtter keeps its files in `~/.codeotter`, or in the folder `CODEOTTER_HOME` names (below: the CodeOtter folder). The one exception is the connection saved by `codeotter connect`: that file is `~/.codeotter/connection.json`, or the file `CODEOTTER_CONNECTION_FILE` names.

### Runs

- One program: `npx -y codeotter@0.12.0 mcp`, an MCP server that talks to Claude Code over stdio.
- `npx` downloads that version of the `codeotter` package, and the npm packages it depends on, from the npm registry. As of 0.11.1 neither the package nor any package it depends on declares an install script. Node 22.18 or newer is required.
- At start-up the program reads `.env` in the CodeOtter folder, if there is one.
- In local mode, with a local model you set up in the CodeOtter web app, a review also starts that model's runtime as a second program, which CodeOtter calls at `127.0.0.1` (port 47110 for System One, 47120 for the language model). The System One runtime listens on all network interfaces, not only on `127.0.0.1`: while it runs, other computers that can reach yours can send requests to port 47110. To prevent this, block incoming connections to that port in your firewall. The language model runtimes listen on `127.0.0.1` only. If the runtime is not installed yet, the review first downloads and installs it, as the web app does: from the runtime's GitHub release page, or, for the CodeReviewer model (a Python runtime), with `pip` from PyPI and download.pytorch.org. A review does not download the model file. CodeOtter stops the runtime after 15 idle minutes; if Claude Code ends the MCP server first, the runtime can keep running until you stop it.

### Sends: a server URL is set

The URL comes from the plugin setting or from the connection saved by `codeotter connect`. When you run `codeotter mcp` yourself, it also reads `CODEOTTER_URL`, `CODEOTTER_ORG` and `CODEOTTER_TOKEN` from your shell.

- Each MCP request is an HTTP POST to `<server URL>/mcp`, with `?org=<organization>` when an organization is set and `Authorization: Bearer <token>` when there is a token. Redirects are refused.
- The body is the MCP message from Claude Code, passed on unchanged. A diff you give a tool goes to that server.
- The token is the plugin's token setting. When that is empty, the token in the connection file is used, whichever URL is set.
- The program makes no other network call in this mode, starts no other program and reads no file in your repository. Outside its own package it reads only `.env` in the CodeOtter folder and the connection file.

### Sends: no server URL (local mode)

Local mode is what you get when the three settings are empty and `codeotter connect` has saved nothing.

- On its first request, which Claude Code sends when it starts the server, the program runs `gh repo view`. `gh` asks GitHub, with your own login, for the name of the repository in the current folder. If that fails, the program runs `git config --get remote.origin.url`. It does neither when `REPO` is set, or when `GITLAB_URL`, `GITEA_URL`, `FORGEJO_URL`, `BITBUCKET_DC_URL`, `BITBUCKET_TOKEN` or `AZURE_DEVOPS_TOKEN` is set. It also looks for a `pocketbase` program (see Stores).
- `codeotter_review_diff`, `codeotter_review_local`, `codeotter_check_gates` and `codeotter_review_pr` send the diff, the change title and description, the text of `AGENTS.md` and `CLAUDE.md` at the repository root, and the name in your `USER` or `USERNAME` environment variable (`local` if neither is set) to the language model you configured, and to the System One model if you configured one. The language model also gets any review settings you saved in the CodeOtter web app, such as per-path instructions. The diff is limited to 90,000 characters by default, and a review may send it to the language model a second time, with the findings, to check them. With no model configured they stop with an error and send nothing.
- The model comes from the settings saved in the CodeOtter folder, from environment variables, or from `.env` there. A TypeSafe key (`TYPESAFE_API_KEY`) makes `https://api.typesafe.ai` the System One endpoint. CodeOtter calls a local model you set up in the CodeOtter web app at `127.0.0.1`.
- The program runs `git rev-parse` in the current folder to find the repository root and to check a base you name. `codeotter_review_local`, `codeotter_check_gates` and `codeotter_blast_radius` also run `git diff` there. `codeotter_review_pr` runs `gh pr view` and `gh pr diff`, which fetch the pull request from GitHub with your `gh` login.
- Outside callers are found on your machine with `git grep`. They go back to Claude Code; they are not sent to the model.
- `codeotter_blast_radius` calls no model. `codeotter_get_gates` returns a fixed list and calls nothing.

### Stores

- The first review call in local mode creates an empty `scores/` folder in the CodeOtter folder. A review through this plugin saves no diff, review text or score there or anywhere else. A review can write two settings to `config.json` in the CodeOtter folder (to PocketBase instead, when CodeOtter uses it): the address of a git server you set in `GITLAB_URL`, `GITEA_URL`, `FORGEJO_URL` or `BITBUCKET_DC_URL` (for example `gitlabOrigin`), and, with a local model, the device that model ran on (`runtimeDevices`).
- Other files come from other commands: the rest of `config.json` (settings saved in the web app), `analytics.jsonl` in the CodeOtter folder (events the web app records, such as reviews it ran and comments it posted or dismissed), `.local/` there, or the folder `PR_SCORER_DATA` names (local models you download in the web app, and the runtimes that serve them, which a review installs when they are missing), and the connection file (written by `codeotter connect`: server URL, organization and token as plain JSON, file mode 0600).
- If `PB_URL` is set, or a `pocketbase` program is found (in the CodeOtter folder, in its `.pb` subfolder or on your `PATH`), CodeOtter uses PocketBase instead of JSON files, at `PB_URL` or `http://127.0.0.1:8090`. On the first review call, if nothing answers at that address and the address is on your machine, it creates or updates the PocketBase admin account from `PB_ADMIN_EMAIL` and `PB_ADMIN_PASSWORD` (built-in defaults when they are unset) and starts that program in the background, with its data in `pb_data` in the CodeOtter folder. CodeOtter signs in to it with that account and imports any reviews already in `scores/`. The program keeps running after Claude Code closes the MCP server. With no `pocketbase` program and no `PB_URL`, none of this happens.
- Claude Code keeps the three plugin settings and passes them to the program as environment variables. CodeOtter does not store them. The plugin declares the token `sensitive` (`userConfig.CODEOTTER_TOKEN` in `.claude-plugin/plugin.json`); where Claude Code keeps a sensitive value is described in the Claude Code plugin documentation.
- To delete what CodeOtter stored, remove the CodeOtter folder, the `PR_SCORER_DATA` folder if you set one, and the connection file, and stop `pocketbase` if CodeOtter started it. A model provider or your CodeOtter server keeps what it receives under its own terms and settings.

### Telemetry

- None. The code the program runs has no telemetry or error-reporting SDK and no endpoint that receives usage data. The only network calls are the ones described in this section.
- A check for a newer CodeOtter version exists only in the web app, which this plugin does not start. `CODEOTTER_UPDATE_CHECK=0` turns it off there.
