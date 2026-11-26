<p align="center">
  <img src="public/icons/icon128.png" width="128" height="128" alt="Tarka icon: a copper geometric six-pointed star with a center dot">
</p>

<h1 align="center">Tarka</h1>

<p align="center">
  <b>An open-source AI browser agent built directly into Chrome's Side Panel.</b><br>
  Execute real multi-step workflows inside your own browser using local or cloud models, with code-enforced safety gates that keep you in control.<br>
  Chrome Manifest V3 · Ollama · NVIDIA NIM · Gemini · Claude · OpenAI · Custom APIs
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square"></a>
  <a href="public/manifest.json"><img alt="Chrome Manifest V3" src="https://img.shields.io/badge/Chrome-Manifest%20V3-orange?style=flat-square"></a>
  <a href="package.json"><img alt="Node.js >=22.18" src="https://img.shields.io/badge/Node.js-%3E%3D22.18-brightgreen?style=flat-square"></a>
  <a href="scripts/evalscan.mjs"><img alt="Zero Eval CSP Enforced" src="https://img.shields.io/badge/CSP-Zero%20Eval%20Enforced-blueviolet?style=flat-square"></a>
  <a href="SECURITY.md"><img alt="No telemetry, local storage" src="https://img.shields.io/badge/telemetry-none-2f855a?style=flat-square"></a>
</p>

<p align="center">
  <a href="https://github.com/preetdhanani/Tarka_browser_agent/releases"><b>Releases</b></a> ·
  <a href="SECURITY.md">Security Policy</a> ·
  <a href="DEVELOPMENT.md">Architecture</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<br>

<p align="center">
  <img src="assets/images/tarka-hero-workflow.png" alt="Tarka navigating microsoft/playwright v1.65.1 releases on GitHub inside Chrome and summarizing release highlights in a Markdown table using nvidia/nemotron-3.5-super-vl-120b-a12b" width="100%">
  <br>
  <sub>Navigating live GitHub releases (<code>microsoft/playwright</code>) and summarizing the top highlights into a clean table using <code>nvidia/nemotron-3.5-super-vl-120b-a12b</code>.</sub>
</p>

> [!NOTE]
> **Your browser, your keys, your confirmation.**
> Tarka runs inside your normal Chrome window rather than a cloud container.
> Passwords, card numbers, and one-time codes are never exposed to the model, risky actions wait for your click, and everything stays in local browser storage.

<p align="center">
  <a href="#highlights">Highlights</a> ·
  <a href="#work-inside-real-web-apps">Real Workflows</a> ·
  <a href="#manage-long-sessions">Sessions</a> ·
  <a href="#safety-enforced-in-code">Safety</a> ·
  <a href="#bring-any-model">Models</a> ·
  <a href="#how-its-built">How it's built</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="#license">License</a>
</p>

---

## Highlights

<table>
<tr>
<td width="33%" valign="top">

### Real Browser
Tarka operates inside Chrome's native Side Panel on the tabs you open.
It dispatches real mouse and keyboard events through `chrome.debugger` instead of brittle synthetic clicks, and reads compressed viewport elements rather than raw HTML.

</td>
<td width="33%" valign="top">

### Protected by Code
Security checks are enforced in extension code, not only in prompts.
Masked fields are redacted and blocked, payments and cross-origin submits pause for an action-bound card, and CAPTCHAs stop the run and hand control back to you.

</td>
<td width="33%" valign="top">

### Your Model
Run offline with Ollama, connect to NVIDIA NIM, Google Gemini, Anthropic Claude, OpenAI, or OpenRouter, or point Tarka at any OpenAI- or Anthropic-compatible endpoint.
Session history, keys, and redacted logs never leave your browser storage except in calls to the model you pick.

</td>
</tr>
</table>

---

## Work inside real web apps

Tarka navigates live pages, dismisses overlapping banners, fills and runs interactive editors, and extracts structured records into downloadable files (JSON, CSV, and Markdown tables).
During execution, you can inspect the step plan, pause or stop a run at any time, and review exact model call and token counts when the task completes.

<table>
<tr>
<td width="50%"><img src="assets/images/tarka-live-research.png" alt="Tarka Side Panel summarizing the Active LTS Node.js v26.13.1 Lithium release from nodejs.org using nvidia/nemotron-3.5-super-vl-120b-a12b"></td>
<td width="50%"><img src="assets/images/tarka-json-export.png" alt="Tarka Side Panel after extracting active Python release series from python.org/downloads/ with a downloadable releases.json file card and table"></td>
</tr>
<tr>
<td align="center"><sub>Open release pages on live sites and summarize key details cleanly.</sub></td>
<td align="center"><sub>Extract structured tables into downloadable JSON files (<code>releases.json</code>).</sub></td>
</tr>
</table>

