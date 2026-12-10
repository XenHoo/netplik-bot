require('dotenv').config();
process.env.NTBA_FIX_350 = 1; // Menghilangkan DeprecationWarning untuk pengiriman file Buffer

// Menangkap error yang tidak tertangkap agar bot tidak crash / mati
process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (error) => {
  console.error('❌ Uncaught Exception thrown:', error);
});
const TelegramBot = require('node-telegram-bot-api');
const mysql = require('mysql2/promise');
const NetflixCheckerFromCookies = require('./libraries/netflix');
const {
  runMorningBroadcast,
  getRecommendedNetflixTitles,
  buildDirectTmdbRecommendationMessage,
  getFilmBroadcastConfig,
  saveFilmBroadcastConfig,
  parseFilmHoursInput
} = require('./libraries/morningBroadcast');
// Payment Gateway Configuration (Default: KlikQRIS MY PG)
let paymentGateway;
try {
  if (process.env.PAYMENT_GATEWAY && process.env.PAYMENT_GATEWAY.toLowerCase() === 'duitku') {
    paymentGateway = require('./libraries/duitku');
  } else {
    paymentGateway = require('./libraries/klikqris');
  }
} catch (e) {
  paymentGateway = require('./libraries/klikqris');
}
const express = require('express');
const basicAuth = require('express-basic-auth');
const bodyParser = require('body-parser');
const QRCode = require('qrcode');

// Helper untuk mengamankan karakter khusus Markdown agar tidak terjadi error parsing Telegram
function escapeMarkdown(text) {
  if (!text) return '';
  return String(text).replace(/([_*\[`])/g, '\\$1');
}

// Cooldown untuk mencegah spam (Rate Limiting)
const userCooldowns = new Map();
function checkCooldown(chatId, limitMs = 400) {
  const now = Date.now();
  if (userCooldowns.has(chatId)) {
    const lastTime = userCooldowns.get(chatId);
    if (now - lastTime < limitMs) {
      return false;
    }
  }
  userCooldowns.set(chatId, now);
  return true;
}

const token = process.env.TELEGRAM_BOT_TOKEN ? process.env.TELEGRAM_BOT_TOKEN.trim() : null;
const adminChatId = process.env.ADMIN_CHAT_ID ? process.env.ADMIN_CHAT_ID.trim() : null;
if (!token) {
  console.error('❌ Error: TELEGRAM_BOT_TOKEN is not defined in .env file');
  process.exit(1);
}

const isVercel = Boolean(process.env.VERCEL);
const useWebhook = isVercel || process.env.USE_WEBHOOK === 'true';

const dbConfig = {
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 4000,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_CONNECTION_LIMIT) || 5,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0,
  ...(process.env.DB_SSL === 'false'
    ? {}
    : {
        ssl: {
          minVersion: 'TLSv1.2',
          rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false'
        }
      })
};

let pool;
let initPromise = null;

function getPool() {
  if (!pool) {
    pool = mysql.createPool(dbConfig);
    pool.on('error', (err) => {
      console.error('❌ Database pool error:', err);
      if (err.code === 'PROTOCOL_CONNECTION_LOST' || err.code === 'ECONNRESET') {
        console.log('🔄 Mencoba memulihkan koneksi database pada query berikutnya...');
      }
    });
  }
  return pool;
}

async function initDatabase() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      const dbPool = getPool();
      const connection = await dbPool.getConnection();

      await connection.execute(`
        CREATE TABLE IF NOT EXISTS settings (
          id INT AUTO_INCREMENT PRIMARY KEY,
          name VARCHAR(255) UNIQUE NOT NULL,
          value TEXT
        )
      `);

      await connection.execute(`
        CREATE TABLE IF NOT EXISTS stocks (
          id INT AUTO_INCREMENT PRIMARY KEY,
          cookie TEXT NOT NULL,
          status ENUM('available', 'sold') DEFAULT 'available',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await connection.execute(`
        CREATE TABLE IF NOT EXISTS users (
          chat_id BIGINT PRIMARY KEY,
          user_name VARCHAR(255),
          balance INT NOT NULL DEFAULT 0,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await connection.execute(`
        CREATE TABLE IF NOT EXISTS orders (
          id INT AUTO_INCREMENT PRIMARY KEY,
          chat_id BIGINT NOT NULL,
          user_name VARCHAR(255),
          status ENUM('pending', 'success', 'failed') DEFAULT 'pending',
          price INT NOT NULL,
          cookie TEXT,
          payment_method VARCHAR(50) DEFAULT 'qris',
          gateway_ref VARCHAR(128) DEFAULT NULL,
          qris_message_id BIGINT DEFAULT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await connection.execute(`
        CREATE TABLE IF NOT EXISTS admin_states (
          chat_id BIGINT PRIMARY KEY,
          state_json TEXT NOT NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
      `);

      await connection.execute(`
        CREATE TABLE IF NOT EXISTS aired_trending_titles (
          id INT AUTO_INCREMENT PRIMARY KEY,
          tmdb_key VARCHAR(64) UNIQUE NOT NULL,
          title VARCHAR(255) NOT NULL,
          media_type VARCHAR(20) NOT NULL,
          aired_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await connection.execute(`
        CREATE TABLE IF NOT EXISTS broadcast_logs (
          id INT AUTO_INCREMENT PRIMARY KEY,
          message_text TEXT NOT NULL,
          mode VARCHAR(50) NOT NULL,
          featured_titles TEXT DEFAULT NULL,
          sent_count INT NOT NULL DEFAULT 0,
          failed_count INT NOT NULL DEFAULT 0,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);

      try {
        await connection.execute('ALTER TABLE users ADD COLUMN user_name VARCHAR(255)');
      } catch (e) {}

      try {
        await connection.execute('ALTER TABLE users ADD COLUMN balance INT NOT NULL DEFAULT 0');
      } catch (e) {}

      try {
        await connection.execute('ALTER TABLE users ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1');
      } catch (e) {}

      try {
        await connection.execute('ALTER TABLE orders ADD COLUMN user_name VARCHAR(255)');
      } catch (e) {}

      try {
        await connection.execute('ALTER TABLE orders ADD COLUMN payment_method VARCHAR(50) DEFAULT "qris"');
      } catch (e) {}

      try {
        await connection.execute('ALTER TABLE orders ADD COLUMN gateway_ref VARCHAR(128) DEFAULT NULL');
      } catch (e) {}

      try {
        await connection.execute('ALTER TABLE orders ADD COLUMN qris_message_id BIGINT DEFAULT NULL');
      } catch (e) {}

      try {
        await connection.execute('ALTER TABLE orders ADD COLUMN qty INT NOT NULL DEFAULT 1');
      } catch (e) {}

      const [priceRows] = await connection.execute('SELECT id FROM settings WHERE name = "price"');
      if (priceRows.length === 0) {
        await connection.execute('INSERT INTO settings (name, value) VALUES ("price", "30000")');
      }

      const [contactRows] = await connection.execute('SELECT id FROM settings WHERE name = "contact"');
      if (contactRows.length === 0) {
        await connection.execute('INSERT INTO settings (name, value) VALUES ("contact", "❓ *Pusat Bantuan*\\n\\nAda kendala dengan akun Anda? Hubungi admin kami:\\n👉 @Xen_Ho")');
      }

      connection.release();
    } catch (error) {
      initPromise = null;
      console.error('initDatabase Error:', error);
      throw error;
    }
  })();
  return initPromise;
}

const bot = useWebhook
  ? new TelegramBot(token)
  : new TelegramBot(token, {
      polling: {
        interval: 300,
        autoStart: true,
        params: {
          timeout: 10
        }
      }
    });

const activeIntervals = new Map();

// ============================================================
// State mesin untuk panel admin interaktif (disimpan di TiDB agar aman untuk serverless)
// ============================================================
async function getAdminState(chatId) {
  try {
    const [rows] = await pool.execute('SELECT state_json FROM admin_states WHERE chat_id = ?', [chatId]);
    if (rows.length === 0) return null;
    return JSON.parse(rows[0].state_json);
  } catch (e) {
    return null;
  }
}

async function setAdminState(chatId, state) {
  await pool.execute(
    'INSERT INTO admin_states (chat_id, state_json) VALUES (?, ?) ON DUPLICATE KEY UPDATE state_json = VALUES(state_json)',
    [chatId, JSON.stringify(state)]
  );
}

async function deleteAdminState(chatId) {
  await pool.execute('DELETE FROM admin_states WHERE chat_id = ?', [chatId]).catch(() => {});
}

async function sendAdminPanel(chatId, editMsgId = null) {
  const [[userCount], [stockCount], [totalBal], [priceRows]] = await Promise.all([
    pool.execute('SELECT COUNT(*) as c FROM users'),
    pool.execute('SELECT COUNT(*) as c FROM stocks WHERE status = "available"'),
    pool.execute('SELECT SUM(balance) as t FROM users'),
    pool.execute('SELECT value FROM settings WHERE name = "price"')
  ]);
  const currentPrice = Number(priceRows[0]?.value) || 30000;
  const text = `🛠️ *Panel Admin*\n\n` +
    `👥 Total User: *${userCount[0].c}*\n` +
    `📦 Stok Tersedia: *${stockCount[0].c}*\n` +
    `💵 Harga Netflix: *Rp ${currentPrice.toLocaleString('id-ID')}*\n` +
    `💰 Total Saldo User: *Rp ${(totalBal[0].t || 0).toLocaleString('id-ID')}*\n\n` +
    `Pilih aksi di bawah:`;
  const opts = {
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [
        [{ text: '➕ Tambah Saldo', callback_data: 'admin_saldo_tambah' }, { text: '➖ Kurangi Saldo', callback_data: 'admin_saldo_kurangi' }],
        [{ text: '🟰 Set Saldo', callback_data: 'admin_saldo_set' }, { text: '🔍 Cek User', callback_data: 'admin_cek_user' }],
        [{ text: '📋 Daftar User', callback_data: 'admin_list_users' }, { text: '💵 Ubah Harga', callback_data: 'admin_ubah_harga' }],
        [{ text: '📢 Broadcast', callback_data: 'admin_broadcast' }, { text: '🎬 Broadcast Film', callback_data: 'admin_film_bc_menu' }],
      ]
    }
  };
  if (editMsgId) {
    return await bot.editMessageText(text, { chat_id: chatId, message_id: editMsgId, ...opts }).catch(() => bot.sendMessage(chatId, text, opts));
  }
  return await bot.sendMessage(chatId, text, opts);
}

async function sendFilmBroadcastMenu(chatId, editMsgId = null) {
  const cfg = await getFilmBroadcastConfig(pool);
  const statusBadge = cfg.enabled ? '🟢 AKTIF' : '🔴 NONAKTIF';
  const hoursStr = cfg.hours.map(h => `${String(h).padStart(2, '0')}:00 WIB`).join(', ');
  const countPerDay = cfg.hours.length;
  const domainHint = (process.env.CALLBACK_URL || 'https://netbot-tawny.vercel.app/api/payment-callback').replace(/\/api\/payment-callback.*/, '');
  const cronUrl = `${domainHint}/api/cron/morning-broadcast?secret=${process.env.CRON_SECRET || 'CRON_SECRET_ANDA'}`;

  const text =
    `🎬 <b>PENGATURAN AUTO BROADCAST FILM NETFLIX</b>\n\n` +
    `• <b>Status:</b> ${statusBadge}\n` +
    `• <b>Frekuensi:</b> <b>${countPerDay}x sehari</b>\n` +
    `• <b>Jam Aktif (WIB):</b> <code>${hoursStr}</code>\n\n` +
    `💡 <i>Catatan Vercel Hobby (Gratis): cron bawaan Vercel hanya jalan 1x sehari (08:30 WIB). Jika Anda set 2x–4x sehari, pasang cron tiap jam (<code>30 * * * *</code>) di cPanel/cron-job.org ke:</i>\n<code>${cronUrl}</code>`;

  const toggleLabel = cfg.enabled ? '🔴 Nonaktifkan Auto Broadcast' : '🟢 Aktifkan Auto Broadcast';
  const opts = {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [{ text: toggleLabel, callback_data: 'admin_film_bc_toggle' }],
        [
          { text: `${countPerDay === 1 ? '✅ ' : ''}1x (08:00)`, callback_data: 'admin_film_bc_preset_1' },
          { text: `${countPerDay === 2 ? '✅ ' : ''}2x (08, 19)`, callback_data: 'admin_film_bc_preset_2' }
        ],
        [
          { text: `${countPerDay === 3 ? '✅ ' : ''}3x (08, 13, 20)`, callback_data: 'admin_film_bc_preset_3' },
          { text: `${countPerDay === 4 ? '✅ ' : ''}4x (08, 12, 17, 21)`, callback_data: 'admin_film_bc_preset_4' }
        ],
        [{ text: '✏️ Atur Jam Manual (WIB)', callback_data: 'admin_film_bc_custom_hours' }],
        [
          { text: '🎬 Tes Preview (Ke Admin)', callback_data: 'admin_test_morning_bc' },
          { text: '🚀 Kirim Sekarang', callback_data: 'admin_film_bc_send_now' }
        ],
        [{ text: '🔙 Kembali ke Panel Admin', callback_data: 'admin_panel_back' }]
      ]
    }
  };

  if (editMsgId) {
    return await bot.editMessageText(text, { chat_id: chatId, message_id: editMsgId, ...opts }).catch(() => bot.sendMessage(chatId, text, opts));
  }
  return await bot.sendMessage(chatId, text, opts);
}

async function executeManualBroadcast(message) {
  const startTime = Date.now();
  const [users] = await pool.execute('SELECT chat_id FROM users WHERE is_active = 1');
  let sentCount = 0;
  const batchSize = 20;
  const batchDelayMs = users.length > 400 ? 650 : 800;

  for (let i = 0; i < users.length; i += batchSize) {
    if (Date.now() - startTime > 52000) break;
    const batch = users.slice(i, i + batchSize);
    const results = await Promise.allSettled(
      batch.map(u => bot.sendMessage(u.chat_id, message, { parse_mode: 'Markdown' }))
    );

    const blockedIds = [];
    results.forEach((res, idx) => {
      if (res.status === 'fulfilled') {
        sentCount++;
      } else {
        const desc = (res.reason?.response?.body?.description || res.reason?.message || '').toLowerCase();
        const code = res.reason?.response?.statusCode || res.reason?.code;
        if (code === 403 || desc.includes('forbidden') || desc.includes('blocked') || desc.includes('chat not found') || desc.includes('deactivated')) {
          blockedIds.push(batch[idx].chat_id);
        }
      }
    });

    if (blockedIds.length > 0) {
      const placeholders = blockedIds.map(() => '?').join(',');
      await pool.execute(`UPDATE users SET is_active = 0 WHERE chat_id IN (${placeholders})`, blockedIds).catch(() => {});
    }

    if (i + batchSize < users.length) {
      await new Promise(resolve => setTimeout(resolve, batchDelayMs));
    }
  }

  return { sentCount, totalUsers: users.length };
}

async function buildOrderConfirmation(chatId, requestedQty = 1) {
  const [[stocks], [settings], [uRows]] = await Promise.all([
    pool.execute('SELECT COUNT(*) as count FROM stocks WHERE status = "available"'),
    pool.execute('SELECT value FROM settings WHERE name = "price"'),
    pool.execute('SELECT balance FROM users WHERE chat_id = ?', [chatId])
  ]);
  const stockCount = Number(stocks[0]?.count || 0);
  if (stockCount === 0) {
    return { outOfStock: true };
  }

  const maxQty = Math.min(stockCount, 10);
  const qty = Math.max(1, Math.min(Number(requestedQty) || 1, maxQty));

  const unitPrice = Number(settings[0]?.value) || 30000;
  const totalPrice = unitPrice * qty;

  const currentBalance = Number(uRows[0]?.balance || 0);

  const qtyRow = [
    { text: qty > 1 ? '➖' : '·', callback_data: qty > 1 ? `order_qty_${qty - 1}` : 'noop' },
    { text: `📦 ${qty} Akun`, callback_data: 'noop' },
    { text: qty < maxQty ? '➕' : '·', callback_data: qty < maxQty ? `order_qty_${qty + 1}` : 'noop' }
  ];

  const inlineButtons = [qtyRow];
  if (currentBalance >= totalPrice) {
    inlineButtons.push([{ text: `💳 Bayar Pakai Saldo (Rp ${totalPrice.toLocaleString('id-ID')})`, callback_data: `pay_balance_${totalPrice}_${qty}` }]);
  }
  inlineButtons.push([{ text: `📱 Bayar Pakai QRIS (Rp ${totalPrice.toLocaleString('id-ID')})`, callback_data: `confirm_order_${totalPrice}_${qty}` }]);
  inlineButtons.push([{ text: `❌ Batal`, callback_data: `cancel_order` }]);

  let balanceText = `💰 *Saldo Anda:* \`Rp ${currentBalance.toLocaleString('id-ID')}\`\n`;
  if (currentBalance >= totalPrice) {
    balanceText += `✅ *Saldo mencukupi!* Anda dapat membayar langsung dengan saldo tanpa perlu transfer.\n`;
  } else {
    balanceText += `ℹ️ _Saldo tidak cukup untuk bayar langsung. Anda dapat membayar via QRIS atau isi saldo lewat admin._\n`;
  }

  const text =
    `📦 *Konfirmasi Pesanan Netflix*\n\n` +
    `🔢 *Jumlah:* \`${qty} akun\` _(Stok tersedia: ${stockCount}, maks ${maxQty}/order)_\n` +
    `💵 *Harga Satuan:* \`Rp ${unitPrice.toLocaleString('id-ID')}\`\n` +
    `🧾 *Total Bayar:* \`Rp ${totalPrice.toLocaleString('id-ID')}\`\n` +
    `${balanceText}━━━━━━━━━━━━━━━\nAtur jumlah dengan ➖ / ➕ lalu pilih metode pembayaran:`;

  return {
    outOfStock: false,
    text,
    opts: {
      reply_markup: { inline_keyboard: inlineButtons },
      parse_mode: 'Markdown'
    }
  };
}

async function processSuccessfulPayment(orderId, chatId, realOrderId, totalPrice, buyerName, paymentMethod = 'qris', qty = 1) {
  // Kunci order secara atomik agar callback & tombol Cek Pembayaran tidak memproses ganda
  const [claimRes] = await pool.execute(
    'UPDATE orders SET status = "success" WHERE id = ? AND status = "pending"',
    [orderId]
  );
  if (!claimRes || claimRes.affectedRows === 0) {
    return false;
  }

  const targetQty = Math.max(1, Number(qty) || 1);
  const unitPrice = Math.round(totalPrice / targetQty);
  const deliveredOrders = [];

  while (deliveredOrders.length < targetQty) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [stocks] = await connection.execute(
        'SELECT id, cookie FROM stocks WHERE status = "available" LIMIT 1 FOR UPDATE'
      );

      if (stocks.length === 0) {
        await connection.rollback();
        connection.release();
        break; // Stok habis
      }

      const candidateId = stocks[0].id;
      const candidateCookie = stocks[0].cookie;

      // Verifikasi keaktifan cookie sebelum diserahkan ke pembeli (Auto-Garansi On-Demand)
      let isAlive = false;
      try {
        await NetflixCheckerFromCookies(candidateCookie);
        isAlive = true;
      } catch (checkErr) {
        if (checkErr.message === 'Cookie netflix tidak valid') {
          console.log(`[Auto-Garansi Pembelian] Cookie mati ditemukan (ID: ${candidateId}). Otomatis dihapus dari stok database.`);
          await connection.execute('DELETE FROM stocks WHERE id = ?', [candidateId]);
          await connection.commit();
          connection.release();
          continue; // Lanjut cari stok berikutnya yang aktif
        } else {
          console.warn(`[Auto-Garansi Pembelian] Warning checker (ID: ${candidateId}):`, checkErr.message);
          isAlive = true;
        }
      }

      if (isAlive) {
        let itemOrderId = orderId;
        if (deliveredOrders.length === 0) {
          await connection.execute(
            'UPDATE orders SET status = "success", cookie = ?, price = ?, qty = 1 WHERE id = ?',
            [candidateCookie, unitPrice, orderId]
          );
        } else {
          const [ins] = await connection.execute(
            'INSERT INTO orders (chat_id, user_name, status, price, cookie, payment_method, qty) VALUES (?, ?, "success", ?, ?, ?, 1)',
            [chatId, buyerName, unitPrice, candidateCookie, paymentMethod]
          );
          itemOrderId = ins.insertId;
        }
        await connection.execute('UPDATE stocks SET status = "sold" WHERE id = ?', [candidateId]);
        await connection.commit();
        connection.release();
        deliveredOrders.push({ orderId: itemOrderId, cookie: candidateCookie });
      }
    } catch (dbErr) {
      console.error('Database Error in processSuccessfulPayment:', dbErr);
      try { await connection.rollback(); } catch (e) {}
      connection.release();
      break;
    }
  }

  if (deliveredOrders.length > 0) {
    const missingQty = targetQty - deliveredOrders.length;
    let refundNote = '';
    if (missingQty > 0) {
      const refundAmount = missingQty * unitPrice;
      await pool.execute('UPDATE users SET balance = balance + ? WHERE chat_id = ?', [refundAmount, chatId]).catch(() => {});
      refundNote = `\n\n⚠️ *Catatan:* Stok aktif tersisa hanya *${deliveredOrders.length}* dari *${targetQty}* akun. Selisih sebesar *Rp ${refundAmount.toLocaleString('id-ID')}* telah otomatis dikembalikan ke *Saldo Akun* Anda.`;
    }

    if (deliveredOrders.length === 1) {
      const item = deliveredOrders[0];
      const opts = {
        reply_markup: {
          inline_keyboard: [
            [
              { text: '🔑 Login Browser', callback_data: `login_browser_new_${item.orderId}` },
              { text: '📺 Login TV', callback_data: `login_tv_new_${item.orderId}` }
            ],
            [
              { text: '🍪 Ambil Cookie', callback_data: `get_cookie_${item.orderId}` }
            ]
          ]
        }
      };
      await bot.sendMessage(
        chatId,
        `🎉 *Pembayaran Berhasil!* ✅\n\nTerima kasih telah berlangganan. Akun Anda telah diverifikasi aktif dan siap digunakan.${refundNote}\n\n👇 *Akses akun Anda di sini:*`,
        { ...opts, parse_mode: 'Markdown' }
      );
    } else {
      await bot.sendMessage(
        chatId,
        `🎉 *Pembayaran Berhasil!* ✅\n\nTerima kasih telah berlangganan *${deliveredOrders.length} akun Netflix*. Semua akun telah diverifikasi aktif dan siap digunakan.${refundNote}\n\n👇 *Berikut tombol akses untuk masing-masing akun:*`,
        { parse_mode: 'Markdown' }
      );
      for (let i = 0; i < deliveredOrders.length; i++) {
        const item = deliveredOrders[i];
        const itemCode = String(item.orderId).padStart(5, '0');
        await bot.sendMessage(
          chatId,
          `🎬 *Akun #${i + 1}* _(Order #${itemCode})_`,
          {
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [
                [
                  { text: '🔑 Login Browser', callback_data: `login_browser_new_${item.orderId}` },
                  { text: '📺 Login TV', callback_data: `login_tv_new_${item.orderId}` }
                ],
                [
                  { text: '🍪 Ambil Cookie', callback_data: `get_cookie_${item.orderId}` }
                ]
              ]
            }
          }
        );
      }
    }

    if (adminChatId) {
      const adminMsg = `🔔 *PESANAN BARU BERHASIL!*\n\n` +
        `🆔 *Order ID:* \`#${realOrderId}\`\n` +
        `👤 *Pembeli:* ${escapeMarkdown(buyerName)} (\`${chatId}\`)\n` +
        `🔢 *Qty:* \`${deliveredOrders.length}/${targetQty} akun\`\n` +
        `💵 *Total:* \`Rp ${(deliveredOrders.length * unitPrice).toLocaleString('id-ID')}\`\n` +
        `💳 *Metode:* \`${paymentMethod === 'balance' ? 'Saldo Akun' : 'QRIS'}\`\n` +
        `📦 *Status:* Sukses (Akun Terverifikasi Aktif)`;
      await bot.sendMessage(adminChatId, adminMsg, { parse_mode: 'Markdown' }).catch(err => console.error('Gagal kirim notif admin:', err));
    }
    return true;
  } else {
    await pool.execute('UPDATE orders SET status = "failed" WHERE id = ?', [orderId]);
    if (paymentMethod === 'balance') {
      await pool.execute('UPDATE users SET balance = balance + ? WHERE chat_id = ?', [totalPrice, chatId]);
      await bot.sendMessage(chatId, `❌ *Stok Habis!*\n\nMaaf, semua stok akun saat ini sedang kosong atau tidak tersedia.\n💰 Saldo Anda sebesar *Rp ${totalPrice.toLocaleString('id-ID')}* telah dikembalikan secara otomatis ke akun Anda.`, { parse_mode: 'Markdown' });
    } else {
      await bot.sendMessage(chatId, '❌ *Stok Habis!*\n\nMaaf, semua stok akun saat ini sedang kosong atau tidak tersedia. Silakan hubungi admin untuk pengembalian dana atau pengisian stok baru.', { parse_mode: 'Markdown' });
    }
    
    if (adminChatId) {
      await bot.sendMessage(adminChatId, `⚠️ *PERINGATAN STOK HABIS!*\n\nPesanan #${realOrderId} (${targetQty} akun) oleh ${escapeMarkdown(buyerName)} (${paymentMethod === 'balance' ? 'Saldo Akun' : 'QRIS'}) gagal karena semua stok cookie kosong/mati.`, { parse_mode: 'Markdown' }).catch(() => {});
    }
    return false;
  }
}


