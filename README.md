# anondrop

Self-hosted, zero-knowledge file sharing over the Anyone Protocol hidden service and the public web.

## What anondrop is

A sender uploads one or more files. The files are encrypted in the browser before they leave the device. A share link is produced and handed to the recipient. The server stores only an encrypted blob and never sees file contents, names, or the decryption key.

Access paths:

- Hidden service: .anyone address via the Anyone network (anonymous)
- Public domain: https://anondrop.cloud (Let's Encrypt TLS)
- Test path: https://server-ip:1090 (self-signed TLS, development only)

## Features

### Sending

- Client-side AES-256-GCM encryption. The key is generated locally and lives only in the URL fragment, which browsers never send to the server.
- Multi-file upload with automatic ZIP bundling via JSZip.
- Real upload progress via XHR.
- Optional password protection. The file key is PBKDF2-wrapped with a user-chosen or generated password as a second factor.
- Encrypted recipient note. Encrypted with the same file key, readable only after decryption.
- Flexible expiry: presets of 1 h, 24 h, 7 d, 30 d, plus a free custom value (any number of hours or days, capped at one year server-side).
- Burn after reading. The file is permanently deleted after the first successful download.
- QR code. The share link is rendered as a scannable QR code via qrcode-generator.
- Recent uploads history stored in localStorage only, with a direct delete action per upload using a per-file admin token.
- Reset button to return to the start without reloading.

### Receiving

- Three clearly labelled steps: Decrypt, then preview, then Download.
- Integrity indicator. AES-GCM authentication confirms the file is intact and untampered after decryption.
- ZIP contents listing with per-entry inline preview (images, PDFs, text files up to 5 MB) and per-entry save.
- Remaining expiry time shown before decryption. One-time links show a prominent warning.
- Mini FAQ on both upload and download views explaining the encryption model in plain language.

### Administration

- Password-protected dashboard at /admin using HTTP Basic Auth handled in the backend.
- Storage overview showing file count, sizes, upload times, scheduled expiry, download counts, and burn flags.
- 50 GB storage quota with a visual usage bar. Uploads are rejected with HTTP 507 when the quota is full.
- Delete any file directly from the dashboard.
- Mobile-friendly scrollable table.
- The /admin route is intentionally blocked on the hidden-service vhost.

## Architecture

The browser encrypts files with AES-256-GCM before upload. The decryption key lives only in the URL fragment and is never transmitted to the server.

Stack:

- Frontend: single static HTML/CSS/JS page. Vendored libraries: forge (AES-256-GCM, PBKDF2), JSZip, qrcode-generator. No build step required.
- Backend: Node.js 18 with Fastify, bound to 127.0.0.1:1081. SQLite via better-sqlite3 stores metadata only (no plaintext names or keys). Encrypted blobs are written to /opt/anondrop/storage/.
- Web server: nginx terminates TLS and reverse-proxies /api/ and /admin to the backend. The static frontend is served directly.
- HTTPS: Let's Encrypt via Certbot with automatic renewal.
- Expiry: a background sweep runs every 60 seconds; expired files are also rejected lazily on access.
- Burn after reading: the blob is deleted from disk as soon as the download stream closes.

## Security model

The server stores only authenticated ciphertext. The decryption key lives only in the URL fragment of the share link and is never transmitted to the server. An optional password adds a PBKDF2-derived second factor. Losing the link (and password if set) makes recovery impossible by design.

## Deployment

See deploy/SETUP.md for the full step-by-step guide covering Node.js setup, systemd service configuration, nginx, Let's Encrypt, the Anyone hidden service, and firewall rules.

## License

MIT. See LICENSE.
