# Security policy

For issues affecting v0.1.x, use [GitHub Private Vulnerability Reporting](https://github.com/iskcaz/pokopop/security/advisories/new) under **Security → Report a vulnerability**. If the form is unavailable, wait for private reporting to be enabled. Keep security details out of public issues, discussions and pull requests.

Include the affected revision, operating system, connection mode, observed impact and a minimal reproduction using synthetic data. Remove pairing URLs and QR codes, credentials, real prompts, session titles, recordings, device identifiers and private network details. Do not attach a live configuration, an unredacted screenshot or private artwork files. Public artwork under `apps/mobile-web/public/theme/` is intentionally distributable under its separate CC BY-NC-SA 4.0 license.

## Operating safely

- Use a Mac you control. Accessibility enables input into supported applications. Check the target and use fill-only mode first. Confirm approval requests against the actual Mac dialog.
- Compare all six pairing digits. A LAN-approved native client can manage devices. Browser pairings are stored by origin. Avoid shared browsers and clear site data after use.
- A room key protects message and audio content in transit. Network peers still reveal connection metadata. The served page, both endpoints, their keyboards and selected recognition providers are trust boundaries.
- Stop the Mac process if access is unexpected. Inspect trusted devices with `pnpm run doctor:mac --devices`, revoke unknown devices with `pnpm run doctor:mac --revoke <deviceId>`, then restart with `pnpm run start:mac --rotate` and re-pair. Use `--lock` to block new enrollments. Protect archived configuration and QR images too.
