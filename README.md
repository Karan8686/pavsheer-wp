# 🌶️ Pavsheer Foods - Automated WhatsApp Sale Receipts Backend

A standalone Node.js + Express backend that automates sending WhatsApp sale receipts and thank you greetings to buyers whenever a new sale is created in **Pavsheer Foods**. Built using Baileys (`@whiskeysockets/baileys`) for WhatsApp Web protocol connectivity and Supabase for session persistence, deduplication logs, and Realtime event subscriptions.

---

## ✨ Key Features

- 🙏 **Automated Thank You Greetings**: Sends personalized thank you messages with buyer name, list of products bought with weight/variant, total amount in ₹ INR, payment status (Paid/Credit), and date.
- ⚡ **Supabase Realtime Trigger**: Automatically detects new orders inserted into the `orders` table in real time and sends WhatsApp receipts instantly.
- 🔐 **Zero Local File Dependency**: Auth state (`creds` and signal keys) is serialized via `BufferJSON` and stored in Supabase (`whatsapp_auth_state` table). Survives restarts and redeploys without needing QR code re-scans.
- 🛡️ **Anti-Spam & Deduplication Safeguards**:
  - Daily send cap limit (`MAX_DAILY_SENDS`, default 100).
  - Randomized anti-spam delay (3–6 seconds) between queued messages.
  - Indian mobile phone format validation (auto-prepends country code `91`).
  - Automatic deduplication via `sale_whatsapp_log`.
- 🔌 **REST API & Webhook Support**: `POST /api/sales/notify` and `POST /api/sales/send-single` for programmatic triggers.

---

## 🛠️ Setup & Instructions

### 1. Database DDL Migration
Run the SQL script located in `supabase/schema.sql` inside your Supabase project's SQL Editor:
- Creates `whatsapp_auth_state` table (stores Baileys session creds).
- Creates `sale_whatsapp_log` table (logs sent receipts and error statuses).

### 2. Environment Configuration
Copy `.env.example` to `.env` and fill in your keys:
```env
PORT=3000
API_KEY=pavsheer_secret_key_123

SUPABASE_URL=https://mcbhtqyqoumlsbtdtunk.supabase.co
SUPABASE_SERVICE_KEY=your_supabase_service_role_key

SESSION_ID=pavsheer_foods_session
STORE_NAME=Pavsheer Foods
ENABLE_REALTIME_LISTENER=true

MAX_DAILY_SENDS=100
MIN_SEND_DELAY_MS=3000
MAX_SEND_DELAY_MS=6000
```

### 3. First-Time QR Code Scan
1. Install dependencies:
   ```bash
   cmd /c npm install
   ```
2. Start server in development mode:
   ```bash
   cmd /c npm run dev
   ```
3. A QR code will display in the terminal. Open WhatsApp on your handset -> **Settings** -> **Linked Devices** -> **Link a Device** and scan the QR code.
4. Session credentials will automatically save to Supabase. Terminal logs will show `✅ Pavsheer Foods WhatsApp connection established successfully!`.

---

## 📡 Sample Receipt Format

```text
✨ Thank You for Shopping with Pavsheer Foods! 🙏

Dear Ramesh Kumar,
We have received your purchase details:

🛒 Products Bought:
  • मालवणी मसाला (50g) x 2 - ₹140.00
  • नाचणी पीठ (500g) x 1 - ₹70.00

💰 Total Amount: ₹210.00
💳 Payment Status: Paid (UPI)
📅 Date: 11 Aug 2026, 01:15 PM

We truly appreciate your business and hope you enjoy our products! 🌶️❤️

Warm Regards,
Pavsheer Foods
```

---

## 📡 API Endpoints Reference

### 1. Health Check
`GET /health`

### 2. WhatsApp Connection Status
`GET /whatsapp/connection-status`

### 3. Send Single Receipt / Custom Text
`POST /api/sales/send-single`
Headers: `x-api-key: your_secret_key`
Body:
```json
{
  "phoneNumber": "9876543210",
  "buyerName": "Ramesh Kumar",
  "items": [
    { "itemName": "मालवणी मसाला (50g)", "quantity": 2, "unitPrice": 70 }
  ],
  "totalAmount": 140,
  "paid": true,
  "paymentMethod": "UPI"
}
```

### 4. Trigger Sale Notification
`POST /api/sales/notify`
Headers: `x-api-key: your_secret_key`
Body:
```json
{
  "id": "order-uuid-here",
  "buyer_id": "buyer-uuid-here",
  "amount": 210,
  "paid": true,
  "payment_method": "UPI",
  "items": [ ... ]
}
```

### 5. Queue Status
`GET /api/sales/status`

---

## 🚀 Hosting on Render (Deploy Guide)

### Option A: Using Render Blueprint (Recommended)
1. Push your repository to **GitHub** or **GitLab**.
2. Log in to [Render Dashboard](https://dashboard.render.com).
3. Click **New +** -> **Blueprint**.
4. Connect your GitHub repository. Render will automatically pick up `render.yaml`.
5. Enter your secret environment variables when prompted (`SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `API_KEY`).
6. Click **Apply**.

### Option B: Manual Web Service Setup
1. Log in to [Render Dashboard](https://dashboard.render.com).
2. Click **New +** -> **Web Service**.
3. Connect your repository.
4. Set the following settings:
   - **Name**: `pavsheer-foods-whatsapp-backend`
   - **Environment**: `Node`
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
5. Under **Environment Variables**, add:
   - `API_KEY`
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_KEY`
   - `SESSION_ID` (default: `pavsheer_foods_session`)
   - `STORE_NAME` (default: `Pavsheer Foods`)
   - `ENABLE_REALTIME_LISTENER` (`true`)
   - `MAX_DAILY_SENDS` (`100`)
   - `MIN_SEND_DELAY_MS` (`3000`)
   - `MAX_SEND_DELAY_MS` (`6000`)
6. Click **Create Web Service**.

> 💡 **Important Note on Session & Uptime**:
> - Ensure you have scanned the QR code locally at least once so session credentials are saved into Supabase. Once saved in Supabase (`whatsapp_auth_state`), Render will automatically reconnect without needing a QR scan!
> - Render Free instances go to sleep after 15 minutes of inactivity. To keep the WhatsApp WebSocket and Supabase Realtime listener connected 24/7 without sleeping:
>   - Option 1: Use an uptime monitoring service like [UptimeRobot](https://uptimerobot.com) to ping your Render `/health` URL every 5–10 minutes.
>   - Option 2: Upgrade to Render's Paid Starter plan ($7/mo).

