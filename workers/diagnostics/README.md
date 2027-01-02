# Diagnostics Worker

Receives the app's daily anonymous usage ping at
`https://diagnostics.pheeme.email/v1/ping` (see [Usage pings](#usage-pings)), its
daily usage report at `/v1/usage` (see [Usage reports](#usage-reports)),
and **Settings › About › Send diagnostics** uploads from the app at
`https://diagnostics.pheeme.email/v1/upload`, stores each zip in the private R2
bucket `pheeme-diagnostics` (deleted after 30 days), and emails a notification
from `diagnostics@pheeme.email` to `ajg0360@gmail.com` with the user's note,
the summary highlights, and the command to download the zip. The zip is never
attached to the email.

- `src/handler.ts` — upload handling, pure and tested (`handler.test.ts`).
- `src/ping.ts` — usage ping handling, pure and tested (`ping.test.ts`).
- `src/usage.ts` — usage report handling, pure and tested (`usage.test.ts`).
- `src/mime.ts` — builds the notification email (`mime.test.ts`).
- `src/index.ts` — wires the real bindings and defines the `DailyCap` Durable Object.
- `src/types.ts`, `src/cloudflare.d.ts` — the minimal runtime types used; no npm dependencies.

Limits: 2 uploads per IP per minute (approximate, per Cloudflare location),
5 accepted uploads per IP per UTC day and 200 in all (exact, one Durable Object;
the per-IP count is checked first, so one address can't use up the 200), 5 MB
per bundle. Over the size limit the Worker answers 413, over the others 429;
either way it stores and sends nothing. The Durable Object keys the per-IP
counts by a hash of the IP and a random salt, and deletes them all at the next
UTC midnight (an alarm), so no address is kept past the day.

## Request contract

`POST /v1/upload`, `multipart/form-data`:

- `meta`: JSON `{ version, os, arch, replyTo: string | null, note: string (≤ 2000 chars), highlights: string[] (≤ 20, each ≤ 500 chars) }`. `version`, `os` and `arch` are required, at most 100 characters, no line breaks. `replyTo` must be a plain ASCII email address.
- `bundle`: the zip (`application/zip`), at most 5 MB.

Responses: `204` stored; `400` malformed; `404`/`405` wrong path or method; `413` too large; `429` with `Retry-After` (60 s for the per-IP limit, seconds to the next UTC midnight for the daily cap); `5xx` failure.

## Usage pings

`POST /v1/ping`, `application/json`, at most 2 KB:
`{ installId, version, os, osVersion, arch }`. `installId` is a lowercase v4
UUID the app makes up on first use; the other fields are at most 100
characters with no line breaks. Responses: `204` stored; `400` malformed;
`405` wrong method; `413` too large; `429` over 30 pings per IP per minute, or
over the daily limit on new install IDs (10 per IP and 1000 in all per UTC day;
an install the Worker already knows is never counted).

Each install has one object, `installs/<installId>.json`
(`{ firstSeen, lastSeen, version, os, osVersion, arch }`), overwritten by every
ping. The bucket's 30-day expiry rule deletes it 30 days after the last ping,
so the objects under `installs/` are the installs active in the last 30 days.
No IP address or ping history is kept (Workers invocation logs are turned off
in `wrangler.jsonc` for that reason). The app pings at most once every 20
hours, only once an account is connected, and never from debug builds (unless
`PHEEME_TELEMETRY_URL` is set). Settings › About and the welcome screen
turn it off; the privacy policy (`site/public/privacy.html`) describes it.

To see the numbers (needs `wrangler login`):

```bash
node scripts/installs.mjs          # active installs, by OS, OS version, chip and app version
node scripts/installs.mjs --json
```

## Usage reports

`POST /v1/usage`, `application/json`, at most 64 KB: one install's anonymous
usage on one local day, sent the day after (`telemetry.rs`):

```json
{ "installId", "day": "YYYY-MM-DD", "version", "os", "arch", "accounts": 2,
  "screens":  [{ "name": "calendar.week", "opens": 3, "ms": 120000 }],
  "commands": [{ "id": "conversation.archive", "key": 12, "palette": 0, "button": 2 }],
  "rebound":  [{ "id": "go.inbox", "key": "g h" }, { "id": "calendar.today", "key": null }] }
```

Screen names and command ids must look like the app's own (letters, digits,
`.`, `_`, `-`, at most 80 characters), so no free text gets in; counts are
whole numbers up to a million, `ms` at most 25 hours (the day the clocks go
back); at most 500 screens or commands and 300 rebound shortcuts; `day` from 19
days ago to tomorrow, in UTC.
Responses: `204` stored; `400` malformed; `403` an install ID the Worker
doesn't know (only installs that pinged may report, so reports never create
installs and need no daily quota); `405`; `413`; `429` over the ping's per-IP
limit (shared). Each report is one object, `usage/<day>/<installId>.json`
(the fields above minus `installId`, plus `receivedAt`), which the bucket's
30-day rule deletes.

To read them (needs `wrangler login`):

```bash
node scripts/usage.mjs             # screens, commands by shortcut/palette/button, rebound keys
node scripts/usage.mjs --days 7 --json
```

## One-time setup

Run these from the repo root, logged in to the Cloudflare account in
`wrangler.jsonc` (`wrangler login` if needed). The `pheeme.email` zone is
already on that account.

1. Create the bucket and the 30-day expiry rule (no prefix, so it covers every object):

   ```bash
   wrangler r2 bucket create pheeme-diagnostics
   wrangler r2 bucket lifecycle add pheeme-diagnostics expire-after-30-days --expire-days 30
   wrangler r2 bucket lifecycle list pheeme-diagnostics
   ```

   R2 removes expired objects typically within 24 hours of expiry, which is why
   the privacy policy says "about 30 days".

2. Turn on Email Routing for `pheeme.email` (skip if it's already on; it adds
   the MX and SPF records Email Routing needs, so check the zone has no other
   mail provider first), then add and verify the destination address:

   ```bash
   wrangler email routing enable pheeme.email
   wrangler email routing addresses create ajg0360@gmail.com
   ```

   Open the "Verify email address" email Cloudflare sends to ajg0360@gmail.com
   and click the link. Check it shows as verified:

   ```bash
   wrangler email routing addresses list
   ```

   (Dashboard equivalent: Compute › Email Service › Email Routing › Destination
   Addresses.) Sends to a verified destination address are free and need no
   Email Service sending domain; until it is verified, every notification
   fails (uploads are still stored and the app still gets 204).

3. Check the bundle, then deploy. The custom domain creates the
   `diagnostics.pheeme.email` DNS record and certificate, and the first deploy
   runs the `v1` migration that creates the `DailyCap` Durable Object class.

   ```bash
   wrangler deploy --dry-run --config workers/diagnostics/wrangler.jsonc
   wrangler deploy --config workers/diagnostics/wrangler.jsonc
   ```

4. Smoke test (counts against the limits above):

   ```bash
   curl -i https://diagnostics.pheeme.email/v1/ping -H 'content-type: application/json' \
     -d '{"installId":"00000000-0000-4000-8000-000000000000","version":"smoke","os":"curl","osVersion":"curl","arch":"x86_64"}'
   ```

   Expect `HTTP/2 204`. Delete the smoke record afterwards with
   `wrangler r2 object delete pheeme-diagnostics/installs/00000000-0000-4000-8000-000000000000.json --remote`.
   Then the upload:

   ```bash
   dir=$(mktemp -d) && echo '{}' > "$dir/summary.json" && (cd "$dir" && zip -q t.zip summary.json)
   curl -i https://diagnostics.pheeme.email/v1/upload \
     --form-string 'meta={"version":"smoke","os":"curl","arch":"x86_64","replyTo":null,"note":"Smoke test","highlights":[]}' \
     -F "bundle=@$dir/t.zip;type=application/zip"
   rm -rf "$dir"
   ```

   Expect `HTTP/2 204` and, within a minute, an email titled
   "Pheeme diagnostics: anonymous (smoke, curl)".

## Fetching a bundle

Each notification email ends with the exact command, for example:

```bash
wrangler r2 object get pheeme-diagnostics/2026-11-06/<id>.zip --file <id>.zip --remote
```

Keys are `YYYY-MM-DD/<id>.zip` (UTC upload day). To browse everything still
stored, open the `pheeme-diagnostics` bucket in the Cloudflare dashboard (R2 ›
Overview); each object's custom metadata holds `version`, `os` and `replyTo`.
Replying to the notification email goes straight to the user's reply address.

Live logs (for example a failed notification): `wrangler tail pheeme-diagnostics`.
Nothing is logged persistently (observability is off), so a failure is only
visible while a tail is running.

## Development

```bash
npm run test -- workers
npx wrangler deploy --dry-run --config workers/diagnostics/wrangler.jsonc --outdir "$(mktemp -d)"
```

`npm run typecheck`, `npm run lint` and `npm run format:check` cover this
directory too.
