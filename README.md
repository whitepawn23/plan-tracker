# Plan Tracker

## Overview

Plan Tracker keeps a durable record of work an AI agent is carrying out. See what is done, what is in progress, and what is blocked, then return to the same plan later in the conversation. The MCP server saves plans and their revision history in SQLite. Compatible hosts can show an interactive progress panel.

Developed by **JLinG**.

## Key Features

- Create, update, activate, list, and review plans through MCP tools.
- Track root activities and one level of subactivities, with server-derived progress and status.
- Preserve revision history, selection state, and idempotent writes in SQLite.
- Scope plans to Work sessions and Codex threads using host-provided context metadata. The Work panel can also retrieve a known snapshot by UUID as described in [Security](#security).
- Display current or historical plans in an accessible MCP Apps panel.
- Keep plan content in the language used by the user. The product interface and documentation use English.

## Screenshots

The screenshot shows a fictional inventory architecture plan in ChatGPT Work.

![Plan Tracker main panel](docs/screenshots/panel-main.png)

## Option 1 — Use the Hosted MCP Server

This is the quickest way to use Plan Tracker in ChatGPT Work. It requires no local installation, build, or infrastructure.

**Private preview.** The hosted MCP server is available only to authorized participants. Public access remains closed until user authentication is implemented. **No authentication** is the ChatGPT connection setting for this preview and does not grant access to the service. Use this option only if you already have approval to access the preview.

### Add the hosted server and install the plugin

Use a ChatGPT account or workspace with access to Work and permission to add and install custom MCP servers. If **Add custom MCP server** is missing, ask your workspace administrator about its plugin policy.

1. Sign in to ChatGPT and open [Plugins](https://chatgpt.com/plugins). Select **+**, then **Add custom MCP server**.
2. Enter these values.

   | Field | Value |
   | --- | --- |
   | **Name** | Plan Tracker |
   | **Description** | Persistent work planning, progress tracking, and task continuity for AI agents. |
   | **Connection** | HTTPS |
   | **URL** | https://plan-tracker.jling.tech/mcp |
   | **Authentication** | No authentication |

3. Review ChatGPT's risk warning and select **I understand and want to continue**.
4. Select **Create as a plugin** and review the discovered tools and panel metadata.
5. Open your personal Plugins directory, choose **Plan Tracker**, and select **+** or **Install**.

### Use Plan Tracker in ChatGPT Work

1. Return to ChatGPT, switch to **Work**, and start a new conversation.
2. Type `@`, select **Plan Tracker**, and send this example using synthetic data.

   ```text
   Create a plan titled “Sample catalog review” with the objective “Verify the sample catalog” and two activities: “Compare sample records” and “Summarize discrepancies”. Then open the Plan Tracker panel for this plan.
   ```

3. Confirm that the plan appears in the panel. If the panel does not open automatically, ask in the same conversation: `Open the Plan Tracker panel for the active plan.`
4. Try a progress update in the same conversation: `Mark “Compare sample records” as complete and show the updated plan.`

See the [OpenAI Plugins quickstart](https://developers.openai.com/plugins/quickstart) for the ChatGPT setup flow.

## Option 2 — Self-host Plan Tracker

Run your own Plan Tracker MCP server to control its runtime and storage. Connect it to ChatGPT Work through Secure MCP Tunnel or your own HTTPS service, or use the dedicated local listener for Codex.

### Local Installation

Install Git, Node.js 24 or later, and npm. Clone the repository, install its locked dependencies, build the runtime and panel, and start the server:

```sh
git clone https://github.com/whitepawn23/plan-tracker.git
cd plan-tracker
npm ci
npm run build
npm start
```

The public source includes `tsconfig.ui.json` and `design/channel.svg`, both required by the build.

The server prints its Work endpoint, `http://127.0.0.1:8787/mcp`. To verify MCP from a second terminal, save the following as `local-check.mjs` in the repository root and run `node local-check.mjs`. It checks the server identity and prints its runtime version and all seven tool names.

```js
import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const expected = [
  "plan_activate", "plan_create", "plan_get", "plan_history",
  "plan_list", "plan_panel", "plan_update",
];
const client = new Client({ name: "local-check", version: "1.0.0" });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:8787/mcp")));
  const server = client.getServerVersion();
  assert.equal(server?.name, "agent-plan-tracker");
  const { tools } = await client.listTools();
  const names = tools.map(({ name }) => name).sort();
  assert.deepEqual(names, expected);
  console.log(server, names);
} finally {
  await client.close();
}
```

Keep `data/plans.sqlite` between starts to preserve plans. Press **Ctrl+C** in the server terminal to close the listeners and SQLite. Run `npm start` to resume.

If port 8787 is in use, set `PLAN_TRACKER_PORT` to a free port before starting and use the same port in the check and any tunnel configuration.

Configuration is supplied through environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PLAN_TRACKER_PORT` | `8787` | Loopback port for the Work listener. |
| `PLAN_TRACKER_CODEX_PILOT` | `0` | Set to `1` to enable the separate Codex listener. |
| `PLAN_TRACKER_CODEX_PORT` | `18787` | Loopback port for Codex; it must differ from the Work port. |
| `PLAN_TRACKER_DB_PATH` | `data/plans.sqlite` | SQLite database path. |
| `PLAN_TRACKER_DIAGNOSTICS` | `0` | Set to `1` to emit sanitized operational diagnostics. |

Both listeners bind to IPv4 loopback. Enabling a listener does not add user authentication. Keep it local or place it behind an independently reviewed access-control boundary. `Ctrl+C` and `SIGTERM` close the listeners and database.

The npm package is marked `private: true`; publishing to npm is outside the distribution scope. `npm pack` is not a supported public distribution procedure.

### Installation in ChatGPT Work

You need access to ChatGPT Work and permission to add and install custom MCP servers in the selected account or workspace. If **Add custom MCP server** is missing, check the workspace's plugin policy with its administrator. This procedure follows OpenAI's [Plugins quickstart](https://developers.openai.com/plugins/quickstart) and [Connect and test your plugin](https://developers.openai.com/plugins/deploy/connect-chatgpt).

#### Choose an authorized runtime endpoint

Choose how ChatGPT will reach your server before opening Plugins:

- **Self-hosted development:** use the [Secure MCP Tunnel steps](#start-a-secure-mcp-tunnel) to connect ChatGPT to a local runtime.
- **Self-hosted HTTPS service:** use only an endpoint you control and have configured for ChatGPT, at its Streamable HTTP `/mcp` path. The runtime does not authenticate users or authorize tools per user. Do not expose it to the public Internet without a separately reviewed access-control boundary.

#### Start a Secure MCP Tunnel

1. Start Plan Tracker with `npm start` and run the check in [Local Installation](#local-installation) against the loopback endpoint.
2. In OpenAI Platform's Tunnels settings, create or select a tunnel, give its runtime-key principal Tunnels Read + Use, and associate it with the target ChatGPT workspace. Install the official `tunnel-client` on the machine running Plan Tracker.
3. In a second PowerShell 7 terminal, enter the tunnel ID and runtime API key and set the MCP URL. Use the runtime key, not an administrative key; enter it at the masked prompt so it is not written into shell history. Change the URL if the Work listener uses another port:

   ```powershell
   $env:CONTROL_PLANE_TUNNEL_ID = Read-Host -Prompt 'Tunnel ID'
   $env:CONTROL_PLANE_API_KEY = Read-Host -Prompt 'Tunnel runtime API key' -MaskInput
   $env:MCP_SERVER_URL = 'http://127.0.0.1:8787/mcp'
   ```

4. In that same terminal, run `tunnel-client run` and leave it running while using the ChatGPT connection.
5. In a third terminal, verify readiness at the default loopback health endpoint. A ready response has HTTP status 200:

   ```powershell
   $ready = Invoke-WebRequest -Uri 'http://127.0.0.1:8080/readyz'
   if ($ready.StatusCode -ne 200) { throw 'Secure MCP Tunnel is not ready.' }
   'Secure MCP Tunnel is ready.'
   ```

   This verifies local tunnel startup. Complete the ChatGPT steps below and invoke a tool to verify the end-to-end connection. See the [OpenAI tunnel setup guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) and [client onboarding guide](https://github.com/openai/tunnel-client/blob/master/docs/onboarding.md).

#### Add and install the MCP connection

1. Sign in to ChatGPT and open [Plugins](https://chatgpt.com/plugins). Select **+**, then **Add custom MCP server**.
2. Fill out the form using the values below.

   | Field | Value |
   | --- | --- |
   | **Name** | Plan Tracker |
   | **Description** | Create and maintain persistent work plans, track activities and blockers, and display plan progress. |
   | **Connection** | Select the authorized Secure MCP Tunnel by name or ID, or choose direct HTTPS for a self-hosted service. |
   | **URL** | For direct HTTPS, enter the Streamable HTTP endpoint, for example `https://mcp.example.com/mcp`. For a tunnel, select or enter its tunnel ID instead of a URL. |
   | **Authentication** | For a private tunnel to the stock runtime, choose **No authentication**. For direct HTTPS, use the method configured by the service. Choose **No authentication** only if a separate access-control boundary protects the endpoint and the endpoint has no login. |

3. Review the connection details and ChatGPT's risk warning. Select **I understand and want to continue** only for an endpoint you trust.
4. Select **Create as a plugin**. Review the discovered Plan Tracker tools and panel metadata. The connection should expose seven tools: `plan_get`, `plan_list`, `plan_create`, `plan_activate`, `plan_update`, `plan_history`, and `plan_panel`.
5. Open your personal Plugins directory, choose the Plan Tracker plugin created from that connection, and select **+** or **Install**.
6. Return to ChatGPT, switch to **Work**, and start a new conversation. Type `@`, select **Plan Tracker**, and submit a first synthetic request:

   ```text
   Create a plan titled “Sample catalog review” with the objective “Verify the sample catalog” and one activity “Compare sample records”. Then show the Plan Tracker panel for this plan.
   ```

   Confirm that the plan is created and the Plan Tracker panel opens. If it does not open automatically, ask in the same conversation: `Open the Plan Tracker panel for the active plan.` The panel reads plan state from the MCP runtime; its visibility does not install or host the runtime.

#### Add the tracking skill for natural follow-through

The steps above install the MCP connection and its tools. They do **not** add the `track-agent-execution` skill, which teaches the agent when to create a plan, record real milestones, and show progress during later work. OpenAI describes this separation as MCP providing live tools and a skill providing their repeatable workflow ([Skills](https://developers.openai.com/plugins/build/skills)).

The skill is maintained as one source file and can be included in a local plugin package. The complete ChatGPT local installation and skill execution flow has not yet been verified. After creating the MCP plugin, copy the technical ID beginning `plugin_asdk_app_` from the connection's ChatGPT URL. From a checkout of this repository, stage the plugin with that ID:

```sh
node scripts/stage-plugin.mjs plugin_asdk_app_YOURCONNECTIONID plugins/plan-tracker
```

Replace the example ID with your own ID. The staging command keeps the plugin name `agent-plan-tracker`, copies the current manifest and assets, maps the package to that registered MCP connection, and includes `plugin/skills/track-agent-execution/SKILL.md` under `skills/`. Do not publish or share the generated `.app.json`; it contains the connection-specific mapping.

Keep the staged package local and out of version control. Create or update `.agents/plugins/marketplace.json` at the repository root:

```json
{
  "name": "plan-tracker-local",
  "plugins": [
    {
      "name": "agent-plan-tracker",
      "source": {
        "source": "local",
        "path": "./plugins/plan-tracker"
      },
      "policy": {
        "installation": "AVAILABLE",
        "authentication": "ON_INSTALL"
      },
      "category": "Productivity",
      "interface": {
        "displayName": "Plan Tracker"
      }
    }
  ]
}
```

Open this repository in ChatGPT Desktop, restart the app so it discovers the repository marketplace, and open the Plugins Directory. Choose the `plan-tracker-local` source and install **Plan Tracker**. Start a new Work conversation with the local plugin enabled. See OpenAI's [local plugin installation guide](https://developers.openai.com/plugins/build/plugins) for the supported local marketplace workflow.

### Installation in Codex

Build the runtime using [Local Installation](#local-installation), then enable the dedicated Codex listener:

```sh
PLAN_TRACKER_CODEX_PILOT=1 npm start
```
In PowerShell, set `$env:PLAN_TRACKER_CODEX_PILOT = '1'` before running `npm start`. In a second terminal, register the listener and inspect the entry:

```sh
codex mcp add agent-plan-tracker --url http://127.0.0.1:18787/codex/mcp
codex mcp get agent-plan-tracker
```

For a trusted project, you can instead add the equivalent entry to its `.codex/config.toml`:

```toml
[mcp_servers.agent-plan-tracker]
url = "http://127.0.0.1:18787/codex/mcp"
```

Copy the [tracking skill](plugin/skills/track-agent-execution/SKILL.md) to `.agents/skills/track-agent-execution/SKILL.md` in the consuming project and start a fresh session. Ask Codex to list plans for this thread. An empty result is expected for a fresh thread. The listener requires a client that sends `_meta.threadId`. Panel rendering depends on the client. In a text-only client, ask for the plan and progress in the conversation. See [Codex MCP configuration](https://developers.openai.com/codex/mcp).

## Usage

- **Create and view.** “Create a plan to review a sample catalog. Include comparing records and summarizing discrepancies. Show the plan in the panel.”
- **Track a task.** “Review the sample catalog and keep Plan Tracker updated as you finish each activity.” With the skill enabled, the agent finds or creates a plan and records milestones as they happen. Activities and subactivities can be in progress concurrently within the same plan.
- **Revise a stage.** Ask the agent to add a subactivity to a stage even after work has started or finished. New subactivities start pending. Changing the title or description of a completed subactivity returns it to pending, and the stage status and progress are recalculated.
- **Resume.** “Show my active plan in this conversation and resume the next available activity.” To resume an earlier plan, ask the agent to activate it. The panel's selector only changes the view.

Use **Refresh** to reread the plan. The bottom of **Settings** shows the panel version and links to the project documentation.

In ChatGPT Work, a panel opened with an authorized plan can refresh that plan even when the host's follow-up call loses the chat context. If the opening itself had no plan, ask in the chat to open the active plan. If the panel shows a different runtime version than the deployment, reopen it from the updated app connection.

## Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md) for component boundaries, MCP contracts, context isolation, and persistence behavior.

The runtime uses Node.js 24 or later and Node's built-in SQLite API. One process hosts separate IPv4 loopback listeners for Work and Codex. Both share domain rules, SQLite storage, and the MCP Apps panel resource while resolving host context independently. The server is authoritative for activity state and progress; browsing an earlier plan in the panel does not activate it.

## Benchmarks

See [BENCHMARKS.md](BENCHMARKS.md) for reproducible local measurements, versions, and limitations.

## Security

This release is intended for trusted environments and synthetic data. The runtime does not authenticate individual users or authorize tools per user. Host metadata scopes normal Work and Codex access. As an exception, the Work panel can use `manualReference` to retrieve a known Work snapshot by UUID, even from another Work context or without Work context. That read grants no history, writes, activation, catalog access, or access to Codex plans. Both listeners bind to loopback by default. Do not expose them directly to a network without a separately reviewed access-control boundary.

Report suspected vulnerabilities privately to the product owner. Keep SQLite files and backups private.

## Development

```sh
npm ci
npm test
```

The Node suite covers domain, MCP, transport, and SQLite behavior using synthetic data and disposable storage. The browser suite requires Chromium or Chrome and exercises the panel in a simulated MCP Apps host:

```sh
CHROMIUM_PATH=/path/to/chromium node tests/browser/panel-visual.mjs
```

Regenerate the local screenshots from the repository root with a Chromium or Chrome executable:

```sh
node tests/browser/panel-visual.mjs /path/to/chromium --capture main
node tests/browser/panel-visual.mjs /path/to/chromium --capture settings
node tests/browser/panel-visual.mjs /path/to/chromium --capture settings --theme light
```

The runtime ZIP packages compiled files from `dist/src`, the built `dist/panel.html`, and the runtime manifests, license, and notices. It excludes installed dependencies; the deployment procedure installs production dependencies from the lockfile. Run `npm run package:runtime:zip` after a successful build to create the ZIP under ignored `dist/`.

## License

Copyright 2026 Javier Linares Garcia.

Original Plan Tracker software is licensed under Apache License 2.0; see [LICENSE](LICENSE). Third-party components retain their own license terms and attribution; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

The Plan Tracker brand, logo, and original visual identity, including the Channel icon and its variants, are reserved by their owner and are not licensed under Apache-2.0. This reservation does not change permissions granted by third-party licenses.