const mainMenu = {
  reply_markup: {
    inline_keyboard: [
      [{ text: '🛒 Order Netflix', callback_data: 'menu_order' }, { text: '📦 Cek Stok', callback_data: 'menu_check_stock' }],
      [{ text: '💰 Saldo Saya', callback_data: 'menu_balance' }, { text: '📜 Riwayat Order', callback_data: 'menu_history' }],
      [{ text: '🔑 Login Browser', callback_data: 'menu_login_browser' }, { text: '📺 Login TV', callback_data: 'menu_login_tv' }],
      [{ text: '🎬 Rekomendasi Film', callback_data: 'menu_recommendations' }, { text: '❓ Bantuan', callback_data: 'menu_help' }]
    ]
  }
};

// Menangkap koneksi polling yang terputus agar tidak membanjiri log / membuat server crash
if (!useWebhook) {
  bot.on('polling_error', (error) => {
    const msg = error.message || '';
    const code = error.code || '';
    // Redam log error sementara seperti timeout jaringan atau server Telegram 502/ETIMEDOUT
    if (
      code === 'EFATAL' ||
      code === 'ETIMEDOUT' ||
      code === 'ECONNRESET' ||
      msg.includes('502') ||
      msg.includes('ETIMEDOUT') ||
      msg.includes('AggregateError')
    ) {
      return;
    }
    console.error(`[Telegram Polling Error] ${code} - ${msg}`);
  });
}

