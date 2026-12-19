# Security Policy

## Supported Versions

Security fixes are published in new npm releases. Use the [latest npm release](https://www.npmjs.com/package/build-with-ai) to receive the current fixes.

---

## Local Workflow and Optional Network Requests

The default workflow generates prompts locally, keeps workflow state in the project's `.buildwithai/` directory, and requires no provider credentials. The CLI does not collect telemetry or upload project state in the background.

The CLI makes network requests when you choose features that need them:

- `init --template <https-url>` downloads a template from the supplied URL.
- `search [keyword]` fetches the community registry and filters the results locally. If you confirm initialization with a community template, the CLI downloads that template.
- `next --run` sends the generated prompt, which can include project decisions, to the configured AI provider. Hosted providers may require an API key. The local Ollama option does not require a hosted provider key. If you enable `--verify`, failed command output can be included in retry prompts.

---

## Reporting a Vulnerability

If you discover a security vulnerability in `build-with-ai`, please do **not** open a public GitHub issue.

Instead, please report the vulnerability privately by:

1. Opening a private security advisory on GitHub under the **Security** tab of the repository (`https://github.com/PicadoLabs/build-with-ai/security/advisories/new`).
2. Providing a detailed description of the vulnerability, steps to reproduce, and potential impact.

### What to Expect

- **Acknowledgment:** You will receive an acknowledgment of your report within 48 hours.
- **Assessment:** We will assess the vulnerability and develop a patch.
- **Release & Credit:** A patched release will be published to npm, and you will be credited in the release notes (unless you prefer to remain anonymous).