---

## Manage long sessions

Tarka supports long-context models up to **1M tokens** (`1,000,000` tokens), reading context limits automatically from provider metadata or per-model overrides in Settings (for example `200K` or `1M`).
The composer displays a live usage ring with warnings at `70%` and `90%`, and lets you compact earlier turns into a structured summary whenever a conversation grows.

<table>
<tr>
<td width="50%"><img src="assets/images/tarka-context-card.png" alt="Context meter popover showing token usage against the configured context window and a Compact chat button"></td>
<td width="50%"><img src="assets/images/tarka-chat-compacted.png" alt="Chat compacted divider with an expandable summary of the prior turn including goal, answer, sites used, and files"></td>
</tr>
<tr>
<td align="center"><sub>Context meter popover with live token estimate and one-click compaction.</sub></td>
<td align="center"><sub>Compacted turn divider keeping goals, answers, and files organized.</sub></td>
</tr>
</table>

Behind the scenes, Tarka also compacts older tool outputs in fixed historical blocks so LLM providers keep prompt prefix KV-cache hits intact, and retains only the most recent `2` screenshots (`KEPT_PICTURES = 2`) in the active model history.

---

## Safety, enforced in code

The safeguards below live in the TypeScript modules and run even if a web page tries to trick the model with injected text.
Read the full threat model and disclosure process in [SECURITY.md](SECURITY.md).

<table>
<tr>
<td width="55%" valign="top">

- **Sensitive-field redaction and refusal:** Password, payment-card, and one-time-code fields are classified on every read (`[REDACTED: populated]`), blocked from `click` and `type`, and never fallback to synthetic DOM clicks.
- **Fail-closed screenshot masking:** Masked fields and unreadable cross-origin frames are covered before any screenshot capture, and the image is thrown away if the covers do not verifiably hold.
- **Action-bound confirmations:** Checkout, purchase, destructive controls, forms with masked fields, and cross-origin form submits pause with a confirmation card bound to the exact tool, arguments, tab, origin, and element ID.
- **Pre-press TOCTOU re-verification:** Right before every mouse press, Tarka asks the page to verify the target coordinates and compares the tab origin, aborting if content shifted or navigated underneath.
- **CAPTCHA and login handoff:** Bot-check and "verify you are human" elements are never clicked or typed into; the run stops and leaves the page for you.
- **Network and page boundaries:** Background `fetch_url` blocks loopback, private, link-local, and cloud-metadata addresses and follows no redirects (`redirect: 'manual'`); `chrome://`, `file:`, `chrome-extension://`, and Web Store pages are refused outright; key-bearing custom endpoints over plain HTTP require loopback or explicit opt-in; no `User-Agent` spoofing.
- **Zero remote code and redacted logs:** Built under strict MV3 CSP with build-time zero-`eval` / `Function` checking (`scripts/evalscan.mjs`), with all logs redacted before saving in `chrome.storage.local`.

</td>
<td width="45%" valign="top">

<p align="center">
  <img src="assets/images/tarka-logs-inspector.png" alt="Developer Logs tab in light mode showing structured agent step and model call JSON entries with Copy JSON and Download buttons" width="100%">
  <br>
  <sub>Developer Run Log with filter tabs and structured JSON inspection (sensitive fields redacted).</sub>
</p>

</td>
</tr>
</table>

---

## Bring any model

Switch providers at any time in **Settings** (`OpenRouter`, `Google Gemini`, `Ollama`, `OpenAI Official`, `Anthropic Claude`, `NVIDIA NIM`), fetch live model lists directly from your endpoint, or add any self-hosted `vLLM`, `SGLang`, `llama.cpp`, `LM Studio`, `LiteLLM`, or relay server through **Custom model API**.

<table>
<tr>
<td width="50%"><img src="assets/images/tarka-settings.png" alt="Tarka Settings tab in light mode showing Developer mode toggle, NVIDIA NIM provider, Base API URL, API key field, Fetch Models button, 1M context window input, step limits, and effort controls"></td>
<td width="50%"><img src="assets/images/tarka-custom-api.png" alt="Custom model API modal populated for Local vLLM showing Provider ID, Display name, live endpoint preview URLs, OpenAI Chat Completions and Anthropic Messages protocol selector, model list, and Save/Cancel actions"></td>
</tr>
<tr>
<td align="center"><sub>Settings tab: local or cloud providers, context window up to 1M+, and step limits.</sub></td>
<td align="center"><sub>Custom model API dialog supporting OpenAI Chat Completions and Anthropic Messages protocols.</sub></td>
</tr>
</table>

---

## How it's built

