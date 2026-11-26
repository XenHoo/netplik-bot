# NetBot Netflix — Vercel + TiDB Cloud

Bot Telegram Auto Order Netflix beserta Web Admin Panel yang sudah diadaptasi untuk berjalan secara **serverless di Vercel** menggunakan **TiDB Cloud** (MySQL-compatible dengan SSL).

## Perubahan Utama untuk Vercel & TiDB
1. **Webhook Telegram (`/api/webhook`)**: Menggantikan long-polling (`polling: true`) agar berjalan di Vercel Serverless Functions.
2. **TiDB Cloud SSL & Connection Pool**: Mendukung `DB_PORT=4000` dan TLS/SSL (`DB_SSL=true`) dengan inisialisasi pool singleton (`initPromise`).
3. **State Admin Persisten (`admin_states`)**: State panel admin interaktif disimpan di TiDB, bukan `Map` di memori.
4. **Payment Callback (`/api/payment-callback`)**: Menerima notifikasi otomatis dari KlikQRIS (`CALLBACK_URL`) karena `setInterval` tidak berjalan di serverless. Tombol **🔄 Cek Pembayaran** juga tetap tersedia.
5. **Basic Auth Terbatas**: Basic Auth hanya melindungi halaman Admin Panel (`/`, `/stocks`, `/orders`, `/users`, `/settings`, `/broadcast`, `/api/setup-webhook`), sehingga `/api/webhook`, `/api/payment-callback`, dan `/cron/*` tetap dapat diakses oleh Telegram, KlikQRIS, dan Vercel Cron.

## Langkah Deploy

### 1. Siapkan TiDB Cloud
1. Buat cluster **TiDB Serverless** di [TiDB Cloud](https://tidbcloud.com/).
2. Buat database (misal `s350_botnetflix`).
3. Import file backup `s350_botnetflix.sql` melalui TiDB Cloud **Import** atau MySQL client:
   ```bash
   mysql --comments -h <DB_HOST> -P 4000 -u <DB_USER> -p<DB_PASSWORD> --ssl-mode=VERIFY_IDENTITY s350_botnetflix < s350_botnetflix.sql
   ```
   *(Tabel `admin_states` dan kolom tambahan `gateway_ref`, `qris_message_id` akan otomatis dibuat saat pertama kali aplikasi berjalan.)*

### 2. Deploy ke Vercel
1. Push folder `netplik-vercel` ke repository GitHub Anda (jangan sertakan `.env`).
2. Import repository di [Vercel](https://vercel.com/).
3. Tambahkan seluruh Environment Variables sesuai `.env.example`:
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_WEBHOOK_SECRET` (string acak untuk keamanan webhook)
   - `ADMIN_CHAT_ID`
   - `DB_HOST`, `DB_PORT` (`4000`), `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL` (`true`)
   - `ADMIN_USERNAME`, `ADMIN_PASSWORD`
   - `KLIKQRIS_API_KEY`, `KLIKQRIS_MERCHANT_ID`
   - `CALLBACK_URL` (`https://<domain-vercel-anda>.vercel.app/api/payment-callback`)
   - `CRON_SECRET` (opsional, untuk mengamankan `/cron/*`)
4. Deploy!

### 3. Aktifkan Webhook Telegram
Setelah deploy selesai, buka URL berikut di browser (login menggunakan `ADMIN_USERNAME` & `ADMIN_PASSWORD`):
```
https://<domain-vercel-anda>.vercel.app/api/setup-webhook
```
Jika berhasil, akan tampil respons JSON dengan `"success": true` dan bot Telegram siap digunakan.
