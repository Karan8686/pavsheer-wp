# Pavsheer Foods WhatsApp Backend Instructions

## Architecture
- **Baileys Web Socket**: Uses `@whiskeysockets/baileys` to connect to WhatsApp Web protocol without Meta API token costs.
- **Supabase Auth Persistence**: Auth creds are stored in `whatsapp_auth_state` table in Supabase.
- **Supabase Realtime Listener**: Listens to `INSERT` events on the `orders` table to send receipts automatically when a new sale is created in Pavsheer Foods app.
- **Message Queue**: Implements an in-memory queue with randomized delay (3-6s) and daily cap limit (100 msgs/day) to prevent bans.

## Verification & Commands
- Dev Server: `cmd /c npm run dev`
- Prod Server: `cmd /c npm start`
- Health check: `http://localhost:3000/health`
- Connection status: `http://localhost:3000/whatsapp/connection-status`