Tarka executes an explicit Model Context Protocol (MCP) perception-action loop between Chrome's background service worker and isolated-world content scripts:

```text
  1. Observe     DOMCompressor extracts viewport-ordered controls & page text;
                 frameAgent reads & masks nested frames
        |
        v
  2. Reason      Selected LLM receives compressed DOM, untrusted content wrappers,
                 and coordinate-space-matched click schema (pixels / 0-1000 / 0-1)
        |
        v
  3. Dispatch    Safety gates check target & origin -> CDP hardware mouse/key events
                 (selective DOM fallback only on controls like native <select>)
        |
        v
  4. Verify      Effect probe observes DOM or URL changes and settles before next turn;
                 stops cleanly with honest outcome: done / partial / blocked
```

- **Dual input engine:** Sends trusted `Input.dispatchMouseEvent` and `Input.dispatchKeyEvent` sequences via `chrome.debugger` with `Emulation.setFocusEmulationEnabled`, falling back to synthetic DOM dispatch only where needed (such as native `<select>` menus).
- **Viewport perception & off-screen search:** `DOMCompressor` orders interactive controls by visual viewport position with `WeakRef` handles (`[12]`) valid while attached between snapshots, while `find_element` scores off-screen candidates by text, ARIA label, placeholder, name, title, alt, href, and role.
- **Vision coordinate reconciliation:** `clickToolFor` adapts tool schema descriptions per model, converts `0-1` fractional and `0-1000` per-mille coordinates (Gemini, Nemotron VL, Qwen3-VL, GLM-4.xV) into viewport pixels, and snaps near-misses onto adjacent controls (`snapPoint`).
- **Quadratic HTML protection (`parse5`):** Before parsing with `parse5`, [src/background/research/htmlDocument.ts](src/background/research/htmlDocument.ts) drops start/end tags nested deeper than `512` levels (`MAX_DEPTH = 512`) in a linear tokenizer pass, and [src/background/research/htmlText.ts](src/background/research/htmlText.ts) omits non-content elements (`script`, `style`, `svg`, `iframe`) while extracting the title and plain text.
- **Search backends:** Built-in `web_search` supports DuckDuckGo HTML and user-configured SearXNG instances, wrapping all returned snippets and page bodies inside untrusted-content demarcation blocks.

For module boundaries and deeper architecture notes, see [DEVELOPMENT.md](DEVELOPMENT.md).

---

## Get started

### Requirements

- Google Chrome `116+` (or another Chromium-based browser with Chrome Side Panel support)
- Node.js `22.18` or higher and `npm` (required when building from source)

### Build and load from source

1. **Clone and install dependencies:**

   ```bash
   git clone https://github.com/preetdhanani/Tarka_browser_agent.git
   cd Tarka_browser_agent
   npm ci
   ```

2. **Build the extension:**

   ```bash
   npm run build
   ```

3. **Load into Google Chrome:**
   - Open `chrome://extensions` and enable **Developer mode**.
   - Click **Load unpacked** and choose the generated `dist/` folder.
   - Open a normal `https://` web page, click the Tarka toolbar icon to open the Side Panel, pick a provider and model in **Settings**, and enter a task.

### First-run notes

- **Open a normal webpage first:** Tarka cannot automate `chrome://` settings tabs, the Chrome Web Store, or an empty New Tab page.
- **Yellow debugging banner:** During an active run, Chrome displays `"Tarka AI Browser Agent started debugging this browser"` because Tarka sends real mouse and keyboard events via `chrome.debugger`; clicking **Cancel** stops and detaches the agent.
- **Model capabilities:** Use a model with reliable tool calling, plus vision support if you want screenshot-based coordinate clicks (such as `nvidia/nemotron-3.5-super-vl-120b-a12b`, Gemini, Claude, GPT-4o, or Qwen-VL).
- **Using Ollama?** Ollama blocks Chrome extensions with HTTP 403 unless allowed via `OLLAMA_ORIGINS`:

  ```bash
  OLLAMA_ORIGINS="chrome-extension://*" ollama serve
  ```

You can also download a prebuilt zip from [GitHub Releases](https://github.com/preetdhanani/Tarka_browser_agent/releases) when published, or build `dist/` from source above in under a minute.

---

## Contributing

Contributions are welcome.
Before opening a pull request, read:

- [CONTRIBUTING.md](CONTRIBUTING.md) for code style and pull request guidelines.
- [DEVELOPMENT.md](DEVELOPMENT.md) for architecture boundaries and build details.
- Run `npm run verify` locally before opening a PR to check syntax, types, unit tests, the production build, CSP eval scan, and zip packaging.

---

## License

Tarka AI Browser Agent is open-source software licensed under the [MIT License](LICENSE).
