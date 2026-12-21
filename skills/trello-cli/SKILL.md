---
name: trello-cli
description: "Read and write Trello boards, lists, cards, checklists, comments, attachments, and custom fields directly via Trello REST API v1."
---

# Trello CLI skill

Use this skill for Trello board, list, card, comment, checklist, attachment, and custom-field operations.

Do **not** invoke a bare `trello-cli` shell binary — always run `{baseDir}/assets/ensure.ts` and `{baseDir}/assets/run.ts` via `node --import tsx`. The scripts call Trello REST API v1 directly using Node's built-in `fetch` with zero external CLI downloads.

## Secrets / auth

Store Trello API credentials as private secrets for this agent:

- `TRELLO_API_KEY`
- `TRELLO_TOKEN`

Example:

```bash
node --import tsx skills/secrets/assets/set.ts -- TRELLO_API_KEY <value>
node --import tsx skills/secrets/assets/set.ts -- TRELLO_TOKEN <value>
```

The runner injects secrets as environment variables, and this skill's scripts use those env vars automatically.

## Ensure runtime & auth

Run this first to verify credentials and live Trello authentication:

```bash
node --import tsx {baseDir}/assets/ensure.ts
```

## Read operations

```bash
# Show all commands
node --import tsx {baseDir}/assets/run.ts -- --help

# Verify authenticated member
node --import tsx {baseDir}/assets/run.ts -- me

# List accessible boards (--filter open|all|closed)
node --import tsx {baseDir}/assets/run.ts -- boards --filter open

# Inspect board details, lists, labels, members, and custom field definitions
node --import tsx {baseDir}/assets/run.ts -- board <boardIdOrUrl>

# List lists on a board
node --import tsx {baseDir}/assets/run.ts -- lists <boardIdOrUrl>

# List cards on a board (optionally filtered by list ID/name, search substring, and custom fields)
node --import tsx {baseDir}/assets/run.ts -- cards <boardIdOrUrl> --custom-fields
node --import tsx {baseDir}/assets/run.ts -- cards <boardIdOrUrl> --list "In Progress" --custom-fields
node --import tsx {baseDir}/assets/run.ts -- cards <boardIdOrUrl> --search "invoice" --custom-fields

# Inspect full card details (list, labels, members, custom fields, checklists, attachments, comments)
node --import tsx {baseDir}/assets/run.ts -- card <cardIdOrUrl>

# Search Trello cards and boards
node --import tsx {baseDir}/assets/run.ts -- search "renewal" --board <boardIdOrUrl> --limit 20
```

You may pass raw Trello IDs, shortLinks, or full `https://trello.com/b/...` / `https://trello.com/c/...` URLs.

## Write operations (confirm before mutating)

```bash
# Create a card in a board list (accepts list ID or exact list name)
node --import tsx {baseDir}/assets/run.ts -- create-card \
  --board <boardIdOrUrl> \
  --list "To Do" \
  --name "Card title" \
  --desc "Optional description"

# Update card fields (name, desc, list, due, due-complete, closed/archive, pos)
node --import tsx {baseDir}/assets/run.ts -- update-card <cardIdOrUrl> \
  --name "Updated title" \
  --due "2026-12-31T12:00:00Z"

# Move a card to another list on the same (or another) board
node --import tsx {baseDir}/assets/run.ts -- move-card <cardIdOrUrl> --list "Done"

# Add a comment to a card
node --import tsx {baseDir}/assets/run.ts -- comment <cardIdOrUrl> --text "Status update"

# Set or clear a card custom field (resolves field name & dropdown option text automatically)
node --import tsx {baseDir}/assets/run.ts -- set-custom-field <cardIdOrUrl> --field "Total per month" --value 480
node --import tsx {baseDir}/assets/run.ts -- set-custom-field <cardIdOrUrl> --field "Currency" --value "EUR"
node --import tsx {baseDir}/assets/run.ts -- set-custom-field <cardIdOrUrl> --field "Total per year" --clear

# Add a checklist or URL attachment
node --import tsx {baseDir}/assets/run.ts -- add-checklist <cardIdOrUrl> --name "Checks" --items "Step 1,Step 2"
node --import tsx {baseDir}/assets/run.ts -- add-attachment <cardIdOrUrl> --url "https://example.com/file.pdf" --name "File"

# Escape hatch for any other Trello REST API v1 endpoint
node --import tsx {baseDir}/assets/run.ts -- raw GET /boards/<boardId>/actions --query limit=10
```

## Execution rules

- Start with read operations (`ensure.ts`, `boards`, `board`, `cards`, `card`, `search`) before proposing writes.
- Confirm before mutating Trello (creating, editing, moving, archiving cards, modifying custom fields, or commenting) unless explicitly instructed.
- Prefer explicit IDs or shortLinks when available.
- Never print raw `TRELLO_API_KEY` or `TRELLO_TOKEN` values in logs or responses.

## Failure handling

- If credentials are missing or return `401`, report the exact error and ask for `TRELLO_API_KEY` / `TRELLO_TOKEN` setup.
- If Trello API returns `404` or permission errors, report required board/card access and stop.
