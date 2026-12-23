---
name: connect-phone
description: Connect the AI-HUB mobile app to this Codex desktop. Use when the user wants to control Codex from their phone, asks for the pairing QR code, or asks whether the mobile bridge is running.
---

# Connect AI-HUB to this Codex desktop

Use the bundled MCP server `codexMobile` (if exposed under a namespace, the tool
names still end in `codex_mobile_open_pairing`, `codex_mobile_status`, etc.).

1. If the user asks to connect their phone or show the QR code, call
   `codex_mobile_pairing_qr`. It starts the local bridge when needed and returns
   the QR code as a PNG image that Codex displays inline in this conversation.
   Tell the user to scan that QR with the **AI-HUB** phone app (the same app
   used for DSH). Do not print the pairing payload as text. If the user asks to
   open the browser page instead, call `codex_mobile_open_pairing`; it opens the
   loopback-only pairing page on the computer.
2. If the user only asks about the bridge status, call `codex_mobile_status`.
3. The page is usually `http://127.0.0.1:51890/codex-mobile`. The bridge binds
   port `51890` on the LAN by default so the phone can reach it. Set
   `CODEX_MOBILE_PORT` before starting Codex to change the port.
4. If the user asks about Codex usage, quota or remaining limits, call
   `codex_mobile_usage` and summarize the returned rate-limit windows and token
   usage. This is read from the current Codex account via app-server; it is not
   the DSH usage ledger.
5. This is the beta Codex desktop bridge. It currently mirrors Codex threads in
   the AI-HUB session list, reads saved dialogue, switches model, sends text
   messages, interrupts and renames threads. The phone's usage statistics page
   is also fed from the same Codex account's token totals and daily buckets;
   those are account-level aggregates, not real per-thread or per-model totals.
   Relay / offline push, approval
   forwarding, image upload and DSH-only tools such as Git or schedules are not
   yet bridged. Do not claim those work.
6. Never claim the phone is paired just because the bridge is running; pairing
   is completed only after the user scans the QR code with AI-HUB.