async function handleMessage(msg) {
  try {
    const chatId = msg.chat.id;
    const text = msg.text;
    const editMsgId = msg._edit_message_id; // Parameter khusus untuk menangkap aksi edit pesan

    if (!text) return;

  // === Handler state admin interaktif (input saldo via tombol) ===
  const currentAdminState = (adminChatId && String(chatId) === String(adminChatId))
    ? await getAdminState(chatId)
    : null;
  if (currentAdminState) {
    const state = currentAdminState;

    if (state.step === 'waiting_target_id') {
      const targetId = text.trim();
      if (!/^\d+$/.test(targetId)) {
        return await bot.sendMessage(chatId, '❌ Chat ID tidak valid. Masukkan angka saja.\n\nKetik /admin untuk batal.', { parse_mode: 'Markdown' });
      }
      state.targetChatId = targetId;
      state.step = 'waiting_amount';
      await setAdminState(chatId, state);

      const actionLabel = state.action === 'tambah' ? '➕ Tambah' : state.action === 'kurangi' ? '➖ Kurangi' : '🟰 Set';
      return await bot.sendMessage(chatId,
        `${actionLabel} Saldo untuk Chat ID \`${targetId}\`\n\nMasukkan *nominal* (dalam rupiah, angka saja):\nContoh: \`50000\``,
        {
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '❌ Batal', callback_data: 'admin_panel_back' }]] }
        }
      );
    }

    if (state.step === 'waiting_amount') {
      const amount = parseInt(text.trim(), 10);
      if (isNaN(amount) || amount < 0) {
        return await bot.sendMessage(chatId, '❌ Nominal tidak valid. Masukkan angka saja.\n\nKetik /admin untuk batal.', { parse_mode: 'Markdown' });
      }

      const { action, targetChatId } = state;
      await deleteAdminState(chatId);

      try {
        const [uRows] = await pool.execute('SELECT chat_id, user_name, balance FROM users WHERE chat_id = ?', [targetChatId]);
        if (uRows.length === 0) {
          await pool.execute('INSERT INTO users (chat_id, user_name, balance) VALUES (?, ?, 0)', [targetChatId, 'User']);
        }

        let noteText = '';
        if (action === 'set') {
          await pool.execute('UPDATE users SET balance = ? WHERE chat_id = ?', [amount, targetChatId]);
          noteText = `diatur menjadi`;
        } else if (action === 'kurangi') {
          await pool.execute('UPDATE users SET balance = GREATEST(0, balance - ?) WHERE chat_id = ?', [amount, targetChatId]);
          noteText = `dikurangi`;
        } else {
          await pool.execute('UPDATE users SET balance = balance + ? WHERE chat_id = ?', [amount, targetChatId]);
          noteText = `ditambah`;
        }

        const [newRows] = await pool.execute('SELECT balance, user_name FROM users WHERE chat_id = ?', [targetChatId]);
        const newBal = newRows[0]?.balance || 0;
        const targetName = newRows[0]?.user_name || 'User';

        const emoji = action === 'tambah' ? '✅' : action === 'kurangi' ? '⚠️' : 'ℹ️';
        await bot.sendMessage(chatId,
          `${emoji} *Saldo Berhasil Diperbarui!*\n\n👤 *User:* ${escapeMarkdown(targetName)} (\`${targetChatId}\`)\n💰 *Saldo Baru:* \`Rp ${newBal.toLocaleString('id-ID')}\``,
          {
            parse_mode: 'Markdown',
            reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali ke Panel Admin', callback_data: 'admin_panel_back' }]] }
          }
        );

        // Notif ke user
        const userMsg = action === 'kurangi'
          ? `⚠️ *Pemberitahuan Saldo*\n\nAdmin telah memotong saldo Anda sebesar *Rp ${amount.toLocaleString('id-ID')}*.\n💰 *Saldo Anda Sekarang:* *Rp ${newBal.toLocaleString('id-ID')}*`
          : `🎉 *Saldo Anda Telah Diperbarui!*\n\nAdmin telah ${noteText} saldo Anda sebesar *Rp ${amount.toLocaleString('id-ID')}*.\n💰 *Saldo Anda Sekarang:* *Rp ${newBal.toLocaleString('id-ID')}*\n\nGunakan menu *🛒 Order Netflix* untuk mulai berlangganan.`;
        await bot.sendMessage(targetChatId, userMsg, { parse_mode: 'Markdown' }).catch(() => {});
      } catch (e) {
        await deleteAdminState(chatId);
        await bot.sendMessage(chatId, `❌ Gagal memperbarui saldo: ${e.message}`);
      }
      return;
    }

    if (state.step === 'waiting_cek_id') {
      const targetId = text.trim();
      await deleteAdminState(chatId);
      if (!/^\d+$/.test(targetId)) {
        return await bot.sendMessage(chatId, '❌ Chat ID tidak valid.', { parse_mode: 'Markdown' });
      }
      try {
        const [uRows] = await pool.execute('SELECT chat_id, user_name, balance, created_at FROM users WHERE chat_id = ?', [targetId]);
        if (uRows.length === 0) {
          return await bot.sendMessage(chatId, `❌ User dengan ID \`${targetId}\` belum terdaftar.`, {
            parse_mode: 'Markdown',
            reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali ke Panel Admin', callback_data: 'admin_panel_back' }]] }
          });
        }
        const user = uRows[0];
        const [orderRows] = await pool.execute('SELECT COUNT(*) as count FROM orders WHERE chat_id = ? AND status = "success"', [targetId]);
        const totalOrder = orderRows[0]?.count || 0;
        return await bot.sendMessage(chatId,
          `👤 *Info Pengguna:*\n\n🆔 *Chat ID:* \`${user.chat_id}\`\n📛 *Nama:* ${escapeMarkdown(user.user_name || '-')}\n💰 *Saldo:* \`Rp ${(user.balance || 0).toLocaleString('id-ID')}\`\n📦 *Order Sukses:* ${totalOrder}\n📅 *Terdaftar:* ${new Date(user.created_at).toLocaleDateString('id-ID')}`,
          {
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [
                [
                  { text: '➕ Tambah Saldo', callback_data: `admin_saldo_tambah_to_${user.chat_id}` },
                  { text: '➖ Kurangi', callback_data: `admin_saldo_kurangi_to_${user.chat_id}` }
                ],
                [{ text: '🔙 Kembali ke Panel Admin', callback_data: 'admin_panel_back' }]
              ]
            }
          }
        );
      } catch (e) {
        await bot.sendMessage(chatId, `❌ Gagal cek user: ${e.message}`);
      }
      return;
    }

    if (state.step === 'waiting_broadcast_msg') {
      await setAdminState(chatId, { step: 'confirm_broadcast', message: text });
      return await bot.sendMessage(
        chatId,
        `📢 *Konfirmasi Broadcast*\n\nPratinjau pesan:\n\n${text}\n\n_Kirim pesan ini ke semua user aktif?_`,
        {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [
              [
                { text: '✅ Kirim Sekarang', callback_data: 'admin_broadcast_confirm' },
                { text: '❌ Batal', callback_data: 'admin_panel_back' }
              ]
            ]
          }
        }
      ).catch(async () => {
        return await bot.sendMessage(
          chatId,
          `📢 Konfirmasi Broadcast\n\nPratinjau pesan:\n\n${text}\n\nKirim pesan ini ke semua user aktif?`,
          {
            reply_markup: {
              inline_keyboard: [
                [
                  { text: '✅ Kirim Sekarang', callback_data: 'admin_broadcast_confirm' },
                  { text: '❌ Batal', callback_data: 'admin_panel_back' }
                ]
              ]
            }
          }
        );
      });
    }

    if (state.step === 'waiting_new_price') {
      const newPrice = parseInt(text.replace(/[^0-9]/g, ''), 10);
      if (isNaN(newPrice) || newPrice <= 0) {
        return await bot.sendMessage(chatId, '❌ Harga tidak valid. Masukkan angka positif saja (contoh: `3500`).\n\nKetik /admin untuk batal.', { parse_mode: 'Markdown' });
      }
      await deleteAdminState(chatId);
      try {
        await pool.execute('UPDATE settings SET value = ? WHERE name = "price"', [String(newPrice)]);
        return await bot.sendMessage(
          chatId,
          `✅ *Harga Berhasil Diperbarui!*\n\n💵 *Harga Baru:* \`Rp ${newPrice.toLocaleString('id-ID')}\` / akun`,
          {
            parse_mode: 'Markdown',
            reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali ke Panel Admin', callback_data: 'admin_panel_back' }]] }
          }
        );
      } catch (e) {
        return await bot.sendMessage(chatId, `❌ Gagal memperbarui harga: ${e.message}`);
      }
    }

    if (state.step === 'waiting_film_bc_hours') {
      const hours = parseFilmHoursInput(text);
      if (hours.length === 0) {
        return await bot.sendMessage(chatId, '❌ Format jam tidak valid. Masukkan angka jam <code>0-23</code> dipisahkan koma (contoh: <code>8, 19</code> atau <code>9, 14, 21</code>).', { parse_mode: 'HTML' });
      }
      await deleteAdminState(chatId);
      const curCfg = await getFilmBroadcastConfig(pool);
      await saveFilmBroadcastConfig(pool, { enabled: curCfg.enabled, hours });
      await bot.sendMessage(chatId, `✅ Jadwal broadcast film diperbarui menjadi <b>${hours.length}x sehari</b> (${hours.map(h => `${String(h).padStart(2, '0')}:00 WIB`).join(', ')}).`, { parse_mode: 'HTML' });
      return await sendFilmBroadcastMenu(chatId);
    }
  }

  // Cek cooldown anti-spam (Rate Limiter) - Hanya untuk pesan ketikan langsung dari user
  const isRealMessage = msg.message_id !== undefined;
  if (isRealMessage && !checkCooldown(chatId)) {
    if (!editMsgId) {
      await bot.sendMessage(chatId, '⚠️ *Tolong jangan spam bot.* Harap tunggu 1.5 detik sebelum mencoba lagi.', { parse_mode: 'Markdown' }).catch(() => {});
    }
    return;
  }

  // Merekam setiap user yang berinteraksi dengan bot
  const senderFrom = msg.from || {};
  const senderFirstName = senderFrom.first_name || 'User';
  const senderLastName = senderFrom.last_name ? ` ${senderFrom.last_name}` : '';
  const senderUname = senderFrom.username ? ` (@${senderFrom.username})` : '';
  const senderName = `${senderFirstName}${senderLastName}${senderUname}`;

  if (!msg._is_simulated) {
    try {
      await pool.execute(
        'INSERT INTO users (chat_id, user_name, is_active) VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE user_name = VALUES(user_name), is_active = 1',
        [chatId, senderName]
      );
    } catch (err) {
      console.error('Gagal menyimpan data user:', err.message);
    }
  }

  // Fungsi bantuan pintar untuk mengedit (replace) atau mengirim pesan baru
  const sendOrEdit = async (chatId, text, options) => {
    if (editMsgId) {
      try {
        return await bot.editMessageText(text, { chat_id: chatId, message_id: editMsgId, ...options });
      } catch (e) {
        return await bot.sendMessage(chatId, text, options); // Fallback jika edit gagal
      }
    } else {
      return await bot.sendMessage(chatId, text, options);
    }
  };

  const backMenuOpts = {
    reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_main' }]] },
    parse_mode: 'Markdown'
  };

  // === Perintah Khusus Admin Telegram ===
  if (text.startsWith('/tambahsaldo') || text.startsWith('/addsaldo')) {
    if (!adminChatId || String(chatId) !== String(adminChatId)) {
      return await bot.sendMessage(chatId, '⛔ *Akses Ditolak!*\nPerintah ini hanya dapat dijalankan oleh Admin.', { parse_mode: 'Markdown' });
    }
    const parts = text.trim().split(/\s+/);
    const targetChatId = parts[1];
    const amount = parseInt(parts[2], 10);

    if (!targetChatId || isNaN(amount) || amount <= 0) {
      return await bot.sendMessage(chatId, '⚠️ *Format Penggunaan:*\n`/tambahsaldo <chat_id> <nominal>`\n\n*Contoh:*\n`/tambahsaldo 123456789 50000`', { parse_mode: 'Markdown' });
    }

    try {
      const [uRows] = await pool.execute('SELECT chat_id, user_name, balance FROM users WHERE chat_id = ?', [targetChatId]);
      if (uRows.length === 0) {
        await pool.execute('INSERT INTO users (chat_id, user_name, balance) VALUES (?, ?, ?)', [targetChatId, 'User', amount]);
      } else {
        await pool.execute('UPDATE users SET balance = balance + ? WHERE chat_id = ?', [amount, targetChatId]);
      }

      const [newRows] = await pool.execute('SELECT balance, user_name FROM users WHERE chat_id = ?', [targetChatId]);
      const newBal = newRows[0]?.balance || 0;
      const targetName = newRows[0]?.user_name || 'User';

      await bot.sendMessage(chatId, `✅ *Berhasil Menambahkan Saldo!*\n\n👤 *User:* ${escapeMarkdown(targetName)} (\`${targetChatId}\`)\n➕ *Nominal Ditambah:* \`Rp ${amount.toLocaleString('id-ID')}\`\n💰 *Total Saldo Sekarang:* \`Rp ${newBal.toLocaleString('id-ID')}\``, { parse_mode: 'Markdown' });

      // Notifikasi otomatis ke user
      await bot.sendMessage(targetChatId, `🎉 *Saldo Anda Telah Ditambahkan!*\n\nAdmin telah menambahkan saldo sebesar *Rp ${amount.toLocaleString('id-ID')}* ke akun Anda.\n\n💰 *Saldo Anda Sekarang:* *Rp ${newBal.toLocaleString('id-ID')}*\n\nSilakan gunakan menu *🛒 Order Netflix* untuk mulai berlangganan.`, { parse_mode: 'Markdown' }).catch(e => console.log('Gagal kirim notif saldo ke user:', e.message));
    } catch (e) {
      console.error('Error /tambahsaldo:', e);
      await bot.sendMessage(chatId, `❌ Gagal menambahkan saldo: ${e.message}`);
    }
    return;
  }

  if (text.startsWith('/kurangisaldo') || text.startsWith('/minsaldo')) {
    if (!adminChatId || String(chatId) !== String(adminChatId)) {
      return await bot.sendMessage(chatId, '⛔ *Akses Ditolak!*\nPerintah ini hanya dapat dijalankan oleh Admin.', { parse_mode: 'Markdown' });
    }
    const parts = text.trim().split(/\s+/);
    const targetChatId = parts[1];
    const amount = parseInt(parts[2], 10);

    if (!targetChatId || isNaN(amount) || amount <= 0) {
      return await bot.sendMessage(chatId, '⚠️ *Format Penggunaan:*\n`/kurangisaldo <chat_id> <nominal>`\n\n*Contoh:*\n`/kurangisaldo 123456789 20000`', { parse_mode: 'Markdown' });
    }

    try {
      await pool.execute('UPDATE users SET balance = GREATEST(0, balance - ?) WHERE chat_id = ?', [amount, targetChatId]);
      const [newRows] = await pool.execute('SELECT balance, user_name FROM users WHERE chat_id = ?', [targetChatId]);
      const newBal = newRows[0]?.balance || 0;
      const targetName = newRows[0]?.user_name || 'User';

      await bot.sendMessage(chatId, `✅ *Saldo Berhasil Dikurangi!*\n\n👤 *User:* ${escapeMarkdown(targetName)} (\`${targetChatId}\`)\n➖ *Nominal Dikurangi:* \`Rp ${amount.toLocaleString('id-ID')}\`\n💰 *Total Saldo Sekarang:* \`Rp ${newBal.toLocaleString('id-ID')}\``, { parse_mode: 'Markdown' });

      await bot.sendMessage(targetChatId, `⚠️ *Pemberitahuan Saldo*\n\nAdmin telah memotong saldo Anda sebesar *Rp ${amount.toLocaleString('id-ID')}*.\n💰 *Saldo Anda Sekarang:* *Rp ${newBal.toLocaleString('id-ID')}*`, { parse_mode: 'Markdown' }).catch(e => console.log('Gagal kirim notif saldo ke user:', e.message));
    } catch (e) {
      console.error('Error /kurangisaldo:', e);
      await bot.sendMessage(chatId, `❌ Gagal mengurangi saldo: ${e.message}`);
    }
    return;
  }

  if (text.startsWith('/setsaldo')) {
    if (!adminChatId || String(chatId) !== String(adminChatId)) {
      return await bot.sendMessage(chatId, '⛔ *Akses Ditolak!*\nPerintah ini hanya dapat dijalankan oleh Admin.', { parse_mode: 'Markdown' });
    }
    const parts = text.trim().split(/\s+/);
    const targetChatId = parts[1];
    const amount = parseInt(parts[2], 10);

    if (!targetChatId || isNaN(amount) || amount < 0) {
      return await bot.sendMessage(chatId, '⚠️ *Format Penggunaan:*\n`/setsaldo <chat_id> <nominal>`\n\n*Contoh:*\n`/setsaldo 123456789 50000`', { parse_mode: 'Markdown' });
    }

    try {
      const [uRows] = await pool.execute('SELECT chat_id FROM users WHERE chat_id = ?', [targetChatId]);
      if (uRows.length === 0) {
        await pool.execute('INSERT INTO users (chat_id, user_name, balance) VALUES (?, ?, ?)', [targetChatId, 'User', amount]);
      } else {
        await pool.execute('UPDATE users SET balance = ? WHERE chat_id = ?', [amount, targetChatId]);
      }

      const [newRows] = await pool.execute('SELECT balance, user_name FROM users WHERE chat_id = ?', [targetChatId]);
      const newBal = newRows[0]?.balance || 0;
      const targetName = newRows[0]?.user_name || 'User';

      await bot.sendMessage(chatId, `✅ *Saldo Berhasil Diatur!*\n\n👤 *User:* ${escapeMarkdown(targetName)} (\`${targetChatId}\`)\n🟰 *Saldo Baru:* \`Rp ${newBal.toLocaleString('id-ID')}\``, { parse_mode: 'Markdown' });

      await bot.sendMessage(targetChatId, `ℹ️ *Pemberitahuan Saldo*\n\nSaldo akun Anda telah disesuaikan oleh Admin.\n💰 *Saldo Anda Sekarang:* *Rp ${newBal.toLocaleString('id-ID')}*`, { parse_mode: 'Markdown' }).catch(e => console.log('Gagal kirim notif saldo ke user:', e.message));
    } catch (e) {
      console.error('Error /setsaldo:', e);
      await bot.sendMessage(chatId, `❌ Gagal mengatur saldo: ${e.message}`);
    }
    return;
  }

  if (text.startsWith('/ceksaldo')) {
    if (!adminChatId || String(chatId) !== String(adminChatId)) {
      return await bot.sendMessage(chatId, '⛔ *Akses Ditolak!*\nPerintah ini hanya dapat dijalankan oleh Admin.', { parse_mode: 'Markdown' });
    }
    const parts = text.trim().split(/\s+/);
    const targetChatId = parts[1];

    if (!targetChatId) {
      return await bot.sendMessage(chatId, '⚠️ *Format Penggunaan:*\n`/ceksaldo <chat_id>`', { parse_mode: 'Markdown' });
    }

    try {
      const [uRows] = await pool.execute('SELECT chat_id, user_name, balance, created_at FROM users WHERE chat_id = ?', [targetChatId]);
      if (uRows.length === 0) {
        return await bot.sendMessage(chatId, `❌ User dengan ID \`${targetChatId}\` belum terdaftar di database.`, { parse_mode: 'Markdown' });
      }

      const user = uRows[0];
      const [orderRows] = await pool.execute('SELECT COUNT(*) as count FROM orders WHERE chat_id = ? AND status = "success"', [targetChatId]);
      const totalOrder = orderRows[0]?.count || 0;

      await bot.sendMessage(chatId, `👤 *Informasi Pengguna:*\n\n🆔 *Chat ID:* \`${user.chat_id}\`\n📛 *Nama:* ${escapeMarkdown(user.user_name || '-')}\n💰 *Saldo:* \`Rp ${(user.balance || 0).toLocaleString('id-ID')}\`\n📦 *Order Sukses:* ${totalOrder}\n📅 *Terdaftar:* ${new Date(user.created_at).toLocaleDateString('id-ID')}`, { parse_mode: 'Markdown' });
    } catch (e) {
      console.error('Error /ceksaldo:', e);
      await bot.sendMessage(chatId, `❌ Gagal cek saldo: ${e.message}`);
    }
    return;
  }

  if (text === '/helpadmin' || text === '/admin') {
    if (!adminChatId || String(chatId) !== String(adminChatId)) {
      return await bot.sendMessage(chatId, '⛔ *Akses Ditolak!*\nPerintah ini hanya dapat dijalankan oleh Admin.', { parse_mode: 'Markdown' });
    }
    return await sendAdminPanel(chatId);
  }

  // === Menu Saldo Pengguna ===
  if (text === '💰 Saldo Saya' || text.startsWith('/saldo')) {
    try {
      const [uRows] = await pool.execute('SELECT balance FROM users WHERE chat_id = ?', [chatId]);
      const balance = uRows[0]?.balance || 0;

      const [contactRows] = await pool.execute('SELECT value FROM settings WHERE name = "contact"');
      const contactMsg = contactRows[0]?.value || '👉 Hubungi admin kami: @Xen_Ho';

      const balanceMsg = `💰 *Informasi Saldo Anda*\n\n` +
        `👤 *Chat ID:* \`${chatId}\`\n` +
        `💵 *Sisa Saldo:* *Rp ${balance.toLocaleString('id-ID')}*\n\n` +
        `━━━━━━━━━━━━━━━\n` +
        `💡 *Cara Isi Saldo:*\n` +
        `Untuk melakukan pengisian saldo, silakan hubungi admin kami dengan mengirimkan bukti transfer beserta *Chat ID* Anda.\n\n` +
        `${contactMsg}`;

      const balanceOpts = {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🛒 Order Netflix', callback_data: 'menu_order' }],
            [{ text: '🔙 Kembali ke Menu Utama', callback_data: 'menu_main' }]
          ]
        },
        parse_mode: 'Markdown'
      };

      await sendOrEdit(chatId, balanceMsg, balanceOpts);
    } catch (err) {
      console.error('Saldo Menu Error:', err);
      await sendOrEdit(chatId, '❌ Terjadi kesalahan saat memeriksa saldo.', backMenuOpts);
    }
    return;
  }

  if (text === '/start') {
    const startText = '✨ *Selamat datang di BOT Auto Order Netflix!*\n\nNikmati kemudahan akses Netflix dengan sistem otomatis.\n\n👇 *Silakan pilih menu di bawah ini:*';
    const startOpts = { ...mainMenu, parse_mode: 'Markdown' };

    if (editMsgId) {
      try {
        return await bot.editMessageText(startText, { chat_id: chatId, message_id: editMsgId, ...startOpts });
      } catch (e) { }
    }

    // Menghapus sisa reply keyboard lama yang mungkin masih menyangkut di aplikasi Telegram pembeli
    const cleanMsg = await bot.sendMessage(chatId, '🔄 Memperbarui tampilan...', { reply_markup: { remove_keyboard: true } });
    await bot.deleteMessage(chatId, cleanMsg.message_id).catch(() => { });

    await bot.sendMessage(chatId, startText, startOpts);
    return;
  }

  if (text === '/film' || text === '/rekomendasi' || text.startsWith('/film ') || text.startsWith('/rekomendasi ')) {
    try {
      const rec = await getRecommendedNetflixTitles(pool, 5);
      if (rec.items && rec.items.length > 0) {
        const msgHtml = buildDirectTmdbRecommendationMessage(rec.items);
        return await sendOrEdit(chatId, msgHtml, {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '🛒 Order Netflix Sekarang', callback_data: 'menu_order' }],
              [{ text: '🔙 Kembali ke Menu Utama', callback_data: 'menu_main' }]
            ]
          }
        });
      }
      const note = rec.source === 'missing_tmdb_key'
        ? '⚠️ <b>Rekomendasi Film belum aktif:</b> <code>TMDB_API_KEY</code> belum diset di Environment Variables server.'
        : '⚠️ Gagal mengambil daftar film terbaru dari TMDB saat ini. Silakan coba lagi beberapa saat.';
      return await sendOrEdit(chatId, note, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_main' }]] }
      });
    } catch (err) {
      return await sendOrEdit(chatId, `❌ Gagal memuat rekomendasi film: ${err.message}`, backMenuOpts);
    }
  }

  if (text === '🛒 Order Netflix' || text.startsWith('/order')) {
    try {
      // Menggagalkan pesanan pending yang sudah lewat 15 menit agar pembeli tidak stuck
      await pool.execute('UPDATE orders SET status = "failed" WHERE chat_id = ? AND status = "pending" AND created_at < (NOW() - INTERVAL 15 MINUTE)', [chatId]);

      const [pending] = await pool.execute('SELECT id FROM orders WHERE chat_id = ? AND status = "pending"', [chatId]);
      if (pending.length > 0) {
        return await sendOrEdit(chatId, '⏳ *Transaksi Pending!*\n\nAnda masih memiliki transaksi yang tertunda. Selesaikan pembayaran atau tunggu hingga pesanan batal otomatis.', backMenuOpts);
      }

      const conf = await buildOrderConfirmation(chatId, 1);
      if (conf.outOfStock) {
        return await sendOrEdit(chatId, '⚠️ *Stok Habis!*\n\nMaaf, stok Netflix saat ini sedang kosong. Silakan cek kembali beberapa saat lagi.', backMenuOpts);
      }

      await sendOrEdit(chatId, conf.text, conf.opts);
    } catch (error) {
      console.error('Order Netflix Error:', error);
      await sendOrEdit(chatId, '❌ Terjadi kesalahan saat memproses order.', backMenuOpts);
    }
    return;
  }

  if (text === '📦 Cek Stok' || text.startsWith('/stok')) {
    try {
      const [stocks] = await pool.execute('SELECT COUNT(*) as count FROM stocks WHERE status = "available"');
      const stockCount = stocks[0].count;
      let msg = `📦 *Informasi Stok Netflix*\n\n`;
      if (stockCount > 0) {
        msg += `✅ Saat ini tersedia *${stockCount} akun* yang siap diorder.`;
      } else {
        msg += `❌ Maaf, stok saat ini sedang *kosong*. Silakan cek kembali beberapa saat lagi.`;
      }
      await sendOrEdit(chatId, msg, backMenuOpts);
    } catch (error) {
      console.error('Check Stock Error:', error);
      await sendOrEdit(chatId, '❌ Terjadi kesalahan saat mengecek stok.', backMenuOpts);
    }
    return;
  }

  if (text === ' Riwayat Order' || text.startsWith('/history')) {
    await sendHistoryPage(chatId, 0, editMsgId);
    return;
  }

  if (text === '🔑 Login Browser' || text === '📺 Login TV' || text.startsWith('/login')) {
    const isTV = text === '📺 Login TV' || text.startsWith('/logintv');
    try {
      const [rows] = await pool.execute('SELECT id, created_at FROM orders WHERE chat_id = ? AND status = "success" AND cookie IS NOT NULL ORDER BY created_at DESC', [chatId]);

      if (rows.length === 0) {
        return await sendOrEdit(chatId, '❌ *Tidak Ada Akun Aktif*\n\nAnda tidak memiliki pesanan yang aktif atau cookie sudah kadaluarsa.', backMenuOpts);
      }

      if (rows.length === 1) {
        const orderId = rows[0].id;
        await sendLoginLink(chatId, orderId, isTV, 0, false);
      } else {
        const buttons = [];
        rows.forEach(row => {
          buttons.push([
            {
              text: `📦 Order #${String(row.id).padStart(5, '0')} (${new Date(row.created_at).toLocaleDateString()})`,
              callback_data: `login_${isTV ? 'tv' : 'browser'}_${row.id}`
            }
          ]);
          buttons.push([
            {
              text: `🍪 Ambil Cookie`,
              callback_data: `get_cookie_${row.id}`
            },
            {
              text: `🗑️`,
              callback_data: `confirm_delete_acc_${row.id}`
            }
          ]);
        });
        buttons.push([{ text: '🧹 Bersihkan Akun Mati', callback_data: 'clean_dead_accounts' }]);
        buttons.push([{ text: '🔙 Kembali', callback_data: 'menu_main' }]);
        await sendOrEdit(chatId, `🔐 *Pilih Akun Netflix*\n\nSilakan pilih akun yang ingin Anda gunakan untuk *Login ${isTV ? 'TV' : 'Browser'}*:\n\n💡 *Tips:* Anda dapat menekan **🗑️** di bawah order untuk menyembunyikannya dari daftar ini.`, {
          reply_markup: { inline_keyboard: buttons },
          parse_mode: 'Markdown'
        });
      }
    } catch (error) {
      console.error('Login Menu Error:', error);
      await sendOrEdit(chatId, 'Terjadi kesalahan saat mengecek login.', backMenuOpts);
    }
    return;
  }

  if (text === '❓ Bantuan' || text.startsWith('/help')) {
    try {
      const [rows] = await pool.execute('SELECT value FROM settings WHERE name = "contact"');
      const contactMsg = rows[0]?.value || '❓ *Pusat Bantuan*\n\nAda kendala dengan akun Anda? Hubungi admin kami:\n👉 @Xen_Ho';
      await sendOrEdit(chatId, contactMsg, backMenuOpts);
    } catch (error) {
      console.error('Help Error:', error);
      await sendOrEdit(chatId, '❓ *Pusat Bantuan*\n\nGagal mengambil kontak dari sistem, silakan coba lagi.', backMenuOpts);
    }
    return;
  }
  } catch (globalMsgError) {
    console.error('Global Message Handler Error:', globalMsgError);
  }
}

