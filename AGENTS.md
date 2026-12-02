# Working on MCPatchrunner

Read `docs/Business.md`, `docs/product.md`, `docs/behavior.md`, `docs/decisions.md`, `docs/Milestones.md`, and the issue before starting. Confirm current state rather than treating draft documents as implemented behavior. Product owner and maintainer: Vlad Durdeu.

## First outcome

Keep the basic workflow simple: configure public GitHub repositories and CurseForge project IDs, poll published releases/files, baseline without sending old releases, persist seen IDs, and post new versions with source changelogs and links. The bot runs on the homelab. Preserve optional Luna-to-Terra writing, Discord commands, CLI and passworded dashboard as product requirements; deliver them in small independently reviewable slices. Match platform releases only when reliable; otherwise send separate posts. Never invent release claims.

## Issues and pull requests

- One issue at a time; one focused PR per issue. State the intended outcome, scope, non-goals, dependencies and meaningful acceptance checks. If an issue already has an approved plan, follow it unless evidence shows it needs correction.
- Keep each issue description and PR description at or below **1,000 lines**, including checklists and code blocks. Write concise text; link to durable specifications rather than pasting full files or lengthy logs.
- Each issue's implementation and its resulting PR must be at most **1,000 changed text lines in total, additions plus deletions**, across all commits compared with the PR base. Include tests, documentation, generated code and lockfiles in that count; no silent exclusions. A binary change has no line count: report its size and purpose separately and keep it reviewable. If projected or actual changes exceed the cap, split the work before submitting, using dependent issues and PRs. Do not disguise an oversized change across PRs that cannot be independently reviewed.
- Report the base and head commit, lines added/deleted, scope, tests run and outcomes, and what was not verified. Use `git diff --numstat <base>...HEAD`; sum the numeric added and deleted columns. For an issue spanning multiple PRs, the total of their relevant text diffs must remain within the issue cap; otherwise split the issue. The cap is a maximum, not a target.
- Prefer small vertical slices and no speculative abstractions. Review user-facing claims, error handling, security and duplicate announcements. Do not copy TaxOwl's finance-specific checks into this project.
- Never commit tokens, credentials or private release information. Treat source changelogs as data, limit Discord mentions, and preserve the original source link. Do not assert that a real provider or model works without an actual integration test.

## Open decisions

The owner selected TypeScript, React and Material UI. External integrations are mocked for now; do not call real provider APIs. API credentials and provider entitlements remain undecided. The project is MIT licensed. Record evidence and resolve reversible local choices within scope; do not pretend unresolved live integrations were tested.
