# Temp Mail (disposable inboxes on videovue.net)

Yopmail-style inboxes on our own domain, inside Bibix at **/tempmail** (sidebar → Temp Mail, admins only).
Use any `name@videovue.net` anywhere; what arrives shows up on that page under that name.

## One-time setup (cPanel, NameHero)

videovue.net's DNS and MX already point at the NameHero server, so mail for the domain is already accepted there.

1. **cPanel → Email Accounts → Create**: one real mailbox, e.g. `inbox@videovue.net`, with a strong password.
2. **cPanel → Email → Default Address**: pick `videovue.net`, choose *Forward to email address* and enter `inbox@videovue.net`.
   This is the catch-all: every `<anything>@videovue.net` now lands in that one mailbox.
3. In Bibix open **Temp Mail → ⚙ settings** (super admin) and enter:
   - Domain: `videovue.net`
   - IMAP host: `mail.videovue.net` (or the server hostname NameHero lists under *Connect Devices*)
   - Port `993`, SSL on
   - Mailbox: `inbox@videovue.net` + its password
   Click **Test connection**, then **Save**. The poller starts right away.

Nothing else is needed per address: type a name on the page and press *Check inbox*.

## How it works

- `backend/src/services/tempmail.js` polls the mailbox over IMAP every 30 s (configurable), parses each message with mailparser,
  works out the alias from the `Envelope-to` / `Delivered-To` / `To` headers, stores it in `tempmail_messages`
  (attachments under `data/tempmail/<id>/`) and deletes it from the server (configurable).
- Messages are kept 7 days by default (0 = forever), then removed with their attachments.
- The page auto-refreshes the open inbox every 15 s; *Check inbox* forces an immediate IMAP check.
- HTML mail renders in a sandboxed iframe (no scripts). Inline images and attachments are served by
  `/api/tempmail/messages/:id/attachments/:n` (JWT via header or `?token=`).
- Settings live in `tempmail_settings`; `TEMPMAIL_*` env vars (see `.env.example`) are fallbacks.

## Notes

- The catch-all also collects dictionary spam for the domain; retention keeps it from piling up.
- Any address on the domain works, including ones you never typed in Bibix: the inbox list simply shows what arrived.
- Admin-only by design (personal tool). All routes are under `/api/tempmail` (`routes/tempmail.js`).
