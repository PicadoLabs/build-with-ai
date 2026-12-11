# Agent Guide

This file gives coding agents and contributors the project-specific context needed to make safe, reviewable changes. Follow it together with [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [SECURITY.md](SECURITY.md). If instructions conflict, follow the more specific guidance for the files being changed and preserve the project's documented behavior.

## Project at a glance

`build-with-ai` is a Node.js command-line tool that guides a project through a sequence of engineering prompts. It stores workflow state locally in `.buildwithai/`, renders prompts from built-in or user-supplied templates, and provides optional AI-provider, registry, dashboard, and MCP features.

Core design expectations:

- Keep the default workflow local and usable without AI-provider credentials.
- Network access is feature-specific and should happen only when the user invokes a feature that needs it (for example, remote templates, registry search, or an explicitly configured provider).
- Treat project files as user data. Commands must not overwrite, remove, or rewrite application files without clear user intent and an appropriate confirmation or preview.
- Keep workflow state in the project’s `.buildwithai/` directory and preserve the existing credential precedence (explicit option, environment variable, then the project-local gitignored `.buildwithai/.env`, where applicable). Never log credentials or include them in generated prompts, exports, or error messages.
- Preserve existing projects and their state. Changes to persisted formats must be backward compatible or include a safe migration path.
- Prefer small, focused changes that fit the existing CommonJS approach. Avoid adding runtime dependencies unless they are needed and justified.

## Repository map

- `bin/cli.js` — CLI commands, options, orchestration, and user-facing flows.
- `lib/` — command implementation and shared behavior. Notable areas include `state.js` (local state), `template.js` and `promptEngine.js` (template loading and prompts), `aiClient.js` (optional provider execution and generated-file handling), `dashboard.js` (local dashboard server), `mcp.js` (MCP server), `export.js` and `rules.js` (exports and editor rules), and `mergeDriver.js` (Git merge support).
- `templates/` — built-in JSON workflow templates and the template registry index.
- `tests/` — Node-based unit/integration tests; `e2e-test.js` exercises a beginner workflow.
- `.github/workflows/` and `.github/scripts/` — CI, release workflows, and repository validation scripts.
- `.githooks/` — local commit hooks for formatting, linting, and commit message checks.

When a behavior belongs to a shared library module, implement it there and keep `bin/cli.js` focused on command wiring. Follow existing module exports and test conventions.

## Making changes safely

1. Read the affected implementation and its tests before editing. Search for all callers of a changed function or persisted field.
2. Keep the change scoped to the requested behavior. Avoid unrelated cleanup, broad rewrites, and new dependencies unless the change requires them.
3. Preserve CLI compatibility: command names, flags, exit behavior, output that scripts may consume, and documented defaults should not change accidentally.
4. Validate user-controlled paths, URLs, template data, and generated file destinations at the point they enter the system. Resolve filesystem paths carefully; lexical checks alone do not defend against symlinks.
5. For writes, preserve existing content when the feature promises a merge or update. Use atomic or guarded writes where appropriate, and make failure messages actionable without exposing sensitive values.
6. Keep state local under `.buildwithai/` and preserve the current shared-by-default behavior plus optional branch-scoped storage. Do not store transient state in global locations or silently migrate/delete a user’s `.buildwithai/` data.
7. Add or update focused tests for behavior changes, edge cases, error paths, and supported platforms where relevant. Tests must use temporary directories and clean up after themselves.
8. Update user-facing docs, help text, examples, and templates when behavior or supported options change. Keep security and network claims precise and aligned with the code.

### Templates and generated prompts

- Built-in templates are JSON. Keep their schema consistent with the template loader and validation tests.
- Preserve prompt IDs and context keys when possible; downstream steps may rely on them.
- Keep `requires`, `writes`, and interpolation placeholders accurate. Avoid adding steps that assume information the workflow has not collected.
- Generated prompts should be explicit, actionable, and free of hidden assumptions. Do not place credentials or private local data into prompt text.

### Optional provider and generated-file features

- Keep provider calls opt-in and use the existing configuration precedence and timeout/error-handling patterns.
- Never send source files, decisions, or project state unless the user explicitly invokes a feature that sends the relevant content to their configured provider.
- Treat model output and file paths as untrusted input. Enforce project boundaries, handle symlinks, reject unsafe targets, and protect `.git/`, `.buildwithai/`, credentials, and dependency directories as appropriate to the operation.
- Do not weaken confirmation, preview, or overwrite safeguards for autonomous or batch operations.

## Style and repository conventions

- Runtime code uses CommonJS, semicolons, single quotes, two-space indentation, and Prettier settings from `.prettierrc`.
- Follow the nearby code’s naming, error handling, and export patterns. Avoid introducing TypeScript or a new framework for a localized change.
- Use clear, professional wording in CLI output and docs. Follow the repository’s contribution rules for commit/PR titles and its documented no-emoji policy.
- Keep comments focused on rationale, invariants, and non-obvious edge cases rather than restating code.
- Do not edit generated or user project files as part of repository maintenance unless specifically required.

## Verification

Install dependencies with `npm ci`. Run the checks relevant to the change; for code changes, the standard CI checks are:

```bash
npm run format:check
npm run lint
npm test
npm run test:e2e
```

Other available checks include `npm run test:all`, `node .github/scripts/validate-yaml.js`, and `npm pack --dry-run`. If a check cannot be run, report which one and why; do not claim it passed. For documentation-only changes, inspect the diff and any affected links/examples; do not run unrelated suites just to create activity.

## Pull requests and commits

- Use a focused branch and a Conventional Commit PR title in the form `<type>(<scope>): <short imperative description>`; see [CONTRIBUTING.md](CONTRIBUTING.md) for allowed types and details.
- Link the related issue when applicable and describe user-visible behavior, compatibility or state impacts, and verification performed.
- Keep commits reviewable. Do not include unrelated formatting, generated files, secrets, or local `.buildwithai/` data.
- Use the repository PR template and satisfy its checks before requesting review.

## Security-sensitive work

Do not publish vulnerability details in a public issue. Follow [SECURITY.md](SECURITY.md) to report vulnerabilities privately. When a task touches network behavior, credentials, path handling, generated files, the local dashboard, MCP, or persisted state, consider the relevant trust boundary and add a focused regression test where feasible.
