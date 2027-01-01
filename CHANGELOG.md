# Changelog

All notable changes to `build-with-ai` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Added
- **Non-Interactive Project Initialization:** `init` accepts `--yes/-y`, `--name`, `--level`, and `--idea`, enabling zero-prompt setup in CI, Docker, devcontainers, and coding agents. `--yes` fills missing values from documented defaults (`web-app`, current directory name, `Intermediate`, and a generic project idea), and stdin is never read.
- **Built-in Template Selection via `--template`:** `--template` now accepts a built-in template ID (for example `--template saas-mvp`) alongside local file paths and HTTPS URLs.
- **MCP Prompts and Resources:** the MCP server now implements `prompts/list`, `prompts/get`, `resources/list`, and `resources/read`. Workflow steps are exposed as prompts (`build-with-ai` for the current step, `step-N` for each step), and `context.json` is exposed as the `buildwithai://context` resource. The `initialize` response advertises the `prompts` and `resources` capabilities.
- **Headless Re-Initialization Guard:** a non-interactive re-init exits 1 with a `--force` hint instead of overwriting an existing workflow. `--force` replaces state only after the template loads and every value validates.
- **Project and Template Validation:** `validate` checks project state and template dependencies; `template new` scaffolds a template and `template lint` validates its schema and context contracts (#240, #249).
- **Next.js App Router Template:** added a production workflow for Next.js applications (#324).
- **Local Browser Dashboard (`ui`):** view workflow progress, phases, decisions and archived responses, or export documentation and editor rules, on localhost (#237).
- **Multi-Agent Execution and Verification:** `next --run --pipeline architect,coder,reviewer` supports a multi-agent pipeline. `--verify <command>` and `--max-retries` run an optional local check and retry failing steps without marking them complete (#245, #251).
- **Context Budget Estimates:** autonomous mode warns about prompt sizes approaching or exceeding a model's context window, and `next --json` exposes the estimate (#239).
- **Expanded MCP Tools and Sampling:** added `undo_step`, `export_rules`, and `init_project`. Sampling-capable clients also expose `execute_step_sampled`, with a dry-run option and the client's own model instead of a provider key (#238, #248).
- **Structured Git Merge Driver:** `git-setup` registers a three-way merge driver for `.buildwithai/context.json`, keeping unresolved conflicts recorded in valid JSON (#250).
- **Architecture, Agent and Skill Exports:** `export` generates `ARCHITECTURE.md` and `AGENTS.md`; `--skill` adds `SKILL.md`. Rules export synchronizes its managed block in `AGENTS.md` and supports decision filtering via `rules.config.json`. Existing `ARCHITECTURE.md`, `AGENTS.md`, and `SKILL.md` are preserved by document export unless `--force` is given (#225, #247, #304).
- **Prompt Output Contract:** generated prompts request complete implementations, and autonomous or clipboard-based steps warn about common omitted-code and placeholder markers (#303).

### Changed
- **Interactive Prefill:** in a terminal, supplied flags prefill the matching prompts while missing values are still asked.
- **Workspace Template Cleanup:** re-initializing with a built-in template removes a stale `.buildwithai/template.json`, so later commands cannot resolve a previous custom template.
- **Node.js Support:** requires Node.js 22 or newer, with CI covering Node.js 22, 24 and 26 (#305).
- **Model Defaults:** refreshed model capability aliases and the default Anthropic and Gemini models while retaining user overrides (#275, #308).

### Fixed
- **Fail-Fast on Partial Flags:** when stdin is not a terminal and only some init values are supplied, `init` exits 1 with the missing flag names instead of waiting for input that will never arrive.
- **Decision Parsing of Bold Colons and Wide Tables:** `parseDecisions` now extracts `- **Key:** Value` pairs (colon inside the bold markers) and reads key/value from the first two cells of Markdown decision tables with extra columns (e.g. Rationale), instead of dropping those rows.
- **Existing BUILD_LOG.md on Export:** `export` keeps a `BUILD_LOG.md` that it did not generate, unless `--force` is used, and `--dry-run` shows it as preserved.
- **Clean Machine-Readable Output During Recovery:** the warning printed when a corrupted `state.json` or `context.json` is restored from a snapshot now goes to stderr instead of stdout, so `status --json`, other piped output and the MCP stream stay valid.
- **Autonomous File Validation:** skip truncated generated file blocks and check syntax before writing (including JSX in JavaScript files), with `--force` available for invalid syntax; reject malformed or unsafe template `targetFiles` values, and catch unknown project keys in `template lint` (#234, #266, #276, #331).
- **Autonomous Undo and Rejection:** save a snapshot before autonomous steps; rejecting a review cancels the step instead of advancing it (#243, #286).
- **State Recovery:** archive corrupt state or context JSON and restore from the latest valid snapshot when one is available; undo the most recently modified snapshot (#201, #242).
- **Branch-Scoped Configuration:** editor rules, provider environment settings and model aliases now read from the active branch's storage directory when branch scoping is enabled (#267, #301).
- **Decision and Response Parsing:** recognize numbered decisions and Markdown tables, strip fences from JSON responses, and normalize CLI/MCP decisions under the `decisions` namespace without duplicating it (#203, #224, #226, #262, #265).
- **CLI Validation and Input:** validate step numbers in `jump` and `history`, show consistent uninitialized-workspace guidance, and handle multiline input in interactive `done` (#241, #283, #284).
- **Documentation Exports:** generate setup instructions appropriate to non-Node.js projects and recognize alternative authentication decision keys (#205, #208).
- **Provider Compatibility:** correct the OpenAI-compatible Groq API endpoint and omit unsupported temperature settings for OpenAI reasoning models (#193, #319).
- **Clipboard Fallback:** try OSC 52 when clipboardy cannot write a step prompt (#244).

### Security
- **Remote Template Downloads:** `init --template <url>` now rejects `http://` URLs, redirects to non-HTTPS URLs, and responses larger than 1 MB.
- **Generated File Boundaries:** reject generated writes escaping the project through symlinks, and protect CI workflows, Git hooks and the root environment file from model-generated writes (#207, #274).
- **Dependency Security:** update the transitive `cross-spawn` dependency to 7.1.2 to address published advisories (#307).
- **Static Analysis:** add a CodeQL workflow for JavaScript (#320).

---

## [1.4.0] - 2026-10-29

### Added
- **BYOK Autonomous Execution Engine (`next --run`):** Opt-in autonomous model execution supporting OpenAI, Anthropic, Gemini, DeepSeek, Groq, Together, and local Ollama. Generates file diff previews with `--review`, parses generated files and decisions, writes changes safely, and automatically gitignores `.buildwithai/.env`.
- **Native Model Context Protocol (MCP) Stdio Server (`mcp`):** Exposes `get_workflow_status`, `get_active_prompt`, `complete_step`, and `get_context` tools via standard JSON-RPC 2.0 stdio protocol for AI editor agents (Cursor, Windsurf, Claude Code) and Claude Desktop.
- **Undo Snapshots & Rollback (`undo`):** Pre-step snapshots stored in `.buildwithai/snapshots/` enable rolling back step counters, restoring previous `context.json` decisions, and deleting step history files.
- **Editor Rules Synchronization (`export --rules`):** Exports and synchronizes recorded architectural decisions into `.cursorrules`, `.cursor/rules/project-decisions.mdc`, `.windsurfrules`, `CLAUDE.md`, and `.github/copilot-instructions.md`, preserving custom instructions outside the managed block.
- **Interactive Configuration Editor (`config`):** Interactive key picker and editor to browse and update stored decisions with automatic JSON parsing and validation.
- **Community Template Registry Search (`search`):** Query remote community templates from registry and initialize projects with single-click workflow templates.
- **Branch-Scoped Storage (`BUILD_WITH_AI_BRANCH_SCOPED=1`):** Optional environment flag to isolate project state, context, and history per git branch under `.buildwithai/branches/<branch-name>/`.
- **Pre-Flight Target Files Verification:** Soft check on step target files and git status changes during `done`.
- **Heuristic Clipboard Decisions Parsing (`done --from-clipboard`):** Automatically extract structured decisions directly from clipboard responses.
- **Model Capability Aliasing (`models`):** Dynamic model capability mappings and command to inspect recommended models for engineering tasks.

### Changed
- **Safe Interactive Prompts (`safePrompt`):** Replaced direct prompt handling with graceful SIGINT / Ctrl+C cancellation exiting with code 130.
- **Workspace Template Persistence:** Custom local and remote templates persist to `.buildwithai/template.json` for offline resolution across all commands.
- **Export Conflict Safety:** Safeguards existing `README.md` on export by offering `README.ai.md` fallback unless `--force` is supplied.
- **Windows Console Glyphs:** Added UTF-8 detection and ASCII fallback glyphs for legacy Windows CMD consoles.
- **CI & Label Taxonomy:** Migrated PR auto-labeler to scoped taxonomy (`type:*`, `area:*`, `priority:*`, `status:*`).

### Fixed
- **Language-Tagged Markdown Fences Parsing:** Normalized CRLF and permitted language identifiers on code fences in `parseFileBlocks` (#184, #204).
- **Security Path Traversal Restrictions:** Blocked autonomous model writes to `.git`, `.buildwithai`, `node_modules`, and parent directories (#179).
- **Unprefixed Decisions Parsing:** Supported unprefixed and nested keys in autonomous decision blocks (#177, #202).
- **CLI Cancel Exit Codes:** Ensured proper non-zero exit codes on user cancellations and custom template fetch aborts (#194, #200).
- **Step Snapshot Cleanup:** Reverted context decisions and cleaned pending snapshots on step cancellations and validation failures (#167, #176).
- **Completed Steps Deduplication:** Fixed progress bar calculation by deduplicating completed step counts (#163, #178).
- **Atomic File Writes on Windows:** Added retry logic for transient Windows file locks during atomic JSON updates (#86).
- **Context Path Security:** Prevented prototype pollution in context builder helpers (#82).

---

## [1.3.0] - 2026-10-03

### Added
- **Electron Desktop App Template:** Added full 12-step desktop application workflow template (`templates/electron-app.json`) covering IPC, Vite, React, and electron-builder.
- **Automated Template Schema & DAG Validator:** Zero-dependency template and Context DAG validation engine (`lib/validator.js`) ensuring contract safety.
- **CI/CD Static Analysis Pipeline:** Added ESLint and Prettier automated checks across Node 18, 20, and 22 in GitHub Actions (`.github/workflows/ci.yml`).
- **Automated GitHub Release Drafting:** Integrated tag-based automated release and changelog drafting workflow (`.github/workflows/release.yml`).
- **Custom Template Documentation:** Added explicit usage examples for local and remote JSON templates via `--template <path|url>`.

### Fixed
- **Hero Templates Variable Contract:** Audited and resolved missing global variable prerequisites across all built-in hero templates.
- **Resume Edge Cases:** Hardened `build-with-ai resume` handling for completed workflows and unreadable state files.
- **Remote Loading Reliability:** Ensured network timeout and stream error recovery on remote template fetching.

---

## [1.2.0] - 2026-09-19

### Added
- **Discord Bot Workflow:** Added comprehensive 12-step guided template (`templates/discord-bot.json`).
- **History Inspection Command:** Added `build-with-ai history [stepNumber]` to inspect recorded step markdown files with ISO timestamps.
- **Status Metrics Dashboard:** Enriched `build-with-ai status` with Time Elapsed, Last Updated age, Decisions Count, and Export Readiness.
- **Export Enhancements:** Added `--out-dir` / `-o` custom output directory support and `--dry-run` non-destructive preview mode.
- **Template Discovery:** Added `build-with-ai list --search <query>` and `list --json`.
- **Clipboard Controls:** Added `--no-copy` opt-out and non-interactive `next --raw` / `next --json`.

### Changed
- **Atomic Persistence:** Upgraded state and context persistence in `lib/state.js` to use atomic temp-file write and rename (`writeJsonAtomic`).
- **CI Reliability:** Enhanced test runner to strictly exit with non-zero status code on E2E assertion failures.
- **License:** Updated project licensing to Apache License 2.0.

---

## [1.1.1] - 2026-08-29

### Changed
- Standardized project licensing under Apache License 2.0.
- Redesigned documentation and repository URLs to align with PicadoLabs ecosystem.
- Normalized repository line endings via `.gitattributes`.
- Verified and updated documentation assets for open-source registry readiness.

---

## [1.1.0] - 2026-08-29

### Added
- **New CLI Commands:**
  - `build-with-ai context [key]`: Inspect all recorded decisions or look up a specific dot-notation key.
  - `build-with-ai set <key> <value>`: Modify any decision directly in `context.json` on the fly.
  - `build-with-ai jump [stepNumber]`: Jump directly to any step number with an interactive step picker fallback.
  - `build-with-ai next --raw`: Output only the prompt string for piping directly into other CLI utilities or scripts.
  - `build-with-ai next --json`: Output structured JSON data of the active step.
- **Enhanced Step Banners:**
  - Added `PHASE`, `RECOMMENDED AI`, and `TARGET FILES` fields to step displays for clearer developer guidance.
- **Custom Template Loading:**
  - Added `--template <path-or-url>` flag to `init` command, supporting local `.json` files and remote HTTPS URLs.
- **5 New Workflow Templates:**
  - `saas-mvp.json` (15 steps): Modern SaaS with Next.js 14, Supabase, Stripe, and Resend.
  - `mobile-app.json` (15 steps): Cross-platform mobile development with React Native, Expo Router, and EAS Build.
  - `flutter-app.json` (16 steps): Cross-platform mobile development with Flutter, Dart, and Supabase/Firebase.
  - `chrome-extension.json` (12 steps): Browser extensions using Manifest V3, Vite, and React.
  - `ai-agent.json` (14 steps): AI Agent & RAG Pipeline with LangChain, vector databases, and FastAPI/Express.
- **Open Source Governance:**
  - Added GitHub Actions CI multi-OS testing matrix (`ubuntu`, `macos`, `windows`).
  - Added issue templates, PR template, Dependabot, Code of Conduct, and Security policy.

### Changed
- Upgraded root interactive menu to include `context` and `jump` quick actions.
- Enriched `web-app.json` (23 steps) and `rest-api.json` (10 steps) with `targetFiles` and `recommendedAI` metadata.

---

## [1.0.2] - 2026-08-25

### Changed
- Packaging and documentation polish for npm publication readiness.
- Fixed clipboard fallback handler to support both ESM and CommonJS exports.
- Stripped extraneous logging and emojis for cleaner terminal display.

---

## [1.0.0] - 2026-08-25

### Added
- Initial release of `build-with-ai`.
- Zero-API, local-first workflow engine.
- 10 core commands: `init`, `next`, `done`, `back`, `status`, `resume`, `export`, `list`, `reset`, and root interactive launcher.
- Automatic context injection with dot-notation placeholders (`{{decisions.database}}`).
- Full-Stack Web App (`web-app.json`) and Backend REST API (`rest-api.json`) templates.
- Markdown documentation generator (`export` for `README.md`, `BUILD_LOG.md`, `CONTEXT.md`).