async function handleCallbackQuery(query) {
  try {
    const chatId = query.message.chat.id;
    const data = query.data;

    // Cek cooldown anti-spam (Rate Limiter) untuk klik tombol (kecuali tombol +/- qty)
    const isQtyButton = data === 'noop' || (typeof data === 'string' && data.startsWith('order_qty_'));
    if (!isQtyButton && !checkCooldown(chatId)) {
      await bot.answerCallbackQuery(query.id, { text: '⏳ Tolong jangan spam! Harap tunggu sebentar.', show_alert: true }).catch(() => {});
      return;
    }

  // Mengambil informasi nama pembeli
  const from = query.from;
  const firstName = from.first_name || 'User';
  const lastName = from.last_name ? ` ${from.last_name}` : '';
  const uname = from.username ? ` (@${from.username})` : '';
  const buyerName = `${firstName}${lastName}${uname}`;

  // === Handler Tombol Panel Admin ===
  const isAdmin = adminChatId && String(chatId) === String(adminChatId);

  if (isAdmin && (data === 'admin_panel_back' || data === 'admin_panel_main')) {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    await deleteAdminState(chatId);
    return await sendAdminPanel(chatId, query.message.message_id);
  }

  if (isAdmin && (data === 'admin_saldo_tambah' || data === 'admin_saldo_kurangi' || data === 'admin_saldo_set')) {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    const action = data === 'admin_saldo_tambah' ? 'tambah' : data === 'admin_saldo_kurangi' ? 'kurangi' : 'set';
    const label = action === 'tambah' ? '➕ Tambah' : action === 'kurangi' ? '➖ Kurangi' : '🟰 Set';
    await setAdminState(chatId, { step: 'waiting_target_id', action });
    return await bot.sendMessage(chatId,
      `${label} Saldo\n\nMasukkan *Chat ID* user yang ingin diubah saldonya:`,
      {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '❌ Batal', callback_data: 'admin_panel_back' }]] }
      }
    );
  }

  // Shortcut: Tambah/Kurangi saldo langsung ke user tertentu dari menu cek user
  if (isAdmin && (data.startsWith('admin_saldo_tambah_to_') || data.startsWith('admin_saldo_kurangi_to_'))) {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    const isTambah = data.startsWith('admin_saldo_tambah_to_');
    const targetId = data.replace('admin_saldo_tambah_to_', '').replace('admin_saldo_kurangi_to_', '');
    const action = isTambah ? 'tambah' : 'kurangi';
    const label = isTambah ? '➕ Tambah' : '➖ Kurangi';
    await setAdminState(chatId, { step: 'waiting_amount', action, targetChatId: targetId });
    return await bot.sendMessage(chatId,
      `${label} Saldo untuk user \`${targetId}\`\n\nMasukkan *nominal* (angka saja):\nContoh: \`50000\``,
      {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '❌ Batal', callback_data: 'admin_panel_back' }]] }
      }
    );
  }

  if (isAdmin && data === 'admin_cek_user') {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    await setAdminState(chatId, { step: 'waiting_cek_id' });
    return await bot.sendMessage(chatId,
      `🔍 *Cek User*\n\nMasukkan *Chat ID* user yang ingin dicek:`,
      {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '❌ Batal', callback_data: 'admin_panel_back' }]] }
      }
    );
  }

  if (isAdmin && data === 'admin_ubah_harga') {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    const [priceRows] = await pool.execute('SELECT value FROM settings WHERE name = "price"');
    const currentPrice = Number(priceRows[0]?.value) || 30000;
    await setAdminState(chatId, { step: 'waiting_new_price' });
    return await bot.sendMessage(
      chatId,
      `💵 *Ubah Harga Netflix*\n\nHarga saat ini: \`Rp ${currentPrice.toLocaleString('id-ID')}\`\n\nMasukkan *harga baru* per akun (angka saja, contoh: \`3500\`):`,
      {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '❌ Batal', callback_data: 'admin_panel_back' }]] }
      }
    );
  }

  if (isAdmin && data === 'admin_broadcast') {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    await setAdminState(chatId, { step: 'waiting_broadcast_msg' });
    return await bot.sendMessage(chatId,
      `📢 *Broadcast Telegram*\n\nKetik dan kirim pesan yang ingin Anda broadcast ke semua user aktif *(mendukung Markdown *tebal*)*:`,
      {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '❌ Batal', callback_data: 'admin_panel_back' }]] }
      }
    );
  }

  if (isAdmin && data === 'admin_broadcast_confirm') {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    const state = await getAdminState(chatId);
    if (!state || state.step !== 'confirm_broadcast' || !state.message) {
      return await bot.sendMessage(chatId, '❌ Sesi broadcast tidak ditemukan atau sudah kedaluwarsa. Ketik /admin untuk mengulang.');
    }
    await deleteAdminState(chatId);

    const waitMsg = await bot.sendMessage(chatId, '⏳ *Sedang mengirim broadcast ke seluruh user aktif...*', { parse_mode: 'Markdown' });
    try {
      const { sentCount, totalUsers } = await executeManualBroadcast(state.message);
      await bot.editMessageText(
        `📢 *Broadcast Selesai!*\n\n✅ Terkirim ke *${sentCount}* dari *${totalUsers}* pengguna aktif.`,
        {
          chat_id: chatId,
          message_id: waitMsg.message_id,
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali ke Panel Admin', callback_data: 'admin_panel_back' }]] }
        }
      ).catch(() => {});
    } catch (err) {
      await bot.editMessageText(`❌ Gagal mengirim broadcast: ${err.message}`, {
        chat_id: chatId,
        message_id: waitMsg.message_id
      }).catch(() => {});
    }
    return;
  }

  if (isAdmin && data === 'admin_list_users') {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    try {
      const [rows] = await pool.execute('SELECT chat_id, user_name, balance FROM users ORDER BY balance DESC LIMIT 15');
      if (rows.length === 0) {
        return await bot.sendMessage(chatId, '📋 Belum ada user terdaftar.', {
          reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'admin_panel_back' }]] }
        });
      }
      let msg = `📋 *Daftar User (Top 15 Saldo):*\n\n`;
      const buttons = [];
      rows.forEach(row => {
        msg += `👤 ${escapeMarkdown(row.user_name || 'User')} | \`${row.chat_id}\` | *Rp ${(row.balance || 0).toLocaleString('id-ID')}*\n`;
        buttons.push([{ text: `${(row.user_name || 'User').substring(0,20)} · Rp ${(row.balance||0).toLocaleString('id-ID')}`, callback_data: `admin_saldo_tambah_to_${row.chat_id}` }]);
      });
      msg += `\n👆 Klik user untuk *langsung tambah saldo*:`;
      buttons.push([{ text: '🔙 Kembali ke Panel Admin', callback_data: 'admin_panel_back' }]);
      return await bot.sendMessage(chatId, msg, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: buttons }
      });
    } catch (e) {
      return await bot.sendMessage(chatId, `❌ Gagal mengambil daftar user: ${e.message}`);
    }
  }

  if (isAdmin && data === 'admin_film_bc_menu') {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    await deleteAdminState(chatId);
    return await sendFilmBroadcastMenu(chatId, query.message.message_id);
  }

  if (isAdmin && data === 'admin_film_bc_toggle') {
    const cur = await getFilmBroadcastConfig(pool);
    const updated = await saveFilmBroadcastConfig(pool, { enabled: !cur.enabled, hours: cur.hours });
    await bot.answerCallbackQuery(query.id, { text: updated.enabled ? 'Auto Broadcast Diaktifkan!' : 'Auto Broadcast Dinonaktifkan!' }).catch(() => {});
    return await sendFilmBroadcastMenu(chatId, query.message.message_id);
  }

  if (isAdmin && data.startsWith('admin_film_bc_preset_')) {
    const presetMap = {
      1: [8],
      2: [8, 19],
      3: [8, 13, 20],
      4: [8, 12, 17, 21]
    };
    const count = parseInt(data.replace('admin_film_bc_preset_', ''), 10) || 1;
    const cur = await getFilmBroadcastConfig(pool);
    const hours = presetMap[count] || [8];
    await saveFilmBroadcastConfig(pool, { enabled: cur.enabled, hours });
    await bot.answerCallbackQuery(query.id, { text: `Jadwal diatur ke ${hours.length}x sehari!` }).catch(() => {});
    return await sendFilmBroadcastMenu(chatId, query.message.message_id);
  }

  if (isAdmin && data === 'admin_film_bc_custom_hours') {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    await setAdminState(chatId, { step: 'waiting_film_bc_hours' });
    return await bot.sendMessage(
      chatId,
      `✏️ <b>Atur Jam Broadcast Film Manual (WIB)</b>\n\nKetik daftar jam (angka <code>0-23</code>) dipisahkan koma.\nContoh untuk 3x sehari: <code>8, 14, 20</code>\nContoh untuk 2x sehari: <code>9, 21</code>`,
      {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '❌ Batal', callback_data: 'admin_film_bc_menu' }]] }
      }
    );
  }

  if (isAdmin && data === 'admin_film_bc_send_now') {
    await bot.answerCallbackQuery(query.id, { text: 'Mengirim broadcast film ke semua user aktif...' }).catch(() => {});
    try {
      const result = await runMorningBroadcast({ pool, bot, adminChatId, force: true });
      if (result.status === 'skipped') {
        return await bot.sendMessage(chatId, `⚠️ Broadcast dibatalkan: <code>${result.reason}</code>`, { parse_mode: 'HTML' });
      }
      return await bot.sendMessage(
        chatId,
        `🚀 <b>Broadcast Film Selesai Dikirim!</b>\n\n• <b>Mode:</b> <code>${result.mode}</code>\n• <b>Film:</b> ${result.featured_titles || '-'}\n• <b>Terkirim:</b> ${result.sent_count} / ${result.total_active_users} user`,
        {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali ke Pengaturan Film', callback_data: 'admin_film_bc_menu' }]] }
        }
      );
    } catch (err) {
      return await bot.sendMessage(chatId, `❌ Gagal mengirim broadcast film: ${err.message}`);
    }
  }

  if (isAdmin && data === 'admin_test_morning_bc') {
    await bot.answerCallbackQuery(query.id, { text: 'Mengambil rekomendasi film terbaru...' }).catch(() => {});
    try {
      const preview = await runMorningBroadcast({ pool, bot, adminChatId, previewOnly: true });
      const infoDiag =
        `📊 <b>HASIL TES REKOMENDASI FILM NETFLIX:</b>\n` +
        `• Mode: <code>${preview.mode}</code>${preview.reason ? ` (${preview.reason})` : ''}\n` +
        `• TMDB_API_KEY: ${process.env.TMDB_API_KEY ? '✅ Terpasang' : '❌ Belum diset'}\n` +
        `• GEMINI_API_KEY: ${process.env.GEMINI_API_KEY ? '✅ Terpasang' : '❌ Belum diset'}\n` +
        `• CRON_SECRET: ${process.env.CRON_SECRET ? '✅ Terpasang' : '❌ Belum diset'}\n\n` +
        `👇 <b>Pratinjau Pesan Broadcast:</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `${preview.message_text}`;

      return await bot.sendMessage(chatId, infoDiag, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[{ text: '🔙 Kembali ke Pengaturan Film', callback_data: 'admin_film_bc_menu' }]]
        }
      });
    } catch (err) {
      return await bot.sendMessage(chatId, `❌ Gagal tes rekomendasi film: ${err.message}`);
    }
  }

  // Menangani klik tombol menu (Inline Keyboard Utama)
  if (['menu_order', 'menu_history', 'menu_login_browser', 'menu_login_tv', 'menu_help', 'menu_main', 'menu_check_stock', 'menu_balance', 'menu_recommendations'].includes(data)) {
    await bot.answerCallbackQuery(query.id).catch(() => { });
    let simulatedText = '';
    if (data === 'menu_order') simulatedText = '/order';
    if (data === 'menu_balance') simulatedText = '/saldo';
    if (data === 'menu_history') simulatedText = '/history';
    if (data === 'menu_login_browser') simulatedText = '/login';
    if (data === 'menu_login_tv') simulatedText = '/logintv';
    if (data === 'menu_help') simulatedText = '/help';
    if (data === 'menu_main') simulatedText = '/start';
    if (data === 'menu_check_stock') simulatedText = '/stok';
    if (data === 'menu_recommendations') simulatedText = '/film';

    await handleMessage({ chat: { id: chatId }, text: simulatedText, _edit_message_id: query.message.message_id, _is_simulated: true, from: query.from });
    return;
  }

  if (data === 'noop') {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    return;
  }

  if (data.startsWith('order_qty_')) {
    const requestedQty = Number(data.split('_')[2]) || 1;
    await bot.answerCallbackQuery(query.id).catch(() => {});
    try {
      const conf = await buildOrderConfirmation(chatId, requestedQty);
      if (conf.outOfStock) {
        return await bot.editMessageText('⚠️ *Stok Habis!*\n\nMaaf, stok Netflix saat ini sedang kosong.', {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_main' }]] }
        }).catch(() => {});
      }
      await bot.editMessageText(conf.text, {
        chat_id: chatId,
        message_id: query.message.message_id,
        ...conf.opts
      }).catch(() => {});
    } catch (e) {
      console.error('Order Qty Error:', e);
    }
    return;
  }

  if (data.startsWith('pay_balance_')) {
    const parts = data.split('_');
    const qty = Math.max(1, Math.min(Number(parts[3]) || 1, 10));
    await bot.answerCallbackQuery(query.id).catch(() => {});

    // Cek stok Netflix dan hitung harga resmi dari DB
    const [stocks] = await pool.execute('SELECT COUNT(*) as count FROM stocks WHERE status = "available"');
    if (stocks[0].count < qty) {
      return await bot.sendMessage(chatId, `⚠️ *Stok Tidak Mencukupi!*\n\nStok tersedia saat ini: *${stocks[0].count} akun*. Saldo Anda tidak dipotong.`, backMenuOpts);
    }
    const [priceRows] = await pool.execute('SELECT value FROM settings WHERE name = "price"');
    const unitPrice = Number(priceRows[0]?.value) || 30000;
    const price = unitPrice * qty;

    const connection = await pool.getConnection();
    let orderId = null;
    let realOrderId = '';
    try {
      await connection.beginTransaction();

      const [userRows] = await connection.execute('SELECT balance FROM users WHERE chat_id = ? FOR UPDATE', [chatId]);
      const currentBalance = userRows[0]?.balance || 0;

      if (currentBalance < price) {
        await connection.rollback();
        connection.release();
        return await bot.sendMessage(chatId, `❌ *Saldo Tidak Mencukupi!*\n\nSaldo Anda: *Rp ${currentBalance.toLocaleString('id-ID')}*\nHarga pesanan (${qty} akun): *Rp ${price.toLocaleString('id-ID')}*\n\nSilakan isi saldo atau bayar via QRIS.`, backMenuOpts);
      }

      // Potong saldo user
      await connection.execute('UPDATE users SET balance = balance - ? WHERE chat_id = ?', [price, chatId]);

      // Buat order baru dengan metode bayar balance
      const [result] = await connection.execute(
        'INSERT INTO orders (chat_id, user_name, status, price, payment_method, qty) VALUES (?, ?, "pending", ?, "balance", ?)',
        [chatId, buyerName, price, qty]
      );
      orderId = result.insertId;
      realOrderId = String(orderId).padStart(5, '0');

      await connection.commit();
      connection.release();
    } catch (err) {
      console.error('Balance Payment Error:', err);
      try { await connection.rollback(); } catch (e) {}
      connection.release();
      return await bot.sendMessage(chatId, '❌ Terjadi kesalahan saat memproses pembayaran saldo.', backMenuOpts);
    }

    try { await bot.deleteMessage(chatId, query.message.message_id); } catch (e) {}

    const waitMsg = await bot.sendMessage(chatId, `⏳ *Pembayaran Berhasil!*\nPembayaran via saldo untuk *${qty} akun* sukses diproses. Sedang menyiapkan akun Netflix Anda...`, { parse_mode: 'Markdown' });

    await processSuccessfulPayment(orderId, chatId, realOrderId, price, buyerName, 'balance', qty);

    try { await bot.deleteMessage(chatId, waitMsg.message_id); } catch (e) {}
    return;
  }

  if (data.startsWith('confirm_order_')) {
    const parts = data.split('_');
    const qty = Math.max(1, Math.min(Number(parts[3]) || 1, 10));
    let orderId = null;
    try {
      const [stocks] = await pool.execute('SELECT COUNT(*) as count FROM stocks WHERE status = "available"');
      if (stocks[0].count < qty) {
        await bot.answerCallbackQuery(query.id).catch(() => {});
        return await bot.sendMessage(chatId, `⚠️ *Stok Tidak Mencukupi!*\n\nStok tersedia saat ini: *${stocks[0].count} akun*. Silakan kurangi jumlah pesanan.`, backMenuOpts);
      }
      const [priceRows] = await pool.execute('SELECT value FROM settings WHERE name = "price"');
      const unitPrice = Number(priceRows[0]?.value) || 30000;
      const price = unitPrice * qty;

      const [result] = await pool.execute(
        'INSERT INTO orders (chat_id, user_name, status, price, payment_method, qty) VALUES (?, ?, "pending", ?, "qris", ?)',
        [chatId, buyerName, price, qty]
      );
      orderId = result.insertId;
      const realOrderId = String(orderId).padStart(5, '0');
      const invoiceId = `INV-${realOrderId}`;

      const txRes = await paymentGateway.createTransaction(
        price,
        invoiceId,
        `Order Netflix #${realOrderId} (${qty} akun)`,
        buyerName
      );
      
      const txData = txRes.data || {};
      const gatewayRef = txData.order_id || invoiceId;
      const totalPrice = txData.total_amount ? Number(txData.total_amount) : price;

      let photoPayload;
      if (txData.qris_image && txData.qris_image.startsWith('data:image')) {
        const base64Data = txData.qris_image.replace(/^data:image\/\w+;base64,/, '');
        photoPayload = Buffer.from(base64Data, 'base64');
      } else if (txData.qris_url) {
        photoPayload = txData.qris_url;
      } else if (txData.qr_string || txData.qris_string) {
        photoPayload = await QRCode.toBuffer(txData.qr_string || txData.qris_string);
      } else {
        throw new Error('Gagal memuat QRIS dari Payment Gateway');
      }

      const qrisMsg = await bot.sendPhoto(chatId, photoPayload, {
        caption: `📸 *Scan QRIS untuk Pembayaran*\n\n📦 *Jumlah:* \`${qty} akun\`\n💳 *Total Pembayaran:* \`Rp ${totalPrice.toLocaleString('id-ID')}\`\n\n⚠️ *PENTING:*\n1. Pastikan Anda mentransfer *PERSIS* sesuai nominal di atas (\`Rp ${totalPrice.toLocaleString('id-ID')}\`) termasuk kode unik agar terbaca otomatis oleh sistem.\n2. Selesaikan pembayaran dalam *15 menit* sebelum pesanan kedaluwarsa.`,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '🔄 Cek Pembayaran', callback_data: `check_payment_${orderId}_${gatewayRef}` },
              { text: '❌ Batal Membeli', callback_data: `cancel_payment_${orderId}` }
            ]
          ]
        }
      });
      await pool.execute(
        'UPDATE orders SET gateway_ref = ?, qris_message_id = ? WHERE id = ?',
        [gatewayRef, qrisMsg.message_id, orderId]
      ).catch(() => {});

      await bot.answerCallbackQuery(query.id);

      // Menghapus pesan konfirmasi awal agar diganti secara bersih oleh Foto QRIS
      try { await bot.deleteMessage(chatId, query.message.message_id); } catch (e) { }

      if (!useWebhook) {
        let attempts = 0;
        const maxAttempts = 30; // 30 kali x 10 detik = 5 menit (300 detik)
        const interval = setInterval(async () => {
          try {
            attempts++;

            // Cek apakah order sudah diproses (dibatalkan manual/sukses manual dari tombol)
            const [orderRows] = await pool.execute('SELECT status FROM orders WHERE id = ?', [orderId]);
            if (orderRows.length === 0 || orderRows[0].status !== 'pending') {
              clearInterval(interval);
              activeIntervals.delete(orderId);
              try {
                await bot.deleteMessage(chatId, qrisMsg.message_id);
              } catch (e) {}
              return;
            }

            let isPaid = false;
            try {
              const checkRes = await paymentGateway.getTransactionDetail(gatewayRef);
              const statusStr = (checkRes?.data?.status || checkRes?.status || '').toString().toUpperCase();
              isPaid = statusStr === 'SUCCESS' || statusStr === 'PAID' || statusStr === 'TRUE';
            } catch (checkErr) {
              console.error(`Gagal cek status transaksi ${realOrderId} (${gatewayRef}):`, checkErr.message);
            }

            if (isPaid) {
              clearInterval(interval);
              activeIntervals.delete(orderId);

              try {
                await bot.deleteMessage(chatId, qrisMsg.message_id);
              } catch (delErr) {
                console.error('Gagal menghapus pesan QRIS:', delErr.message);
              }

              await processSuccessfulPayment(orderId, chatId, realOrderId, price, buyerName);
              return;
            }

            if (attempts >= maxAttempts) {
              clearInterval(interval);
              activeIntervals.delete(orderId);

              try {
                await bot.deleteMessage(chatId, qrisMsg.message_id);
              } catch (delErr) {
                console.error('Gagal menghapus pesan QRIS:', delErr.message);
              }

              console.log(`[PaymentGateway] Transaksi #${realOrderId} kedaluwarsa secara lokal.`);

              await pool.execute('UPDATE orders SET status = "failed" WHERE id = ?', [orderId]);
              await bot.sendMessage(chatId, `⏰ *Waktu Habis!*\n\nBatas waktu pembayaran untuk *Order #${realOrderId}* telah berakhir. Silakan buat pesanan baru jika ingin melanjutkan.`, { parse_mode: 'Markdown' });
            }
          } catch (intervalError) {
            console.error(`Error checking transaction ${realOrderId} status:`, intervalError);
            clearInterval(interval);
            activeIntervals.delete(orderId);
          }
        }, 10000);

        activeIntervals.set(orderId, interval);
      }
    } catch (error) {
      console.error('Confirm Order Callback Error:', error);
      if (orderId) {
        await pool.execute('UPDATE orders SET status = "failed" WHERE id = ?', [orderId]).catch(err => console.error('Gagal rollback order:', err));
      }
      await bot.sendMessage(chatId, `Gagal membuat pesanan: ${error.message || 'Terjadi kesalahan sistem'}`);
    }
  }

  if (data === 'cancel_order') {
    await bot.answerCallbackQuery(query.id);
    try {
      // Meng-edit pesan Konfirmasi langsung kembali menjadi pesan Menu Utama
      await bot.editMessageText('❌ *Order Dibatalkan*\n\n✨ *Selamat datang di BOT Auto Order Netflix!*\n\nNikmati kemudahan akses Netflix dengan sistem otomatis.\n\n👇 *Silakan pilih menu di bawah ini:*', {
        chat_id: chatId,
        message_id: query.message.message_id,
        ...mainMenu,
        parse_mode: 'Markdown'
      });
    } catch (err) {
      console.error('Gagal mengedit pesan konfirmasi:', err.message);
      try { await bot.deleteMessage(chatId, query.message.message_id); } catch (e) { }
      await bot.sendMessage(chatId, '❌ *Order Dibatalkan*\n\n✨ *Selamat datang di BOT Auto Order Netflix!*\n\nNikmati kemudahan akses Netflix dengan sistem otomatis.\n\n👇 *Silakan pilih menu di bawah ini:*', {
        ...mainMenu,
        parse_mode: 'Markdown'
      });
    }
  }

  if (data.startsWith('check_payment_')) {
    const parts = data.split('_');
    const orderId = Number(parts[2]);
    const gatewayRef = parts.slice(3).join('_');
    await bot.answerCallbackQuery(query.id);

    try {
      const [orderRows] = await pool.execute('SELECT status, price, user_name, qty FROM orders WHERE id = ?', [orderId]);
      if (orderRows.length === 0) {
        return await bot.sendMessage(chatId, '❌ *Order tidak ditemukan.*', { parse_mode: 'Markdown' });
      }

      const orderStatus = orderRows[0].status;
      const price = orderRows[0].price;
      const orderQty = Number(orderRows[0].qty) || 1;
      const orderBuyerName = orderRows[0].user_name || buyerName;
      const realOrderId = String(orderId).padStart(5, '0');

      if (orderStatus === 'success') {
        try { await bot.deleteMessage(chatId, query.message.message_id); } catch (e) {}
        return await bot.sendMessage(chatId, '✅ *Pembayaran ini sudah sukses diproses.*', { parse_mode: 'Markdown' });
      }

      if (orderStatus === 'failed') {
        try { await bot.deleteMessage(chatId, query.message.message_id); } catch (e) {}
        return await bot.sendMessage(chatId, '❌ *Order ini sudah dibatalkan atau kedaluwarsa.*', { parse_mode: 'Markdown' });
      }

      let isPaid = false;
      try {
        const checkRes = await paymentGateway.getTransactionDetail(gatewayRef);
        const statusStr = (checkRes?.data?.status || checkRes?.status || '').toString().toUpperCase();
        isPaid = statusStr === 'SUCCESS' || statusStr === 'PAID' || statusStr === 'TRUE';
      } catch (checkErr) {
        console.error(`Gagal cek status transaksi manual ${realOrderId}:`, checkErr.message);
      }

      if (isPaid) {
        const interval = activeIntervals.get(orderId);
        if (interval) {
          clearInterval(interval);
          activeIntervals.delete(orderId);
        }

        try {
          await bot.deleteMessage(chatId, query.message.message_id);
        } catch (delErr) {
          console.error('Gagal menghapus pesan QRIS:', delErr.message);
        }

        await processSuccessfulPayment(orderId, chatId, realOrderId, price, orderBuyerName, 'qris', orderQty);
      } else {
        await bot.sendMessage(chatId, '❌ *Pembayaran belum terdeteksi.* Silakan bayar terlebih dahulu melalui QRIS di atas sebelum mengecek.', { parse_mode: 'Markdown' });
      }
    } catch (error) {
      console.error('Check Payment Manual Error:', error);
      await bot.sendMessage(chatId, '❌ Terjadi kesalahan saat memeriksa pembayaran.');
    }
    return;
  }

  if (data.startsWith('cancel_payment_')) {
    const orderId = Number(data.split('_')[2]);
    await bot.answerCallbackQuery(query.id);

    try {
      const [orderRows] = await pool.execute('SELECT status FROM orders WHERE id = ?', [orderId]);
      if (orderRows.length > 0 && orderRows[0].status === 'pending') {
        await pool.execute('UPDATE orders SET status = "failed" WHERE id = ?', [orderId]);
        
        const interval = activeIntervals.get(orderId);
        if (interval) {
          clearInterval(interval);
          activeIntervals.delete(orderId);
        }

        try {
          await bot.deleteMessage(chatId, query.message.message_id);
        } catch (e) {}

        const startText = '❌ *Pembelian Dibatalkan.*\n\n✨ *Selamat datang di BOT Auto Order Netflix!*\n\nNikmati kemudahan akses Netflix dengan sistem otomatis.\n\n👇 *Silakan pilih menu di bawah ini:*';
        await bot.sendMessage(chatId, startText, {
          ...mainMenu,
          parse_mode: 'Markdown'
        });
      } else {
        try { await bot.deleteMessage(chatId, query.message.message_id); } catch (e) {}
        await bot.sendMessage(chatId, '⚠️ *Order ini sudah diproses atau kedaluwarsa.*', { parse_mode: 'Markdown' });
      }
    } catch (error) {
      console.error('Cancel Payment Error:', error);
      await bot.sendMessage(chatId, '❌ Terjadi kesalahan saat membatalkan pembelian.');
    }
    return;
  }

  if (data.startsWith('history_page_')) {
    const page = Number(data.split('_')[2]);
    await bot.answerCallbackQuery(query.id).catch(() => {});
    await sendHistoryPage(chatId, page, query.message.message_id);
    return;
  }

  if (data.startsWith('login_browser') || data.startsWith('login_tv')) {
    const isTV = data.includes('login_tv');
    const orderIdMatch = data.match(/_(\d+)$/);
    await bot.answerCallbackQuery(query.id);

    try {
      let orderId;
      if (orderIdMatch) {
        orderId = orderIdMatch[1];
      } else {
        const [rows] = await pool.execute('SELECT id FROM orders WHERE chat_id = ? AND status = "success" AND cookie IS NOT NULL ORDER BY created_at DESC LIMIT 1', [chatId]);
        if (rows.length === 0) {
          return bot.sendMessage(chatId, 'Anda tidak memiliki akun yang aktif.');
        }
        orderId = rows[0].id;
      }

      const isNew = data.includes('_new_');
      await sendLoginLink(chatId, orderId, isTV, 0, isNew);
    } catch (error) {
      console.error('Login Callback Error:', error);
      await bot.sendMessage(chatId, 'Terjadi kesalahan saat mengecek login.');
    }
  }

  if (data.startsWith('get_cookie_')) {
    const orderId = data.split('_')[2];
    await bot.answerCallbackQuery(query.id);

    try {
      const [rows] = await pool.execute('SELECT cookie FROM orders WHERE id = ? AND chat_id = ?', [orderId, chatId]);
      if (rows.length === 0 || !rows[0].cookie) {
        return await bot.sendMessage(chatId, '❌ *Cookie tidak ditemukan atau telah dihapus.*', { parse_mode: 'Markdown' });
      }

      const cookieText = rows[0].cookie;
      const orderNum = String(orderId).padStart(5, '0');

      // 1. Kirim sebagai file teks (.txt)
      const cookieBuffer = Buffer.from(cookieText, 'utf-8');
      await bot.sendDocument(chatId, cookieBuffer, {
        caption: `📄 *File Cookie Netflix (Order #${orderNum})*\n\nUnduh file ini untuk di-import langsung di browser Anda menggunakan ekstensi seperti *Cookie-Editor*.`,
        parse_mode: 'Markdown'
      }, {
        filename: `cookie_netflix_order_${orderNum}.txt`,
        contentType: 'text/plain'
      });

      // 2. Kirim sebagai teks monospace
      await bot.sendMessage(chatId, `🍪 *Teks Cookie Netflix (Order #${orderNum})*:\n\n\`\`\`\n${cookieText}\n\`\`\`\n\n💡 *Tips:* Ketuk pada kotak teks cookie di atas untuk menyalin secara otomatis.`, {
        parse_mode: 'Markdown'
      });

    } catch (error) {
      console.error('Get Cookie Callback Error:', error);
      await bot.sendMessage(chatId, '❌ Terjadi kesalahan saat mengambil cookie.');
    }
    return;
  }

  if (data === 'clean_dead_accounts') {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    
    try {
      await bot.editMessageText('🧹 *Sedang memeriksa dan membersihkan akun mati...*\nMohon tunggu beberapa saat.', {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'Markdown'
      });
    } catch (e) {}

    try {
      const [rows] = await pool.execute('SELECT id, cookie FROM orders WHERE chat_id = ? AND status = "success" AND cookie IS NOT NULL', [chatId]);
      let cleanedCount = 0;

      for (const row of rows) {
        try {
          await NetflixCheckerFromCookies(row.cookie);
        } catch (err) {
          if (err.message === 'Cookie netflix tidak valid') {
            await pool.execute('UPDATE orders SET cookie = NULL WHERE id = ?', [row.id]);
            cleanedCount++;
          }
        }
      }

      await bot.editMessageText(`🧹 *Proses Pembersihan Selesai!*\n\nBerhasil menghapus *${cleanedCount} akun mati* dari daftar Anda.`, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[{ text: '🔙 Kembali ke Menu Utama', callback_data: 'menu_main' }]]
        }
      });
    } catch (error) {
      console.error('Clean Dead Accounts Error:', error);
      const backMenuOpts = {
        inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_main' }]]
      };
      await bot.editMessageText('❌ Terjadi kesalahan saat memproses pembersihan akun.', {
        chat_id: chatId,
        message_id: query.message.message_id,
        reply_markup: backMenuOpts,
        parse_mode: 'Markdown'
      });
    }
  }

  // Konfirmasi Penghapusan Akun oleh Pembeli
  if (data.startsWith('confirm_delete_acc_')) {
    const orderId = data.split('_')[3];
    await bot.answerCallbackQuery(query.id).catch(() => {});
    
    const opts = {
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ Ya, Hapus Akun', callback_data: `delete_acc_yes_${orderId}` }],
          [{ text: '❌ Batal', callback_data: `delete_acc_no_${orderId}` }]
        ]
      },
      parse_mode: 'Markdown'
    };
    
    await bot.editMessageText(`⚠️ *Konfirmasi Hapus Akun*\n\nApakah Anda yakin ingin menghapus akun dari *Order #${String(orderId).padStart(5, '0')}* dari daftar aktif Anda?\n\n*Catatan:* Tindakan ini tidak dapat dibatalkan dan akan menyembunyikan akun ini dari menu pembeli Anda.`, {
      chat_id: chatId,
      message_id: query.message.message_id,
      ...opts
    });
    return;
  }

  // Eksekusi Penghapusan Akun
  if (data.startsWith('delete_acc_yes_')) {
    const orderId = data.split('_')[3];
    await bot.answerCallbackQuery(query.id).catch(() => {});
    
    try {
      await pool.execute('UPDATE orders SET cookie = NULL WHERE id = ? AND chat_id = ?', [orderId, chatId]);
      
      const successMenu = {
        reply_markup: mainMenu.reply_markup,
        parse_mode: 'Markdown'
      };
      await bot.editMessageText(`✨ *Selamat datang di BOT Auto Order Netflix!*\n\nNikmati kemudahan akses Netflix dengan sistem otomatis.\n\n✅ *Sukses:* Akun dari *Order #${String(orderId).padStart(5, '0')}* berhasil dihapus.\n\n👇 *Silakan pilih menu di bawah ini:*`, {
        chat_id: chatId,
        message_id: query.message.message_id,
        ...successMenu
      });
    } catch (error) {
      console.error('Delete Account Error:', error);
      await bot.sendMessage(chatId, '❌ Terjadi kesalahan saat menghapus akun.');
    }
    return;
  }

  // Pembatalan Penghapusan Akun
  if (data.startsWith('delete_acc_no_')) {
    await bot.answerCallbackQuery(query.id).catch(() => {});
    
    const startText = '✨ *Selamat datang di BOT Auto Order Netflix!*\n\nNikmati kemudahan akses Netflix dengan sistem otomatis.\n\n👇 *Silakan pilih menu di bawah ini:*';
    try {
      await bot.editMessageText(startText, {
        chat_id: chatId,
        message_id: query.message.message_id,
        ...mainMenu,
        parse_mode: 'Markdown'
      });
    } catch (e) {
      await bot.sendMessage(chatId, startText, { ...mainMenu, parse_mode: 'Markdown' });
    }
    return;
  }
  } catch (globalCallbackError) {
    console.error('Global Callback Query Handler Error:', globalCallbackError);
  }
}

