# Live proof runbook

This is the owner runbook for the controlled, non-production proof harness. Do not run it against the production community server or a production database. The harness creates its own temporary state database and refuses to run when `DASHBOARD_DB` is set.

## 1. Create the throwaway GitHub repository

Create a private-or-public throwaway repository whose name contains `test`, then make it public while the proof runs because the live GitHub reader refuses private/unclassified repositories:

```sh
gh repo create <owner>/mcpatchrunner-live-test --public --add-readme
```

The repository needs one initial commit (the README above) so release tags can be created. The harness creates only `harness-*` releases/tags and deletes those releases/tags in cleanup. It never deletes Discord messages; they remain as evidence.

## 2. Create the Discord test application and server

1. Create a Discord application and bot in the Discord Developer Portal.
2. Reset/copy the bot token into a local secret store; never commit it.
3. No privileged gateway intents are needed.
4. Invite the bot with scopes `bot` and `applications.commands` and permissions **View Channel** and **Send Messages**. Do not grant administrator or mention-everyone permissions.
5. Create a disposable test server with two channels: one for release evidence and one for alerts. Copy both channel IDs.
6. Optionally copy the guild ID and, for the inaccessible-channel case, create or identify another test channel the bot cannot access and copy its ID.
7. Keep the production community server out of this configuration.

## 3. Required environment

Put these in `.env` or export them for the proof shell. Values shown here are names only, not examples to reuse:

```text
DISCORD_BOT_TOKEN=<bot token>
DISCORD_TEST_CHANNEL_ID=<evidence channel snowflake>
DISCORD_ALERT_CHANNEL_ID=<alert channel snowflake>
DISCORD_GUILD_ID=<optional guild snowflake for jump links>
GITHUB_TEST_REPO=<owner>/<name containing test>
CURSEFORGE_API_KEY=<CurseForge Core key>
GITHUB_TOKEN=<optional read-only GitHub token>
```

Optional:

```text
DISCORD_NOACCESS_CHANNEL_ID=<test channel the bot cannot access>
CF_PROOF_WAIT=1
LIVE_PROOF_CONFIRM_REPO=<exact owner/name override when the repo name cannot contain test>
```

Safety requirements:

- `DASHBOARD_DB` must be unset or empty. The harness always uses a fresh temporary database.
- `DISCORD_ALLOW_ANY_CHANNEL` must not be `1`.
- `GITHUB_API_BASE`, `CURSEFORGE_API_BASE`, `DISCORD_API_BASE` and `OPENAI_API_BASE` must be unset for a real proof; they are local-stub overrides only.
- `gh auth status` must succeed for an account allowed to create releases in the throwaway repository only.
- Without `CURSEFORGE_API_KEY`, the CurseForge checks are explicitly `not-tested` and the result remains incomplete.
- `CF_PROOF_WAIT=1` only polls for a genuinely new public file for a bounded time; the harness never uploads or fabricates one.

## 4. Validate the individual live seams first

Run them in this order and resolve failures before the full proof:

```sh
npm run build
npm run live:github -- <owner>/<name-containing-test>
npm run live:curseforge -- 1687734 1689020 1699446
npm run live:discord
npm run live:proof
```

`npm run live:proof` prints the redacted report and writes `docs/research/live-proof-<YYYY-MM-DD>.md` for a real run. Treat the report as evidence only after reviewing its `Not verified` section. `RESULT: INCOMPLETE` means exactly that; do not describe the product as live-proven while any check is missing, blocked, failed, or not tested.

## 5. Manual interaction evidence

After the harness, start the gateway/worker with the same test-server environment and invoke `/patchrunner status` once in the test server. Record the visible interaction and message link manually in the evidence report or a follow-up note. The harness does not perform that owner step for you.

## 6. Current intentional gaps

The harness cannot create or edit CurseForge files/changelogs, so a genuinely new file is opportunistic and the paired CurseForge-to-GitHub edit remains `not-tested` unless a real future changelog independently links the harness release. AI writing quality and real OpenAI behavior are also outside this harness; enabling or proving those requires separate evidence and must not be inferred from these checks.
