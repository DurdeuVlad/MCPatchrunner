# CurseForge proof of concept

Status: partial; authenticated read access observed 2026-12-20; visibility transitions and rate limits not observed.

## Confirmed from public sources

- [ItemGraph project](https://www.curseforge.com/minecraft/mc-mods/itemgraph) identifies project 1699446 and links its GitHub repository. Its [file 8902278](https://www.curseforge.com/minecraft/mc-mods/itemgraph/files/8902278) exposes filename `itemgraph-0.1.0.jar`, release type, NeoForge, Minecraft 1.21.1 and a human-readable changelog on the website. This is a public page observation, not an authenticated Core API response.
- [HeapHammer file 9068057](https://www.curseforge.com/minecraft/mc-mods/heaphammer/files/9068057) links directly to GitHub tag `v1.2.1`.
- [Core API documentation](https://docs.curseforge.com/rest-api/) documents file lists, `isAvailable`, statuses and an HTML changelog endpoint. The same page says the key is generated in the [CurseForge for Studios developer console](https://console.curseforge.com/#/api-keys) (checked 2026-12-20; the console itself was not opened). The older [key application article](https://support.curseforge.com/support/solutions/articles/9000208346-about-the-curseforge-api-and-how-to-apply-for-a-key), last modified 2024-12-03, describes an application form and Overwolf review; the owner reports that process is no longer current. The docs page still mentions applying for a key for non-game-developer third-party services, so confirm in the console which route applies to this account. The [upload API](https://support.curseforge.com/support/solutions/articles/9000197321-curseforge-upload-api) supports manual publication after approval; an author upload token must not be assumed to be a Core API key.
- [Gatehouse project page](https://www.curseforge.com/minecraft/mc-mods/gatehouse) names the GitHub source. An older [repository README](https://github.com/DurdeuVlad/GatehouseMC) refers to a different `gatehousemc` path and moderation state. Treat that README as potentially stale, not current project status.

## Authenticated read observations (2026-12-20)

Owner-supplied key, read-only `GET` requests from the owner's workstation; the key and headers are not recorded. Observed, not guaranteed for other accounts or later dates:

- `GET /v1/mods/{1687734,1689020,1699446}` returned 200 (HeapHammer, a project with a screenshot, ItemGraph). The same request without a key returned 403; with an invalid key, 403; for nonexistent ID 999999999, 404.
- `GET /v1/mods/{id}/files?pageSize=N` returned 200 with `pagination` (`index`, `pageSize`, `resultCount`, `totalCount`): totals 30 (1687734), 46 (1689020), 18 (1699446). Files are newest first. Latest observed files all had `fileStatus` 4 and `isAvailable` true; `releaseType` 1 for releases, 2 for a beta. One release version appears as separate per-loader files (for example itemgraph 0.4.1 neoforge and fabric are file IDs 9668467 and 9668466), so one release is several file IDs.
- `index=20` on an 18-file project returned an empty `data` list and `totalCount` 0, so `totalCount` is not reliable on an out-of-range page.
- `GET /v1/mods/1699446/files/8902278` returned `itemgraph-0.1.0.jar`; `.../files/8902278/changelog` returned 200 with an HTML string in `data`; the changelog of nonexistent file 1 returned 404.
- No rate-limit or `Retry-After` headers were seen on the two responses whose headers were captured, and no 429 occurred in about 20 requests. Limits remain unknown.

## Still unverified

Earlier, on 2026-12-02 at 19:04 UTC, a read-only request without an API key to `GET https://api.curseforge.com/v1/mods/1699446` returned HTTP 403. The response body was not captured. This unauthenticated result does not verify a valid key, authenticated access, or file visibility.

Not yet observed: search, visibility transitions (review, manual hold, public release), a 429 or documented rate limit, files hidden from the public site, and mapping of `fileStatus` values other than 4. Do not equate public web page visibility, `fileStatus`, `isAvailable`, and download eligibility without testing.

Remaining protocol: compare API files with the public web file lists. Separately observe a newly submitted file across review, approval/manual hold, and public release; record status and visibility at each point without uploading solely for the test. Redact the key, request authorization headers and account identifiers. Verify 429/403 behavior and no public download entitlement assumptions.