if (!useWebhook) {
  bot.on('message', handleMessage);
  bot.on('callback_query', handleCallbackQuery);
}

const processingLogins = new Set();

async function sendLoginLink(chatId, orderId, isTV, replaceAttempt = 0, isNewPurchase = false, editMsgId = null) {
  if (processingLogins.has(chatId)) {
    try {
      await bot.sendMessage(chatId, '⏳ *Mohon tunggu*, sistem sedang memproses link Anda...', { parse_mode: 'Markdown' });
    } catch (e) {
      console.error('Failed to send processing warning:', e.message);
    }
    return;
  }

  processingLogins.add(chatId);
  let processingMsg;

  try {
    const [rows] = await pool.execute('SELECT id, cookie FROM orders WHERE id = ? AND chat_id = ?', [orderId, chatId]);
    if (rows.length === 0 || !rows[0].cookie) {
      return bot.sendMessage(chatId, '❌ *Data Tidak Ditemukan*\n\nAkun tidak ditemukan atau sudah tidak berlaku.', { parse_mode: 'Markdown' });
    }

    if (editMsgId) {
      try {
        await bot.editMessageText('⏳ *Memproses verifikasi akun...*\nMohon tunggu beberapa saat.', {
          chat_id: chatId,
          message_id: editMsgId,
          parse_mode: 'Markdown'
        });
      } catch (e) {}
      processingMsg = { message_id: editMsgId };
    } else {
      processingMsg = await bot.sendMessage(chatId, '⏳ *Memproses link login...*\nMohon tunggu beberapa saat.', { parse_mode: 'Markdown' });
    }

    const cookie = rows[0].cookie;
    const netflixData = await NetflixCheckerFromCookies(cookie);
    let loginUrl = isTV ? netflixData.loginUrl.tv : netflixData.loginUrl.browser;


    const info = netflixData.accountInfo;
    let accountDetails = '';
    if (info) {
      accountDetails = `\n\n📝 *Detail Akun:*\n` +
        `📧 *Email:* \`${info.email || 'Tidak diketahui'}\`\n` +
        `🌍 *Region:* \`${info.country || 'Tidak diketahui'}\`\n` +
        `💎 *Plan:* \`${info.plan || 'Tidak diketahui'}\`\n` +
        `💳 *Pembayaran:* \`${info.payment_method || 'Tidak diketahui'}\``;
    }

    const hasValidUrl = loginUrl && typeof loginUrl === 'string' && loginUrl.startsWith('http');
    let urlSection = '';
    if (hasValidUrl) {
      urlSection = `\n\n🔗 *Link Login ${isTV ? 'TV' : 'Browser'}:*\n\n⚠️ *Catatan:*\nJika tombol tidak bisa diklik, salin dan tempel link berikut di browser:\n\`${loginUrl}\`\n\nSilakan klik tombol di bawah ini untuk login.`;
    } else {
      urlSection = `\n\n⚠️ *Direct link login saat ini tidak tersedia.* Silakan klik tombol *Ambil Cookie* di bawah untuk login menggunakan ekstensi Cookie-Editor di browser Anda.`;
    }

    const loginText = `✅ *Akun Netflix Valid!*${accountDetails}${urlSection}`;
    
    const inlineButtons = [];
    if (hasValidUrl) {
      inlineButtons.push([{ text: '🌐 Klik di sini untuk Login', url: loginUrl }]);
    }
    inlineButtons.push([
      { text: '🍪 Ambil Cookie', callback_data: `get_cookie_${orderId}` },
      { text: '🗑️', callback_data: `confirm_delete_acc_${orderId}` }
    ]);

    const replyMarkup = {
      inline_keyboard: inlineButtons
    };

    if (processingMsg) {
      await bot.editMessageText(loginText, {
        chat_id: chatId,
        message_id: processingMsg.message_id,
        parse_mode: 'Markdown',
        reply_markup: replyMarkup
      });
    } else {
      await bot.sendMessage(chatId, loginText, { parse_mode: 'Markdown', reply_markup: replyMarkup });
    }
  } catch (err) {
    console.error('sendLoginLink Error:', err);
    
    if (err.message === 'Cookie netflix tidak valid') {
      if (!isNewPurchase) {
        if (processingMsg) {
          try {
            await bot.editMessageText('❌ *Cookie saat ini terdeteksi tidak valid (atau On-Hold)!* Silakan membeli lagi untuk mendapatkan akun baru yang masih aktif.', {
              chat_id: chatId,
              message_id: processingMsg.message_id,
              parse_mode: 'Markdown'
            });
            return;
          } catch (e) {}
        }
        await bot.sendMessage(chatId, '❌ *Cookie saat ini terdeteksi tidak valid (atau On-Hold)!* Silakan membeli lagi untuk mendapatkan akun baru yang masih aktif.', { parse_mode: 'Markdown' });
        return;
      }

      if (processingMsg) {
        try {
          await bot.editMessageText(`🔄 *Garansi Akun Aktif!*\n\nAkun terdeteksi mati. Kami sedang mengganti dengan akun baru secara otomatis dari stok (Mencoba akun ke-${replaceAttempt + 1}). Mohon tunggu...`, {
            chat_id: chatId,
            message_id: processingMsg.message_id,
            parse_mode: 'Markdown'
          });
        } catch (e) {}
      }

      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();

        const [stocks] = await connection.execute(
          'SELECT id, cookie FROM stocks WHERE status = "available" LIMIT 1 FOR UPDATE'
        );

        if (stocks.length > 0) {
          const stockId = stocks[0].id;
          const newCookie = stocks[0].cookie;

          await connection.execute('UPDATE stocks SET status = "sold" WHERE id = ?', [stockId]);
          await connection.execute('UPDATE orders SET cookie = ? WHERE id = ?', [newCookie, orderId]);
          
          await connection.commit();

          if (adminChatId) {
            const adminMsg = `🔄 *KLAIM GARANSI OTOMATIS!*\n\n` +
              `👤 *User:* \`${chatId}\`\n` +
              `📦 *Order ID:* \`#${String(orderId).padStart(5, '0')}\`\n` +
              `🔑 *Status:* Mencoba mengganti otomatis dengan akun baru (ID Stok: ${stockId})`;
            await bot.sendMessage(adminChatId, adminMsg, { parse_mode: 'Markdown' }).catch(err => console.error('Gagal kirim notif admin:', err));
          }

          processingLogins.delete(chatId);
          connection.release();
          return await sendLoginLink(chatId, orderId, isTV, replaceAttempt + 1, true, processingMsg ? processingMsg.message_id : null);
        } else {
          await connection.rollback();
          if (processingMsg) {
            try {
              await bot.editMessageText('❌ *Akun Anda Mati & Stok Habis!*\n\nAkun Anda terdeteksi tidak valid, namun saat ini tidak ada stok baru yang tersedia untuk menggantikannya secara otomatis. Silakan hubungi admin untuk garansi manual.', {
                chat_id: chatId,
                message_id: processingMsg.message_id,
                parse_mode: 'Markdown'
              });
              return;
            } catch (e) {}
          }
          await bot.sendMessage(chatId, '❌ *Akun Anda Mati & Stok Habis!*\n\nAkun Anda terdeteksi tidak valid, namun saat ini tidak ada stok baru yang tersedia untuk menggantikannya secara otomatis. Silakan hubungi admin untuk garansi manual.', { parse_mode: 'Markdown' });
        }
      } catch (dbErr) {
        await connection.rollback();
        console.error('Auto Replace Error:', dbErr);
        if (processingMsg) {
          try {
            await bot.editMessageText('❌ Gagal melakukan penggantian akun otomatis karena gangguan sistem. Silakan coba lagi atau hubungi admin.', {
              chat_id: chatId,
              message_id: processingMsg.message_id
            });
            return;
          } catch (e) {}
        }
        await bot.sendMessage(chatId, '❌ Gagal melakukan penggantian akun otomatis karena gangguan sistem. Silakan coba lagi atau hubungi admin.');
      } finally {
        connection.release();
      }
    } else {
      if (processingMsg && processingMsg.message_id !== editMsgId) await bot.deleteMessage(chatId, processingMsg.message_id).catch(() => { });
      await bot.sendMessage(chatId, `⚠️ *Layanan verifikasi sedang sibuk.* Akun Anda tetap aman, silakan coba lagi beberapa saat lagi.\n\n_(Detail: ${escapeMarkdown(err.message)})_`, { parse_mode: 'Markdown' });
    }
  } finally {
    processingLogins.delete(chatId);
  }
}

