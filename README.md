<picture>
  <source media="(prefers-color-scheme: dark)" srcset="packages/ui/src/brand/w-icon-on-dark.svg">
  <img src="packages/ui/src/brand/w-icon.svg" alt="Wrenly" width="52">
</picture>

# Wrenly

[![CI](https://github.com/usewrenly/wrenly/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/usewrenly/wrenly/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-93745e)](LICENSE)
[![Public beta](https://img.shields.io/github/v/release/usewrenly/wrenly?include_prereleases&label=beta)](https://github.com/usewrenly/wrenly/releases)
[![Discord](https://img.shields.io/badge/Discord-Join%20community-5865F2?logo=discord&logoColor=white)](https://discord.gg/duutpEmq9j)

**An open-source, self-hosted, multistack AI app builder.**

Build full-stack web applications with your team, the models you choose, and infrastructure
you control. Describe an app or attach a reference, refine it through conversation, inspect
its source, verify it in an isolated Docker preview, and deploy it on your own server.

[Get started](https://usewrenly.org/docs/guides/installation) ·
[Demos](https://usewrenly.org/resources) ·
[How it works](https://usewrenly.org/docs/architecture/overview) ·
[Roadmap](https://usewrenly.org/docs/roadmap) ·
[Discord](https://discord.gg/duutpEmq9j) ·
[Contribute](CONTRIBUTING.md)

> **Public beta (`v0.1.0-beta.9`).** Check the
> [release notes](https://github.com/usewrenly/wrenly/releases) and known limitations before
> relying on it. Vue, Django, external Figma/MCP connectors, and additional deployers are
> roadmap work.

![Wrenly home workspace with reference attachments, voice dictation, model and stack selectors, and GitHub import](.github/assets/wrenly-screens.png)

## Watch it work

| Stack | Walkthrough | What it shows |
| :--- | :--- | :--- |
| **Self-Hosted Setup (`v0.1.0-beta.9`)** | [Full Linux Setup Walkthrough (7:42)](https://youtu.be/bxu9Pg_ErQc) | One command (`bunx @wrenly/cli`) to Gitea, private registry, Coolify, Production PostgreSQL 17 (TLS), SSH verification & Ollama |
| **GitHub Workflow (All Stacks)** | [Import Repo, Docker Edit & Reviewed PR (5:49)](https://youtu.be/quuN-EeRxM0) | Register an encrypted GitHub App, import an existing repo at an exact commit, edit safely in isolated Docker + Postgres, and push a clean branch without touching main |
| **Laravel 13 + Inertia React** | [Obsidian Notes (2:48)](https://youtu.be/1Ryu9YxgBYY) | Design screenshot to isolated FrankenPHP + PHP 8.4 build, Artisan migration gating, and Coolify deploy |
| **Next.js 16 + Drizzle** | [Folio Notes App (2:44)](https://youtu.be/e5MazgLS7Ho) | Single prompt to isolated Docker build, Dev/Prod PostgreSQL migration review, preview, and Coolify deploy |

Browse all walkthroughs and guides at **[usewrenly.org/resources](https://usewrenly.org/resources)**, or inspect the generated demo repos: [obsidian-notes-laravel-demo](https://github.com/usewrenly/obsidian-notes-laravel-demo) and [folio-notes-nextjs-demo](https://github.com/usewrenly/folio-notes-nextjs-demo).

## Built around your choices

- **Multistack by design.** Start with **Next.js 16** and **Laravel 13** (`FrankenPHP` + `PHP 8.4`) end-to-end today, and extend to additional frameworks via MCP. Vue and Django are planned.
- **Your models.** Connect local **Ollama**, OpenAI-compatible APIs, or opt-in local CLI providers (`codex`, `claude`, `gemini`) server-side in Settings. Zero telemetry and no browser-to-AI calls.
- **Development & Production PostgreSQL.** Separate project databases with verified backups, migration rehearsal, and explicit review before applying schema changes to Production.
- **A place for your team.** Better Auth accounts, owner-managed invitations, private-by-default sharing, `Owner` / `Editor` / `Viewer` roles, plus **Plan mode**, drafts, and reusable **Skills**.
- **References, voice & inspection.** Attach screenshots or short text documents alongside prompts, use opt-in local Whisper speech-to-text, and run isolated Laravel Boost / Next.js DevTools MCP inspection.
- **Source you can keep.** Saved revisions, revision-safe edits, ZIP export, plus GitHub repository import and reviewed branch push.
- **Infrastructure you control.** Isolated Docker execution (`2 vCPU`, egress blocked during validation) and private artifact promotion starting with Gitea, a private image registry, and Coolify. Additional deployers are planned.

## Run Wrenly

### Host requirements

| Requirement | Minimum specification |
| :--- | :--- |
| **Platform** | Linux `x86_64` |
| **Runtime** | Bun `1.3.14+`, Node.js `24+` |
| **Containers** | Docker Engine with Compose v2 |
| **System utility** | `util-linux` (`flock`) |
| **Disk space** | `10 GiB` free |

### Guided CLI installer

Start a local or self-hosted instance with a single command:

```bash
bunx @wrenly/cli

# or with npm / pnpm / yarn:
npx @wrenly/cli
pnpm dlx @wrenly/cli
yarn dlx @wrenly/cli
```

Only the person operating the instance installs it; invited teammates open its browser
address and sign in. Running without arguments launches the interactive wizard.

### Opt-in wizard flags

| Flag | Enables |
| :--- | :--- |
| `--previews` | Isolated Docker preview containers |
| `--laravel` | Laravel 13 (`FrankenPHP` + `PHP 8.4`) sandbox runtime |
| `--inspection` | Isolated MCP framework inspection (Laravel Boost / Next.js DevTools) |
| `--dictation` | Local Whisper voice-to-text dictation |
| `--databases` | Managed Development PostgreSQL for generated apps (Production uses a separate server guide) |
| `--local-cli-providers` | Enable signed-in host CLI model providers (`codex`, `claude`, `gemini`, `agy`) |

See **[Guided CLI Installer](https://usewrenly.org/docs/guides/guided-installer)** for
lifecycle commands, or follow **[Manual Source Install](https://usewrenly.org/docs/guides/installation)**
to run directly from a Git checkout. [Previews](https://usewrenly.org/docs/guides/local-previews)
and [publishing](https://usewrenly.org/docs/guides/publishing-setup) also have dedicated guides.

Self-hosting requires no external Wrenly account. Prompts and context go only to the model
provider you configure; choose a local model for fully local inference.

## Make it better

Start with the [contributor guide](CONTRIBUTING.md) and
[repository map](https://usewrenly.org/docs/architecture/project-structure).
Report reproducible bugs through Issues and suspected vulnerabilities through the
[private reporting process](SECURITY.md). AI-assisted contributions follow [AGENTS.md](AGENTS.md).

[Apache-2.0](LICENSE). Third-party assets retain the notices beside their source.
Built by James Kamwendo and the Wrenly community.
