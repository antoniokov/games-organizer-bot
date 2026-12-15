# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Telegram bot for managing sign-ups for game events. Users interact via inline buttons (sign up / opt out) on game announcement messages. The bot uses **Fibery** as its backend database for players, games, and registrations.

## Commands

- `npm test` — run the test suite (Node's built-in runner, no dependencies, well under a second)
- `npm run release` — run the tests, then deploy to the dev stage via Serverless Framework
- `npm run release -- --stage prod` — run the tests, then deploy to production
- `npm run purge` — remove the deployed stack

## Tests

- `test/*.test.js` call the real Lambda handlers with fake API Gateway events, so each request runs through `serverless-http`, Express/Telegraf, the bot's code and the HTTP clients.
- `test/helpers.js` fakes Fibery and Telegram by redirecting `https.request` (used by both `request` and `node-fetch`) to a local server, and makes `fetch()` throw, so a test can never reach the real APIs. It also captures console output into `fake.logs`.
- After every test, `fake.verify()` checks that no call went to an unfaked host and that every message sent to Telegram is valid for its HTML parse mode.
- Each test file runs in its own process. `ui.js` caches Players by Telegram user id for the module's lifetime, so ui tests tap as a new user each time.
- The fakes only answer what they're told, so they can't catch a wrong Fibery query or how Telegram renders a message. Check those on the dev stage (a real tap and a game edit) before deploying to prod.
- `test/` is excluded from the Lambda package via `package.patterns`.

## Commits

- **Only humans author commits.** AI agents must never set themselves as a commit's author or committer, and must not add `Co-Authored-By` lines, session links or any other agent attribution to commit messages.
- If the configured git identity belongs to an agent (Claude Code on the web commits as Claude by default), ask the human which identity to commit under before committing. Before pushing, check author and committer with `git log -1 --format='%an <%ae> | %cn <%ce>'`.
- Never write anyone's name, email or other personal details into the repo's files.

## Architecture

Two AWS Lambda functions exposed as HTTP endpoints via API Gateway:

- **`ui.js`** (`POST /bot`) — Telegram webhook handler. Processes inline button callbacks (SIGN_UP, OPT_OUT) by creating/updating Registration entities in Fibery. Uses an in-memory cache for players, kept at module level so it survives across invocations in a warm Lambda container.

- **`sync.js`** (`POST /sync-game`) — Called externally (from Fibery automations) to announce or update game messages in Telegram. On first call (no `messageId`), sends a new message and writes the Telegram message ID back to Fibery. On subsequent calls, edits the existing message.

Both handlers wrap their respective apps with `serverless-http` for Lambda compatibility.

## Key Details

- **ESM modules** (`"type": "module"` in package.json)
- **Environment variables** loaded via Serverless Framework's built-in `useDotenv: true` from `.env.dev` / `.env.prod` based on stage, then explicitly mapped in `serverless.yaml` under `provider.environment`, except the two webhook secrets, which are mapped under their own function's `environment` so only the function that checks each one receives it. Required vars: `BOT_TOKEN`, `FIBERY_HOST`, `FIBERY_SYNC_TOKEN` (for sync), `SYNC_SECRET` (for sync), `FIBERY_UI_TOKEN` (for ui), `TELEGRAM_WEBHOOK_SECRET` (for ui), `FIBERY_APP` (defaults to `Organizer`)
- **`/bot` requires Telegram's `X-Telegram-Bot-Api-Secret-Token` header** equal to the stage's `TELEGRAM_WEBHOOK_SECRET`. Telegram only sends it if the webhook was registered with `secret_token`, so **every `setWebhook` call (including `npm run set-webhook`) must pass `secret_token`** — calling it without one makes Telegram stop sending the header and the bot rejects every update. Same rollout order as the sync secret: `setWebhook` with the new secret first, deploy second. The `.env.*` files have CRLF line endings and quoted values, which Serverless reads fine but `source` doesn't (it keeps the `\r`), so load them with `tr -d '\r'`: `( set -a; eval "$(tr -d '\r' < .env.<stage>)"; set +a; curl -sS "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" --data-urlencode "url=<stage's /bot endpoint>" --data-urlencode "secret_token=$TELEGRAM_WEBHOOK_SECRET" )`
- **`/sync-game` requires an `X-Sync-Secret` header** equal to the stage's `SYNC_SECRET`, so the Fibery automations that call it must send it. When setting or rotating the secret, update the automations first and deploy second: the old code ignores the header, while the new code rejects requests that lack it.
- **Fibery queries** use the `fibery-unofficial` npm package with a custom query language (s-expression style with `q/from`, `q/select`, `q/where`)
- **Writes in `ui.js` are idempotent.** Telegram redelivers an update until the webhook answers with a 200, and the Lambda's 6s timeout means a slow Fibery call can kill the invocation after the write has landed — so both entity creations go through `createUnlessDuplicate`, which uses Fibery's `fibery.entity.batch/create-or-update` with `conflict-action: skip-create`. Players conflict on `Telegram User ID`, Registrations on `Telegram Callback Query ID` (identical across redeliveries of the same tap). Conflict Fields must be `fibery/text`, `fibery/int` or `fibery/date`, which is why Registrations key on the callback query id rather than on Game + Player.
- Both Conflict Fields are **unique** in Fibery, and that constraint — not the command's own duplicate check — is what holds under concurrency: two simultaneous upserts can both find no duplicate, and the unique index rejects the loser with an error rather than skipping it. That's why `createUnlessDuplicate` re-queries by the Conflict Field value when the command throws and treats an existing row as success. Getting this wrong would tell a signed-up player "Something went wrong 😬", and their next tap carries a *new* callback query id — which would create the duplicate the whole mechanism exists to prevent.
- Residual: two genuinely simultaneous taps carry different callback query ids, so they can still produce two Registrations. Opting out clears all active ones, so it's recoverable.
- **Telegram messages** use HTML parse mode (`parse_mode: 'HTML'`), so every value interpolated into a message, link `href`s included, goes through `escape-html`: a single unescaped `<` or `&` makes Telegram reject the whole message with "can't parse entities"