async function sendHistoryPage(chatId, page, editMsgId = null) {
  const limit = 5;
  const offset = page * limit;

  try {
    const [countRows] = await pool.execute('SELECT COUNT(*) as count FROM orders WHERE chat_id = ? AND status = "success"', [chatId]);
    const totalCount = countRows[0].count;

    if (totalCount === 0) {
      const emptyOpts = {
        reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali ke Menu Utama', callback_data: 'menu_main' }]] },
        parse_mode: 'Markdown'
      };
      if (editMsgId) {
        return await bot.editMessageText('📔 *Riwayat Kosong*\n\nAnda belum memiliki riwayat pembelian sukses.', { chat_id: chatId, message_id: editMsgId, ...emptyOpts }).catch(() => {});
      } else {
        return await bot.sendMessage(chatId, '📔 *Riwayat Kosong*\n\nAnda belum memiliki riwayat pembelian sukses.', emptyOpts).catch(() => {});
      }
    }

    const safeLimit = parseInt(limit, 10) || 5;
    const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
    const [rows] = await pool.execute(
      `SELECT id, price, created_at FROM orders WHERE chat_id = ? AND status = "success" ORDER BY created_at DESC LIMIT ${safeLimit} OFFSET ${safeOffset}`,
      [chatId]
    );

    let response = `📜 *Riwayat Order Anda (Halaman ${page + 1})*\n━━━━━━━━━━━━━━━\n\n`;
    rows.forEach((row) => {
      response += `🔹 *Order #${String(row.id).padStart(5, '0')}*\n💰 Harga: \`Rp ${row.price}\`\n🗓 Tanggal: \`${row.created_at.toLocaleString()}\`\n\n`;
    });

    const buttons = [];
    const navRow = [];
    if (page > 0) {
      navRow.push({ text: '⬅️ Halaman Sebelumnya', callback_data: `history_page_${page - 1}` });
    }
    if (offset + limit < totalCount) {
      navRow.push({ text: 'Halaman Selanjutnya ➡️', callback_data: `history_page_${page + 1}` });
    }
    if (navRow.length > 0) {
      buttons.push(navRow);
    }
    buttons.push([{ text: '🔙 Kembali ke Menu Utama', callback_data: 'menu_main' }]);

    const opts = {
      reply_markup: { inline_keyboard: buttons },
      parse_mode: 'Markdown'
    };

    if (editMsgId) {
      return await bot.editMessageText(response, { chat_id: chatId, message_id: editMsgId, ...opts }).catch(() => {});
    } else {
      return await bot.sendMessage(chatId, response, opts).catch(() => {});
    }
  } catch (error) {
    console.error('History Page Error:', error);
    const errOpts = {
      reply_markup: { inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'menu_main' }]] },
      parse_mode: 'Markdown'
    };
    if (editMsgId) {
      await bot.editMessageText('❌ Gagal mengambil riwayat.', { chat_id: chatId, message_id: editMsgId, ...errOpts }).catch(() => {});
    } else {
      await bot.sendMessage(chatId, '❌ Gagal mengambil riwayat.', errOpts).catch(() => {});
    }
  }
}

