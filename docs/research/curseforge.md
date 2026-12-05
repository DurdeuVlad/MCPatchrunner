# CurseForge proof of concept

Status: partial; live authenticated API access not verified, 2026-12-02.

## Confirmed from public sources

- [ItemGraph project](https://www.curseforge.com/minecraft/mc-mods/itemgraph) identifies project 1699446 and links its GitHub repository. Its [file 8902278](https://www.curseforge.com/minecraft/mc-mods/itemgraph/files/8902278) exposes filename `itemgraph-0.1.0.jar`, release type, NeoForge, Minecraft 1.21.1 and a human-readable changelog on the website. This is a public page observation, not an authenticated Core API response.
- [HeapHammer file 9068057](https://www.curseforge.com/minecraft/mc-mods/heaphammer/files/9068057) links directly to GitHub tag `v1.2.1`.
- [Core API documentation](https://docs.curseforge.com/rest-api/) documents file lists, `isAvailable`, statuses and an HTML changelog endpoint. [Key application guidance](https://support.curseforge.com/support/solutions/articles/9000208346-about-the-curseforge-api-and-how-to-apply-for-a-key) says API access uses an application and key. The [upload API](https://support.curseforge.com/support/solutions/articles/9000197321-curseforge-upload-api) supports manual publication after approval; an author upload token must not be assumed to be a Core API key.
- [Gatehouse project page](https://www.curseforge.com/minecraft/mc-mods/gatehouse) names the GitHub source. An older [repository README](https://github.com/DurdeuVlad/GatehouseMC) refers to a different `gatehousemc` path and moderation state. Treat that README as potentially stale, not current project status.

## Unverified and required live protocol

On 2026-12-02 at 19:04 UTC, a read-only request without an API key to `GET https://api.curseforge.com/v1/mods/1699446` returned HTTP 403. The response body was not captured. This unauthenticated result does not verify a valid key, authenticated access, or file visibility.

No Core API key was supplied or used; no authenticated project response, search result, file listing, changelog payload, pagination boundary, visibility transition, or rate limit was observed. Do not equate public web page visibility, `fileStatus`, `isAvailable`, and download eligibility without testing.

With a Core API key, query project IDs 1687734, 1689020, 1699446; record HTTP status and redacted responses for project metadata, paginated files, selected IDs and changelog endpoint. Verify IDs and compare public web files. Separately observe a newly submitted file across review, approval/manual hold, and public release; record status and visibility at each point without uploading solely for the test. Redact the key, request authorization headers and account identifiers. Verify 429/403 behavior and no public download entitlement assumptions. A real user-provided key or configured secure secret is required for this step.
