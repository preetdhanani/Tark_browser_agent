# Contributing to Tarka AI Browser Agent

Thank you for your interest in contributing to **Tarka AI Browser Agent**!

## How to Contribute

### 1. Reporting Bugs
* Check existing GitHub Issues to see if the bug has already been reported.
* Open a new issue with detailed steps to reproduce, expected behavior, browser logs, and system details.

### 2. Suggesting Features
* Open an issue with the tag `enhancement`.
* Clearly describe the proposed feature and why it would be beneficial to users.

### 3. Pull Requests
1. Fork the repository: `https://github.com/preetdhanani/Tarka_browser_agent.git`
2. Create your feature branch: `git checkout -b feature/amazing-feature`
3. Commit your changes: `git commit -m 'Add amazing feature'`
4. Push to the branch: `git push origin feature/amazing-feature`
5. Open a Pull Request on GitHub.

## Development Setup

See **Get started** in [README.md](README.md) to load the unpacked extension.
Run `npm run build` after each code change, and load the `dist/` folder in Chrome, not the repository folder.
Once it's loaded, open any webpage, open the Tarka Side Panel, and test your changes there before opening a PR.

## Code Guidelines
* Keep the page snapshot light: the element list is capped at 120 elements and the page text at 4,500 characters (`src/content/domCompressor.ts`, `src/content/pageText.ts`), so a change that grows what is sent to the model needs a reason.
* Run `npm run check` (syntax of the plain JS files) and `npm run typecheck` (the TypeScript files) before submitting PRs.
* Follow standard ES6 module imports, and write every relative import with the file's extension (`./parse.ts`).
  Node runs the TypeScript files without a build step, so it cannot guess an extension.
  `tests/importSpecifiers.test.ts` fails on an import that names a file that is not there exactly as written.
* Run `npm test` before submitting a PR (see [DEVELOPMENT.md](DEVELOPMENT.md) for details).
* For bug-fix PRs specifically, it is recommended practice (not a hard requirement for every PR - a new feature test does not need this) to write a regression test, then briefly `git stash` the fix and confirm the new test actually fails, before finalizing.

## Architecture today

The agent is the MCP tool loop: `AgentRunner` (one per tab) drives `TarkaMCPClient`, which calls the model and executes the chosen tools through `TarkaMCPServer` and the browser layer (`chrome.debugger` CDP for trusted input, content scripts for reading).
The shared core, provider integration, input dispatcher, and runner in `src/` are TypeScript, with their tests.
The content scripts and the side panel are plain JavaScript ES modules, and the extension is built with Vite (`npm run build`).
Put new agent logic into the MCP client and server, not into a graph engine: there is no LangGraph or `AgentEngine` any more.
The `node --check` guideline above covers the plain-JavaScript files; the TypeScript sources are covered by `npm run typecheck`.