function createApp() {
  const app = express();

  const adminUser = process.env.ADMIN_USERNAME || 'admin';
  const adminPass = process.env.ADMIN_PASSWORD || 'admin123';

  const adminAuth = basicAuth({
    users: { [adminUser]: adminPass },
    challenge: true
  });

  app.use(express.json({ limit: '2mb' }));
  app.use(bodyParser.urlencoded({ extended: true }));

  // Terapkan Basic Auth hanya pada halaman Admin Panel (bukan webhook / cron / payment callback)
  app.use((req, res, next) => {
    const p = req.path;
    const isAdminRoute =
      p === '/' ||
      p.startsWith('/stocks') ||
      p.startsWith('/orders') ||
      p.startsWith('/users') ||
      p.startsWith('/settings') ||
      p.startsWith('/broadcast') ||
      p === '/api/setup-webhook';
    if (isAdminRoute) {
      return adminAuth(req, res, next);
    }
    return next();
  });

  // Pastikan pool database siap secara instan (hindari 15 query DDL setiap cold start di Vercel)
  app.use(async (req, res, next) => {
    try {
      if (isVercel) {
        getPool();
      } else {
        await initDatabase();
      }
      next();
    } catch (err) {
      console.error('Database Init Middleware Error:', err);
      res.status(500).json({ ok: false, error: 'Database connection failed' });
    }
  });

  const head = `
    <head>
      <title>NetBot Admin</title>
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;600&display=swap" rel="stylesheet">
      <link rel="stylesheet" type="text/css" href="https://cdn.datatables.net/1.13.6/css/jquery.dataTables.min.css">
      <style>
        :root {
          --primary: #E50914;
          --bg: #0f172a;
          --card: rgba(30, 41, 59, 0.7);
          --text: #f8fafc;
        }
        body { 
          font-family: 'Outfit', sans-serif; 
          background: var(--bg); 
          color: var(--text); 
          margin: 0; 
          padding: 10px;
          background-image: radial-gradient(circle at 10% 20%, rgba(229, 9, 20, 0.05) 0%, transparent 40%);
        }
        .container { max-width: 1000px; margin: auto; padding-top: 10px; }
        .glass { 
          background: var(--card); 
          backdrop-filter: blur(10px); 
          border: 1px solid rgba(255,255,255,0.1); 
          border-radius: 16px; 
          padding: 20px; 
          margin-bottom: 20px; 
          box-shadow: 0 8px 32px rgba(0,0,0,0.3);
          overflow: hidden;
        }
        h1, h2 { color: var(--primary); margin-top: 0; }
        .table-responsive { width: 100%; overflow-x: auto; margin-top: 15px; }
        table { width: 100%; border-collapse: collapse; }
        th, td { padding: 12px; text-align: left; border-bottom: 1px solid rgba(255,255,255,0.1); }
        th { color: #94a3b8; font-weight: 400; text-transform: uppercase; font-size: 12px; }
        .btn { 
          background: var(--primary); 
          color: white; 
          border: none; 
          padding: 8px 16px; 
          border-radius: 8px; 
          cursor: pointer; 
          font-weight: 600;
          transition: all 0.3s;
          display: inline-block;
          text-decoration: none;
          font-size: 14px;
        }
        .btn:hover { opacity: 0.8; transform: translateY(-2px); }
        .btn-del { background: #dc2626; }
        .btn-copy { background: #0ea5e9; margin-right: 5px; }
        input, textarea, select { 
          width: 100%; 
          padding: 12px; 
          margin: 10px 0; 
          border-radius: 8px; 
          border: 1px solid rgba(255,255,255,0.1); 
          background: rgba(15, 23, 42, 0.5); 
          color: white; 
          box-sizing: border-box;
        }
        .badge { padding: 4px 8px; border-radius: 4px; font-size: 12px; font-weight: 600; }
        .badge-success { background: #16a34a; color: white; }
        .badge-pending { background: #ca8a04; color: white; }
        .nav { display: flex; gap: 10px; margin-bottom: 20px; flex-wrap: wrap; }
        .nav a { color: white; text-decoration: none; padding: 8px 16px; border-radius: 8px; background: rgba(255,255,255,0.05); font-size: 14px; flex-grow: 1; text-align: center; }
        .nav a:hover { background: rgba(255,255,255,0.1); }
        
        /* DataTables Custom */
        .dataTables_wrapper { color: var(--text); }
        .dataTables_length select, .dataTables_filter input { 
          background: rgba(15, 23, 42, 0.5); color: white; border: 1px solid rgba(255,255,255,0.1); border-radius: 6px; padding: 5px 10px;
        }
        .dataTables_info { color: #94a3b8; padding-top: 15px !important; }
        .dataTables_paginate { padding-top: 15px !important; }
        .dataTables_paginate .paginate_button { color: var(--text) !important; border-radius: 6px !important; border: none !important; }
        .dataTables_paginate .paginate_button.current { background: var(--primary) !important; color: white !important; }
        .dataTables_paginate .paginate_button:hover { background: rgba(255,255,255,0.1) !important; }
        table.dataTable.no-footer { border-bottom: 1px solid rgba(255,255,255,0.1); }
        
        @media (max-width: 600px) {
          .nav a { padding: 8px 10px; font-size: 12px; }
          h1 { font-size: 24px; }
          .glass { padding: 15px; }
        }
      </style>
      <script src="https://code.jquery.com/jquery-3.7.0.js"></script>
      <script src="https://cdn.datatables.net/1.13.6/js/jquery.dataTables.min.js"></script>
      <script>
        $(document).ready(function() {
          $('.datatable').DataTable({
            responsive: true,
            pageLength: 10,
            order: []
          });
        });

        function copyToClipboard(text, btn) {
          const onSuccess = () => {
            const originalText = btn.innerText;
            btn.innerText = 'Copied!';
            btn.style.background = '#22c55e';
            setTimeout(() => {
              btn.innerText = originalText;
              btn.style.background = '';
            }, 2000);
          };

          if (navigator.clipboard && window.isSecureContext) {
            navigator.clipboard.writeText(text).then(onSuccess).catch(() => {
              fallbackCopy(text, onSuccess);
            });
          } else {
            fallbackCopy(text, onSuccess);
          }
        }

        function fallbackCopy(text, onSuccess) {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.focus();
          ta.select();
          try {
            document.execCommand('copy');
            onSuccess();
          } catch (e) {}
          document.body.removeChild(ta);
        }

        function copyFromAttr(btn) {
          const text = decodeURIComponent(btn.getAttribute('data-cookie') || '');
          copyToClipboard(text, btn);
        }
      </script>
    </head>
  `;

  app.get('/', async (req, res) => {
    const [stocks] = await pool.execute('SELECT COUNT(*) as count FROM stocks WHERE status = "available"');
    const [orders] = await pool.execute('SELECT COUNT(*) as count FROM orders WHERE status = "success"');
    const [totalSales] = await pool.execute('SELECT SUM(price) as total FROM orders WHERE status = "success"');
    const [users] = await pool.execute('SELECT COUNT(*) as count FROM users');
    const [totalBalance] = await pool.execute('SELECT SUM(balance) as total FROM users');

    res.send(`
      ${head}
      <div class="container">
        <div class="nav"><a href="/">Dashboard</a><a href="/stocks">Stocks</a><a href="/orders">Orders</a><a href="/users">Users & Saldo</a><a href="/settings">Settings</a><a href="/broadcast">Broadcast</a></div>
        <div class="glass">
          <h1>Admin Dashboard</h1>
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 15px;">
            <div class="glass" style="margin:0; text-align:center;">
              <div style="font-size: 36px; font-weight: 600;">${stocks[0].count}</div>
              <div style="color: #94a3b8;">Available Stocks</div>
            </div>
            <div class="glass" style="margin:0; text-align:center;">
              <div style="font-size: 36px; font-weight: 600;">${orders[0].count}</div>
              <div style="color: #94a3b8;">Total Orders</div>
            </div>
            <div class="glass" style="margin:0; text-align:center;">
              <div style="font-size: 36px; font-weight: 600;">Rp ${(totalSales[0].total || 0).toLocaleString('id-ID')}</div>
              <div style="color: #94a3b8;">Total Revenue</div>
            </div>
            <div class="glass" style="margin:0; text-align:center;">
              <div style="font-size: 36px; font-weight: 600;">${users[0].count}</div>
              <div style="color: #94a3b8;">Total Users</div>
            </div>
            <div class="glass" style="margin:0; text-align:center;">
              <div style="font-size: 36px; font-weight: 600; color: #22c55e;">Rp ${(totalBalance[0].total || 0).toLocaleString('id-ID')}</div>
              <div style="color: #94a3b8;">Total Saldo User</div>
            </div>
          </div>
        </div>
      </div>
    `);
  });

  app.get('/stocks', async (req, res) => {
    const [rows] = await pool.execute('SELECT * FROM stocks ORDER BY created_at DESC');
    res.send(`
      ${head}
      <div class="container">
        <div class="nav"><a href="/">Dashboard</a><a href="/stocks">Stocks</a><a href="/orders">Orders</a><a href="/users">Users & Saldo</a><a href="/settings">Settings</a><a href="/broadcast">Broadcast</a></div>
        <div class="glass">
          <h1>Manage Stocks</h1>
          <form action="/stocks/add" method="POST">
            <textarea name="cookie" placeholder="Paste Netflix Cookie Here.&#10;Gunakan satu baris (1x Enter) untuk setiap akun cookie yang berbeda." rows="5" required></textarea>
            <button class="btn" type="submit">Add Stock</button>
          </form>
          <div class="table-responsive">
            <table class="datatable">
              <thead><tr><th>ID</th><th>Cookie</th><th>Status</th><th>Action</th></tr></thead>
              <tbody>
                ${rows.map(row => `
                  <tr>
                    <td>${row.id}</td>
                    <td><small>${row.cookie.substring(0, 50)}...</small></td>
                    <td><span class="badge ${row.status === 'available' ? 'badge-success' : ''}">${row.status}</span></td>
                    <td>
                      <button type="button" class="btn btn-copy" data-cookie="${encodeURIComponent(row.cookie)}" onclick="copyFromAttr(this)">Copy</button>
                      <form action="/stocks/delete" method="POST" style="display:inline;">
                        <input type="hidden" name="id" value="${row.id}">
                        <button class="btn btn-del" type="submit">Delete</button>
                      </form>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `);
  });

  app.post('/stocks/add', async (req, res) => {
    // Pisahkan setiap cookie berdasarkan baris baru (Enter)
    const rawCookies = req.body.cookie.split(/\r?\n/);

    for (let cookie of rawCookies) {
      cookie = cookie.trim();
      if (cookie.length > 5) { // Hanya simpan baris yang berisi data valid (bukan sekadar baris kosong atau spasi)
        await pool.execute('INSERT INTO stocks (cookie) VALUES (?)', [cookie]);
      }
    }
    res.redirect(303, '/stocks');
  });

  app.post('/stocks/delete', async (req, res) => {
    await pool.execute('DELETE FROM stocks WHERE id = ?', [req.body.id]);
    res.redirect(303, '/stocks');
  });

  app.get('/orders', async (req, res) => {
    const [rows] = await pool.execute('SELECT * FROM orders ORDER BY created_at DESC');
    res.send(`
      ${head}
      <div class="container">
        <div class="nav"><a href="/">Dashboard</a><a href="/stocks">Stocks</a><a href="/orders">Orders</a><a href="/users">Users & Saldo</a><a href="/settings">Settings</a><a href="/broadcast">Broadcast</a></div>
        <div class="glass">
          <h1>All Orders</h1>
          <div class="table-responsive">
            <table class="datatable">
              <thead><tr><th>ID</th><th>Buyer</th><th>Payment</th><th>Status</th><th>Price</th><th>Date</th><th>Action</th></tr></thead>
              <tbody>
                ${rows.map(row => `
                  <tr>
                    <td>${String(row.id).padStart(5, '0')}</td>
                    <td>${row.user_name ? `${escapeMarkdown(row.user_name)}<br><small>${row.chat_id}</small>` : row.chat_id}</td>
                    <td><span class="badge" style="background: ${row.payment_method === 'balance' ? '#0284c7' : '#64748b'}; color: white;">${(row.payment_method || 'qris').toUpperCase()}</span></td>
                    <td><span class="badge ${row.status === 'success' ? 'badge-success' : (row.status === 'pending' ? 'badge-pending' : '')}">${row.status}</span></td>
                    <td>Rp ${Number(row.price).toLocaleString('id-ID')}</td>
                    <td>${row.created_at.toLocaleString()}</td>
                    <td>
                      <form action="/orders/delete" method="POST" style="display:inline;" onsubmit="return confirm('Hapus pesanan ini?')">
                        <input type="hidden" name="id" value="${row.id}">
                        <button class="btn btn-del" type="submit">Delete</button>
                      </form>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `);
  });

  app.post('/orders/delete', async (req, res) => {
    try {
      await pool.execute('DELETE FROM orders WHERE id = ?', [req.body.id]);
    } catch (error) {
      console.error('Delete Order Error:', error);
    }
    res.redirect(303, '/orders');
  });

  app.get('/users', async (req, res) => {
    const [rows] = await pool.execute('SELECT u.chat_id, u.user_name, u.balance, u.created_at, (SELECT COUNT(*) FROM orders o WHERE o.chat_id = u.chat_id AND o.status = "success") as total_orders FROM users u ORDER BY u.balance DESC, u.created_at DESC');
    res.send(`
      ${head}
      <div class="container">
        <div class="nav"><a href="/">Dashboard</a><a href="/stocks">Stocks</a><a href="/orders">Orders</a><a href="/users">Users & Saldo</a><a href="/settings">Settings</a><a href="/broadcast">Broadcast</a></div>
        
        <div class="glass">
          <h1>Kelola Saldo Pengguna</h1>
          <p style="color: #94a3b8; margin-bottom: 20px;">Gunakan formulir di bawah untuk menambah, mengurangi, atau mengatur saldo pengguna.</p>
          <form action="/users/balance" method="POST" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 15px; align-items: end;">
            <div>
              <label style="display: block; font-size: 13px; color: #94a3b8; margin-bottom: 5px;">Chat ID User:</label>
              <input type="text" name="chat_id" id="input_chat_id" placeholder="Contoh: 123456789" required>
            </div>
            <div>
              <label style="display: block; font-size: 13px; color: #94a3b8; margin-bottom: 5px;">Tindakan:</label>
              <select name="action_type">
                <option value="add">➕ Tambah Saldo (+)</option>
                <option value="subtract">➖ Kurangi Saldo (-)</option>
                <option value="set">🟰 Set Saldo Pas (=)</option>
              </select>
            </div>
            <div>
              <label style="display: block; font-size: 13px; color: #94a3b8; margin-bottom: 5px;">Nominal (Rp):</label>
              <input type="number" name="amount" placeholder="Contoh: 50000" min="1" required>
            </div>
            <div style="margin-bottom: 14px;">
              <label style="display: flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; color: #cbd5e1;">
                <input type="checkbox" name="notify" value="1" checked style="width: auto; margin: 0;">
                Kirim Notifikasi Telegram
              </label>
            </div>
            <div>
              <button class="btn" type="submit" style="width: 100%; padding: 12px;">💾 Simpan Saldo</button>
            </div>
          </form>
        </div>

        <div class="glass">
          <h1>Daftar Pengguna (${rows.length})</h1>
          <div class="table-responsive">
            <table class="datatable">
              <thead>
                <tr>
                  <th>Chat ID</th>
                  <th>Nama Pengguna</th>
                  <th>Saldo</th>
                  <th>Order Sukses</th>
                  <th>Terdaftar</th>
                  <th>Aksi</th>
                </tr>
              </thead>
              <tbody>
                ${rows.map(row => `
                  <tr>
                    <td><code>${row.chat_id}</code></td>
                    <td>${escapeMarkdown(row.user_name || '-')}</td>
                    <td><b style="color: #22c55e;">Rp ${(row.balance || 0).toLocaleString('id-ID')}</b></td>
                    <td>${row.total_orders || 0}</td>
                    <td>${new Date(row.created_at).toLocaleDateString('id-ID')}</td>
                    <td>
                      <button class="btn btn-copy" type="button" onclick="selectUser('${row.chat_id}')">Pilih User</button>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      <script>
        function selectUser(chatId) {
          const input = document.getElementById('input_chat_id');
          if (input) {
            input.value = chatId;
            input.focus();
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }
        }
      </script>
    `);
  });

  app.post('/users/balance', async (req, res) => {
    try {
      const { chat_id, amount, action_type, notify } = req.body;
      const nominal = parseInt(amount, 10);
      if (!chat_id || isNaN(nominal) || nominal < 0) {
        return res.send('<script>alert("Chat ID atau Nominal tidak valid!"); window.location.href="/users";</script>');
      }

      const [uRows] = await pool.execute('SELECT chat_id, balance, user_name FROM users WHERE chat_id = ?', [chat_id]);
      if (uRows.length === 0) {
        await pool.execute('INSERT INTO users (chat_id, user_name, balance) VALUES (?, ?, 0)', [chat_id, 'User']);
      }

      let noteText = '';
      if (action_type === 'set') {
        await pool.execute('UPDATE users SET balance = ? WHERE chat_id = ?', [nominal, chat_id]);
        noteText = `diatur menjadi *Rp ${nominal.toLocaleString('id-ID')}*`;
      } else if (action_type === 'subtract') {
        await pool.execute('UPDATE users SET balance = GREATEST(0, balance - ?) WHERE chat_id = ?', [nominal, chat_id]);
        noteText = `dikurangi sebesar *Rp ${nominal.toLocaleString('id-ID')}*`;
      } else {
        await pool.execute('UPDATE users SET balance = balance + ? WHERE chat_id = ?', [nominal, chat_id]);
        noteText = `ditambahkan sebesar *Rp ${nominal.toLocaleString('id-ID')}*`;
      }

      const [updatedUser] = await pool.execute('SELECT balance FROM users WHERE chat_id = ?', [chat_id]);
      const currentBal = updatedUser[0]?.balance || 0;

      if (notify === '1' || notify === 'on') {
        const userMsg = action_type === 'subtract'
          ? `⚠️ *Saldo Akun Anda Dipotong*\n\nAdmin telah memotong saldo Anda sebesar *Rp ${nominal.toLocaleString('id-ID')}*.\n💰 *Saldo Saat Ini:* \`Rp ${currentBal.toLocaleString('id-ID')}\``
          : `🎉 *Saldo Akun Anda Diperbarui!*\n\nSaldo Anda telah ${noteText} oleh Admin.\n💰 *Saldo Saat Ini:* \`Rp ${currentBal.toLocaleString('id-ID')}\`\n\nSilakan cek bot atau ketik /order untuk mulai berlangganan.`;
        
        await bot.sendMessage(chat_id, userMsg, { parse_mode: 'Markdown' }).catch(e => console.error('Gagal kirim notif update saldo:', e.message));
      }

      res.send('<script>alert("✅ Saldo user berhasil diperbarui!"); window.location.href="/users";</script>');
    } catch (err) {
      console.error('Update Balance Web Error:', err);
      res.send(`<script>alert("❌ Gagal memperbarui saldo: ${err.message}"); window.location.href="/users";</script>`);
    }
  });

  app.get('/settings', async (req, res) => {
    const [settings] = await pool.execute('SELECT * FROM settings');
    res.send(`
      ${head}
      <div class="container">
        <div class="nav"><a href="/">Dashboard</a><a href="/stocks">Stocks</a><a href="/orders">Orders</a><a href="/users">Users & Saldo</a><a href="/settings">Settings</a><a href="/broadcast">Broadcast</a></div>
        <div class="glass">
          <h1>Settings</h1>
          ${settings.map(s => `
            <form action="/settings/update" method="POST" style="margin-bottom: 20px;">
              <label style="display: block; margin-bottom: 5px; font-weight: 600;">${s.name.toUpperCase()}</label>
              <input type="hidden" name="name" value="${s.name}">
              ${s.name === 'contact'
        ? `<textarea name="value" rows="5">${s.value}</textarea>`
        : `<input type="text" name="value" value="${s.value}">`
      }
              <button class="btn" type="submit">Update ${s.name}</button>
            </form>
          `).join('')}
        </div>
      </div>
    `);
  });

  app.post('/settings/update', async (req, res) => {
    await pool.execute('UPDATE settings SET value = ? WHERE name = ?', [req.body.value, req.body.name]);
    res.redirect(303, '/settings');
  });

  app.get('/broadcast', async (req, res) => {
    const [users] = await pool.execute('SELECT COUNT(*) as count FROM users');
    res.send(`
      ${head}
      <div class="container">
        <div class="nav"><a href="/">Dashboard</a><a href="/stocks">Stocks</a><a href="/orders">Orders</a><a href="/settings">Settings</a><a href="/broadcast">Broadcast</a></div>
        <div class="glass">
          <h1>Broadcast Message</h1>
          <p style="margin-bottom: 15px; color: #94a3b8;">Kirim pesan promosi/pengumuman ke semua pengguna bot (Total: <b>${users[0].count}</b> orang).</p>
          <form action="/broadcast/send" method="POST">
            <textarea name="message" placeholder="Tulis pesan broadcast di sini... (Mendukung gaya tulisan Markdown *Tebal*)" rows="8" required></textarea>
            <button class="btn" type="submit" onclick="return confirm('Apakah Anda yakin ingin mengirim broadcast ini ke semua pengguna?')">Kirim Broadcast</button>
          </form>
        </div>
      </div>
    `);
  });

  app.post('/broadcast/send', async (req, res) => {
    const message = req.body.message;
    const runBroadcast = async () => {
      const startTime = Date.now();
      try {
        const [users] = await pool.execute('SELECT chat_id FROM users WHERE is_active = 1');
        let successCount = 0;
        const batchSize = 20;
        const batchDelayMs = users.length > 400 ? 650 : 800;

        for (let i = 0; i < users.length; i += batchSize) {
          if (Date.now() - startTime > 52000) break;
          const batch = users.slice(i, i + batchSize);
          const results = await Promise.allSettled(
            batch.map(u => bot.sendMessage(u.chat_id, message, { parse_mode: 'Markdown' }))
          );

          const blockedIds = [];
          results.forEach((res, idx) => {
            if (res.status === 'fulfilled') {
              successCount++;
            } else {
              const desc = (res.reason?.response?.body?.description || res.reason?.message || '').toLowerCase();
              const code = res.reason?.response?.statusCode || res.reason?.code;
              if (code === 403 || desc.includes('forbidden') || desc.includes('blocked') || desc.includes('chat not found') || desc.includes('deactivated')) {
                blockedIds.push(batch[idx].chat_id);
              }
            }
          });

          if (blockedIds.length > 0) {
            const placeholders = blockedIds.map(() => '?').join(',');
            await pool.execute(`UPDATE users SET is_active = 0 WHERE chat_id IN (${placeholders})`, blockedIds).catch(() => {});
          }

          if (i + batchSize < users.length) {
            await new Promise(resolve => setTimeout(resolve, batchDelayMs));
          }
        }

        if (adminChatId) {
          await bot.sendMessage(adminChatId, `📢 *Broadcast Selesai!*\n\nPesan Anda berhasil dikirim ke ${successCount} dari ${users.length} pengguna aktif.`, { parse_mode: 'Markdown' }).catch(() => {});
        }
      } catch (error) {
        console.error('Broadcast Background Error:', error);
      }
    };

    if (message) {
      if (isVercel) {
        await runBroadcast();
        return res.send('<script>alert("✅ Broadcast selesai dikirimkan!"); window.location.href="/broadcast";</script>');
      } else {
        runBroadcast();
      }
    }
    res.send('<script>alert("✅ Broadcast mulai dikirimkan di latar belakang! Anda akan menerima notifikasi di Telegram jika sudah selesai."); window.location.href="/broadcast";</script>');
  });

  function isAuthorizedCron(req) {
    const secret = process.env.CRON_SECRET;
    if (!secret) return true;
    const authHeader = req.headers.authorization || '';
    return authHeader === `Bearer ${secret}` || req.query.secret === secret;
  }

  async function runCheckCookiesTask() {
    const [stocks] = await pool.execute('SELECT id, cookie FROM stocks WHERE status = "available"');
    let invalidCount = 0;
    const totalChecked = stocks.length;

    for (const stock of stocks) {
      try {
        await NetflixCheckerFromCookies(stock.cookie);
      } catch (err) {
        if (err.message === 'Cookie netflix tidak valid') {
          console.error(`Cron Cookie Invalid(ID: ${stock.id}): `, err.message);
          await pool.execute('DELETE FROM stocks WHERE id = ?', [stock.id]);
          invalidCount++;
        }
      }
    }

    return { total_checked: totalChecked, invalid_removed: invalidCount };
  }

  async function runCleanupOrdersTask() {
    const [delRes] = await pool.execute('DELETE FROM orders WHERE status = "failed" AND created_at < (NOW() - INTERVAL 7 DAY)');
    const [expRes] = await pool.execute('UPDATE orders SET status = "failed" WHERE status = "pending" AND created_at < (NOW() - INTERVAL 15 MINUTE)');
    return {
      deleted_failed: delRes.affectedRows || 0,
      expired_pending: expRes.affectedRows || 0
    };
  }

  app.get('/cron/check-cookies', async (req, res) => {
    if (!isAuthorizedCron(req)) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    try {
      const result = await runCheckCookiesTask();
      res.json({ success: true, ...result, timestamp: new Date().toISOString() });
    } catch (error) {
      console.error('Cron Check-Cookies Error:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/cron/cleanup-orders', async (req, res) => {
    if (!isAuthorizedCron(req)) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    try {
      const result = await runCleanupOrdersTask();
      res.json({ success: true, ...result, timestamp: new Date().toISOString() });
    } catch (error) {
      console.error('Cron Cleanup-Orders Error:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/cron/daily-maintenance', async (req, res) => {
    if (!isAuthorizedCron(req)) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    try {
      const cookiesResult = await runCheckCookiesTask();
      const ordersResult = await runCleanupOrdersTask();
      res.json({
        success: true,
        ...cookiesResult,
        ...ordersResult,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      console.error('Cron Daily-Maintenance Error:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  });

  const morningBroadcastHandler = async (req, res) => {
    const cronSecret = process.env.CRON_SECRET ? process.env.CRON_SECRET.trim() : '';
    const authHeader = req.headers.authorization || '';
    const qSecret = req.query.secret || '';
    if (!cronSecret) {
      return res.status(401).json({ success: false, error: 'Unauthorized: CRON_SECRET belum diset di Environment Variables Vercel' });
    }
    if (authHeader !== `Bearer ${cronSecret}` && qSecret !== cronSecret) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    try {
      const forceRun = req.query.force === '1';
      const result = await runMorningBroadcast({ pool, bot, adminChatId, force: forceRun });
      return res.status(200).json(result);
    } catch (error) {
      console.error('Morning Broadcast Error:', error);
      return res.status(500).json({ success: false, error: error.message });
    }
  };

  app.get('/api/cron/morning-broadcast', morningBroadcastHandler);
  app.post('/api/cron/morning-broadcast', morningBroadcastHandler);

  // === Endpoint Webhook Telegram untuk Vercel ===
  const webhookHandler = async (req, res) => {
    try {
      const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
      if (expectedSecret) {
        const incomingSecret = req.headers['x-telegram-bot-api-secret-token'];
        if (incomingSecret !== expectedSecret) {
          return res.status(401).json({ ok: false, error: 'Invalid webhook secret' });
        }
      }

      const update = req.body;
      if (!update || typeof update !== 'object') {
        return res.status(400).json({ ok: false, error: 'Invalid update payload' });
      }

      if (update.message) {
        await handleMessage(update.message);
      } else if (update.callback_query) {
        await handleCallbackQuery(update.callback_query);
      }

      return res.status(200).json({ ok: true });
    } catch (error) {
      console.error('Telegram Webhook Error:', error);
      return res.status(200).json({ ok: false, error: error.message });
    }
  };

  app.post('/api/webhook', webhookHandler);
  app.post('/webhook', webhookHandler);

  // === Endpoint Setup Webhook & Bot Commands (dilindungi Basic Auth Admin) ===
  app.get('/api/setup-webhook', async (req, res) => {
    try {
      await initDatabase();
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      const proto = req.headers['x-forwarded-proto'] || 'https';
      const webhookUrl = req.query.url || `${proto}://${host}/api/webhook`;

      const webhookOpts = {};
      if (process.env.TELEGRAM_WEBHOOK_SECRET) {
        webhookOpts.secret_token = process.env.TELEGRAM_WEBHOOK_SECRET;
      }

      await bot.setWebHook(webhookUrl, webhookOpts);
      await registerBotCommands();

      const info = await bot.getWebHookInfo();
      res.json({
        success: true,
        webhook_url: webhookUrl,
        webhook_info: info
      });
    } catch (error) {
      console.error('Setup Webhook Error:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // === Endpoint Callback Payment Gateway (KlikQRIS / Duitku) ===
  app.post('/api/payment-callback', async (req, res) => {
    try {
      const body = req.body || {};
      const data = body.data || body;
      const gatewayRef = data.order_id || data.merchantOrderId || data.reference || body.order_id;
      const statusStr = (data.status || body.status || '').toString().toUpperCase();

      if (!gatewayRef) {
        return res.status(400).json({ success: false, error: 'Missing order_id' });
      }

      const isPaid = statusStr === 'SUCCESS' || statusStr === 'PAID' || statusStr === 'TRUE' || statusStr === '00';
      if (!isPaid) {
        return res.status(200).json({ success: true, ignored: true, status: statusStr });
      }

      let orderRows = [];
      const [byRef] = await pool.execute(
        'SELECT id, chat_id, status, price, user_name, qris_message_id, qty, gateway_ref FROM orders WHERE gateway_ref = ? LIMIT 1',
        [String(gatewayRef)]
      );
      if (byRef.length > 0) {
        orderRows = byRef;
      } else {
        const numericId = Number(String(gatewayRef).replace(/^INV-0*/, ''));
        if (!isNaN(numericId) && numericId > 0) {
          const [byId] = await pool.execute(
            'SELECT id, chat_id, status, price, user_name, qris_message_id, qty, gateway_ref FROM orders WHERE id = ? LIMIT 1',
            [numericId]
          );
          orderRows = byId;
        }
      }

      if (orderRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Order not found' });
      }

      const order = orderRows[0];
      if (order.status !== 'pending') {
        return res.status(200).json({ success: true, already_processed: true, status: order.status });
      }

      // Verifikasi ulang status pembayaran langsung ke Payment Gateway untuk mencegah callback palsu
      const verifyRef = order.gateway_ref || String(gatewayRef);
      let verifiedPaid = false;
      try {
        const checkRes = await paymentGateway.getTransactionDetail(verifyRef);
        const pgStatus = (checkRes?.data?.status || checkRes?.status || '').toString().toUpperCase();
        verifiedPaid = pgStatus === 'SUCCESS' || pgStatus === 'PAID' || pgStatus === 'TRUE';
      } catch (verifyErr) {
        console.error(`[PaymentCallback] Gagal verifikasi ulang transaksi ${verifyRef}:`, verifyErr.message);
        return res.status(502).json({ success: false, error: 'Payment verification failed' });
      }

      if (!verifiedPaid) {
        return res.status(403).json({ success: false, error: 'Payment not confirmed by gateway' });
      }

      if (order.qris_message_id) {
        try {
          await bot.deleteMessage(order.chat_id, order.qris_message_id);
        } catch (e) {}
      }

      const realOrderId = String(order.id).padStart(5, '0');
      await processSuccessfulPayment(order.id, order.chat_id, realOrderId, order.price, order.user_name || 'User', 'qris', Number(order.qty) || 1);

      return res.status(200).json({ success: true, order_id: order.id });
    } catch (error) {
      console.error('Payment Callback Error:', error);
      return res.status(500).json({ success: false, error: error.message });
    }
  });

  return app;
}

async function registerBotCommands() {
  try {
    await bot.setMyCommands([
      { command: '/start', description: 'Mulai Bot / Tampilkan Menu Utama' },
      { command: '/order', description: 'Beli Akun Netflix' },
      { command: '/saldo', description: 'Cek Sisa Saldo Saya' },
      { command: '/stok', description: 'Cek Ketersediaan Stok' },
      { command: '/history', description: 'Lihat Riwayat Pesanan' },
      { command: '/login', description: 'Menu Login Browser / TV' },
      { command: '/help', description: 'Pusat Bantuan' }
    ]);
  } catch (err) {
    console.error('Gagal menyetel Bot Commands:', err.message);
  }
}

const app = createApp();

async function start() {
  await initDatabase();
  await registerBotCommands();

  const port = process.env.ADMIN_PORT || 5152;
  app.listen(port, () => console.log(`💻 Admin panel running on http://localhost:${port}`));

  // Pembersihan berkala riwayat pesanan gagal yang sudah lebih dari 7 hari (khusus mode non-serverless)
  setInterval(async () => {
    try {
      await pool.execute('DELETE FROM orders WHERE status = "failed" AND created_at < (NOW() - INTERVAL 7 DAY)');
    } catch (error) {
      console.error('[Auto-Cleanup] Error:', error.message);
    }
  }, 24 * 60 * 60 * 1000);

  console.log('🚀 Bot Started');
}

if (require.main === module && !isVercel) {
  start();
}

module.exports = { app, initDatabase, start };
