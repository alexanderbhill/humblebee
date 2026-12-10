# Humblebee 🐝

> I wanted to bring social media back to what it was always meant to be: an opportunity to brag about myself.

A one-person, Instagram-ish year-in-review site. No likes, no comments. Built for a Christmas-card QR code.

- **Public site:** `/` — profile + photo grid, tap a post for its photos (up to 10) and caption.
- **Admin ("The Hive"):** `/admin` — post, edit, delete, reorder photos, edit name/bio, see view counts.

## How it runs
- Cloudflare Worker (`src/worker.js`) with static assets in `public/`
- D1 database `humblebee-db` — posts, settings, views
- KV namespace `humblebee-photos` — the photos (resized in the browser before upload)
- Secret `ADMIN_PASSWORD` — set in Cloudflare → Workers & Pages → humblebee → Settings → Variables and Secrets

Pushing to `main` redeploys automatically through Cloudflare Workers Builds.
