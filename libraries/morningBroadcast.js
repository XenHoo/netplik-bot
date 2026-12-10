const TMDB_GENRES = {
  10759: 'Aksi & Petualangan',
  16: 'Animasi',
  35: 'Komedi',
  80: 'Kriminal',
  99: 'Dokumenter',
  18: 'Drama',
  10751: 'Keluarga',
  10762: 'Anak-anak',
  9648: 'Misteri',
  10763: 'Berita',
  10764: 'Realitas',
  10765: 'Sci-Fi & Fantasi',
  10766: 'Sinetron',
  10767: 'Bincang-bincang',
  10768: 'Perang & Politik',
  28: 'Aksi',
  12: 'Petualangan',
  14: 'Fantasi',
  36: 'Sejarah',
  27: 'Horor',
  10402: 'Musik',
  10749: 'Romantis',
  878: 'Fiksi Ilmiah',
  10770: 'Film TV',
  53: 'Thriller',
  10752: 'Perang',
  37: 'Barat'
};

const STATIC_FALLBACK_TEMPLATES = [
  '☕ Selamat pagi. Menyambut hari ini, meluangkan waktu sejenak untuk menikmati tayangan berkualitas tanpa jeda iklan bisa menjadi pilihan istirahat yang menyenangkan.\n\nAnda dapat melihat ketersediaan paket menonton melalui menu di bawah ini.',
  '🎬 Pagi yang tenang selalu terasa lebih lengkap dengan hiburan yang nyaman di rumah.\n\nJika Anda berencana bersantai di sela aktivitas hari ini, silakan cek opsi paket yang tersedia pada menu di bawah.',
  '✨ Selamat beraktivitas di pagi ini. Setelah rutinitas yang padat, menikmati film atau serial pilihan dengan kualitas gambar jernih tentu akan terasa menyegarkan.\n\nKetersediaan paket dapat Anda periksa langsung melalui tombol di bawah.',
  '☕ Mengawali pagi dengan suasana yang santai dapat membantu menjaga fokus sepanjang hari.\n\nApabila Anda membutuhkan tontonan bermutu untuk menemani waktu luang nanti, silakan lihat pilihan paket melalui menu di bawah ini.',
  '🎬 Selamat pagi. Waktu istirahat yang berkualitas layak ditemani oleh tayangan pilihan tanpa gangguan.\n\nUntuk memeriksa ketersediaan akses hari ini, silakan tekan tombol di bawah.'
];

// Cache rekomendasi interaktif (/film) selama 2 jam agar super cepat di Vercel
let recCache = { ts: 0, items: [], source: 'none' };
const REC_CACHE_TTL_MS = 2 * 60 * 60 * 1000;
let tablesEnsured = false;

async function ensureBroadcastTables(pool) {
  if (tablesEnsured || !pool) return;
  try {
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS aired_trending_titles (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tmdb_key VARCHAR(64) UNIQUE NOT NULL,
        title VARCHAR(255) NOT NULL,
        media_type VARCHAR(20) NOT NULL,
        aired_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.execute(`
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
    tablesEnsured = true;
  } catch (e) {
    console.warn('[MorningBroadcast] Warning ensureBroadcastTables:', e.message);
  }
}

function getWibDateInfo() {
  const now = new Date();
  const hari = new Intl.DateTimeFormat('id-ID', {
    weekday: 'long',
    timeZone: 'Asia/Jakarta'
  }).format(now);
  const tanggal = new Intl.DateTimeFormat('id-ID', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Jakarta'
  }).format(now);
  return { hari, tanggal, full: `${hari}, ${tanggal}` };
}

function mapGenres(genreIds = []) {
  const names = genreIds
    .map(id => TMDB_GENRES[id])
    .filter(Boolean);
  return names.length > 0 ? names.slice(0, 3).join(', ') : 'Drama';
}

function getDateMonthsAgo(months) {
  const d = new Date();
  d.setMonth(d.getMonth() - months);
  return d.toISOString().slice(0, 10);
}

async function fetchTmdbDiscover(type, apiKey, options = {}) {
  const {
    page = 1,
    language = 'id-ID',
    minRating = 6.7,
    minVotes = 40,
    monthsBack = 18
  } = options;

  const url = new URL(`https://api.themoviedb.org/3/discover/${type}`);
  url.searchParams.set('with_watch_providers', '8');
  url.searchParams.set('watch_region', 'ID');
  url.searchParams.set('sort_by', 'popularity.desc');
  url.searchParams.set('vote_average.gte', String(minRating));
  url.searchParams.set('vote_count.gte', String(minVotes));
  url.searchParams.set('language', language);
  url.searchParams.set('page', String(page));

  if (monthsBack > 0) {
    const sinceDate = getDateMonthsAgo(monthsBack);
    const todayDate = new Date().toISOString().slice(0, 10);
    if (type === 'tv') {
      url.searchParams.set('first_air_date.gte', sinceDate);
      url.searchParams.set('first_air_date.lte', todayDate);
    } else {
      url.searchParams.set('primary_release_date.gte', sinceDate);
      url.searchParams.set('primary_release_date.lte', todayDate);
    }
  }

  const headers = { accept: 'application/json' };
  if (apiKey.startsWith('eyJ')) {
    headers.Authorization = `Bearer ${apiKey}`;
  } else {
    url.searchParams.set('api_key', apiKey);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url.toString(), { headers, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`TMDB ${type} HTTP ${res.status}`);
    }
    const data = await res.json();
    const results = Array.isArray(data.results) ? data.results.slice(0, 20) : [];
    return results.map(item => {
      const rawDate = type === 'tv' ? item.first_air_date : item.primary_release_date;
      const year = rawDate ? String(rawDate).slice(0, 4) : '';
      return {
        tmdb_key: `${type}_${item.id}`,
        id: item.id,
        media_type: type,
        title: type === 'tv' ? (item.name || item.original_name) : (item.title || item.original_title),
        overview: (item.overview || '').trim(),
        genres: mapGenres(item.genre_ids),
        rating: Number(item.vote_average || 0).toFixed(1),
        vote_count: Number(item.vote_count || 0),
        year,
        release_date: rawDate || '',
        popularity: Number(item.popularity || 0)
      };
    }).filter(item => item.title);
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchQualityNetflixCatalog(apiKey) {
  // Prioritas 1: Sudah rilis 18 bulan terakhir di Netflix Indonesia dengan rating >= 6.8 & >= 100 votes
  let [tvRecent, movieRecent] = await Promise.all([
    fetchTmdbDiscover('tv', apiKey, { page: 1, minRating: 6.8, minVotes: 100, monthsBack: 18 }),
    fetchTmdbDiscover('movie', apiKey, { page: 1, minRating: 6.8, minVotes: 100, monthsBack: 18 })
  ]);

  let combined = [...movieRecent, ...tvRecent];

  // Prioritas 2: Jika masih sedikit (< 8 judul), tambahkan katalog populer Netflix rating tinggi (>= 7.0) tanpa batas tanggal
  if (combined.length < 8) {
    const [tvTop, movieTop] = await Promise.all([
      fetchTmdbDiscover('tv', apiKey, { page: 1, minRating: 7.0, minVotes: 150, monthsBack: 0 }),
      fetchTmdbDiscover('movie', apiKey, { page: 1, minRating: 7.0, minVotes: 150, monthsBack: 0 })
    ]);
    const seen = new Set(combined.map(x => x.tmdb_key));
    for (const item of [...movieTop, ...tvTop]) {
      if (!seen.has(item.tmdb_key)) {
        seen.add(item.tmdb_key);
        combined.push(item);
      }
    }
  }

  // Isi judul Latin & sinopsis bahasa Inggris jika di id-ID judul masih non-Latin (Kanji/Hangul/dll) atau sinopsis kosong
  const needEnFallback = combined.some(x => !x.overview || !/[a-zA-Z0-9]/.test(x.title));
  if (needEnFallback) {
    try {
      const [tvEn, movieEn] = await Promise.all([
        fetchTmdbDiscover('tv', apiKey, { page: 1, language: 'en-US', minRating: 6.8, minVotes: 100, monthsBack: 18 }),
        fetchTmdbDiscover('movie', apiKey, { page: 1, language: 'en-US', minRating: 6.8, minVotes: 100, monthsBack: 18 })
      ]);
      const enMap = new Map([...tvEn, ...movieEn].map(x => [x.tmdb_key, x]));
      combined = combined.map(item => {
        const enItem = enMap.get(item.tmdb_key);
        const hasLatin = /[a-zA-Z0-9]/.test(item.title || '');
        const cleanTitle = hasLatin ? item.title : (enItem && enItem.title ? enItem.title : item.title);
        const cleanOverview = (item.overview || (enItem && enItem.overview) || '').replace(/\s+/g, ' ').trim();
        return {
          ...item,
          title: cleanTitle,
          overview: cleanOverview
        };
      });
    } catch (e) {}
  }

  // Rapikan whitespace sinopsis
  combined = combined.map(item => ({
    ...item,
    overview: (item.overview || '').replace(/\s+/g, ' ').trim()
  }));

  // Urutkan berdasarkan kombinasi kualitas rating + popularitas + kebaruan
  return combined.sort((a, b) => {
    const scoreA = (parseFloat(a.rating) * 15) + Math.log10(Math.max(10, a.popularity)) * 20;
    const scoreB = (parseFloat(b.rating) * 15) + Math.log10(Math.max(10, b.popularity)) * 20;
    return scoreB - scoreA;
  });
}

async function getRecommendedNetflixTitles(pool, limit = 5) {
  const now = Date.now();
  if (recCache.items.length > 0 && (now - recCache.ts < REC_CACHE_TTL_MS)) {
    return { source: recCache.source, items: recCache.items.slice(0, limit) };
  }

  const apiKey = process.env.TMDB_API_KEY ? process.env.TMDB_API_KEY.trim() : '';
  if (!apiKey) {
    return { source: 'missing_tmdb_key', items: [] };
  }

  try {
    const catalog = await fetchQualityNetflixCatalog(apiKey);
    if (catalog.length > 0) {
      recCache = { ts: now, items: catalog, source: 'tmdb_live' };
    }
    return { source: 'tmdb_live', items: catalog.slice(0, limit) };
  } catch (err) {
    console.error('[MorningBroadcast] TMDB getRecommendedNetflixTitles Error:', err.message);
    return { source: 'tmdb_error', items: recCache.items.slice(0, limit), error: err.message };
  }
}

async function pickNewTrendingTitles(pool) {
  await ensureBroadcastTables(pool);
  const apiKey = process.env.TMDB_API_KEY ? process.env.TMDB_API_KEY.trim() : '';
  if (!apiKey) {
    return { mode: 'soft_selling_general', titles: [], reason: 'TMDB_API_KEY kosong' };
  }

  try {
    let combined = await fetchQualityNetflixCatalog(apiKey);
    if (combined.length === 0) {
      return { mode: 'soft_selling_general', titles: [], reason: 'TMDB kosong' };
    }

    let airedRows = [];
    try {
      const [rows] = await pool.execute('SELECT tmdb_key, aired_at FROM aired_trending_titles ORDER BY aired_at ASC');
      airedRows = rows || [];
    } catch (e) {}

    const airedSet = new Set(airedRows.map(r => r.tmdb_key));
    let unseen = combined.filter(item => !airedSet.has(item.tmdb_key));

    // Jika halaman 1 sudah semua tayang, coba ambil halaman 2
    if (unseen.length === 0) {
      const [tvP2, movieP2] = await Promise.all([
        fetchTmdbDiscover('tv', apiKey, { page: 2, minRating: 6.7, minVotes: 35, monthsBack: 18 }),
        fetchTmdbDiscover('movie', apiKey, { page: 2, minRating: 6.7, minVotes: 40, monthsBack: 18 })
      ]);
      const p2Combined = [...movieP2, ...tvP2].sort((a, b) => parseFloat(b.rating) - parseFloat(a.rating));
      unseen = p2Combined.filter(item => !airedSet.has(item.tmdb_key));
    }

    // Jika semua judul masih sudah pernah tayang, rotasi kembali 2 judul rating terbaik (jangan berhenti selamanya!)
    if (unseen.length === 0) {
      unseen = combined;
    }

    return {
      mode: 'trending_new',
      titles: unseen.slice(0, 2)
    };
  } catch (err) {
    console.error('[MorningBroadcast] TMDB Error, fallback ke soft_selling_general:', err.message);
    return { mode: 'soft_selling_general', titles: [], reason: err.message };
  }
}

function getWibTimeGreeting() {
  const wib = getWibDateInfo();
  const h = Number(new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    hour12: false,
    timeZone: 'Asia/Jakarta'
  }).format(new Date())) % 24;

  let period = 'malam';
  let emoji = '🌙';
  if (h >= 4 && h < 11) {
    period = 'pagi';
    emoji = '☕';
  } else if (h >= 11 && h < 15) {
    period = 'siang';
    emoji = '☀️';
  } else if (h >= 15 && h < 18) {
    period = 'sore';
    emoji = '🌤️';
  }
  return { period, emoji, wib };
}

function buildDirectTmdbRecommendationMessage(titles = [], includeGreeting = false) {
  const { period, emoji, wib } = getWibTimeGreeting();
  let msg = '';
  if (includeGreeting) {
    msg += `${emoji} Selamat ${period} di hari ${wib.hari} (${wib.tanggal}). Untuk menemani waktu santai Anda, berikut rekomendasi tontonan Netflix terbaru dengan rating terbaik:\n\n`;
  } else {
    msg += `🎬 <b>Rekomendasi Tontonan Netflix Terbaru (${wib.tanggal})</b>\n\n`;
  }
  titles.forEach((t, i) => {
    const typeLabel = t.media_type === 'tv' ? 'Serial' : 'Film';
    const yearTag = t.year ? ` (${t.year})` : '';
    const ratingTag = t.rating ? `⭐ ${t.rating}/10` : '';
    const cleanOverview = (t.overview || '').replace(/\s+/g, ' ').trim();
    const sinopsis = cleanOverview
      ? (cleanOverview.length > 160 ? `${cleanOverview.slice(0, 157)}...` : cleanOverview)
      : 'Tayangan pilihan populer dengan ulasan tinggi di Netflix Indonesia.';
    msg += `${i + 1}. <b>${escapeHtmlBasic(t.title)}</b>${yearTag}\n`;
    msg += `   <i>${typeLabel} • ${escapeHtmlBasic(t.genres)}${ratingTag ? ` • ${ratingTag}` : ''}</i>\n`;
    msg += `   ${escapeHtmlBasic(sinopsis)}\n\n`;
  });
  msg += `Untuk menonton dengan lancar tanpa jeda iklan, silakan cek pilihan paket yang tersedia melalui tombol di bawah.`;
  return msg;
}

function escapeHtmlBasic(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function generateMorningMessage({ mode, titles, recentMessages }) {
  const apiKey = process.env.GEMINI_API_KEY ? process.env.GEMINI_API_KEY.trim() : '';
  if (!apiKey) {
    if (mode === 'trending_new' && titles.length > 0) {
      return buildDirectTmdbRecommendationMessage(titles, true);
    }
    const idx = Math.floor(Math.random() * STATIC_FALLBACK_TEMPLATES.length);
    return STATIC_FALLBACK_TEMPLATES[idx];
  }

  const { period, wib } = getWibTimeGreeting();
  const historyBlock = recentMessages.length > 0
    ? recentMessages.map((m, i) => `${i + 1}. "${m}"`).join('\n')
    : '(Belum ada riwayat sebelumnya)';

  let modeInstruction = '';
  if (mode === 'trending_new' && titles.length > 0) {
    const titlesText = titles.map((t, i) => {
      const sinopsis = t.overview ? t.overview.slice(0, 240) : 'Tayangan populer rating tinggi di Netflix Indonesia.';
      const yearInfo = t.year ? `, Tahun: ${t.year}` : '';
      const ratingInfo = t.rating ? `, Rating: ${t.rating}/10` : '';
      return `${i + 1}. ${t.title} (${t.media_type === 'tv' ? 'Serial' : 'Film'}${yearInfo}${ratingInfo} - Genre: ${t.genres})\n   Sinopsis: ${sinopsis}`;
    }).join('\n');

    modeInstruction = `MODE AKTIF: trending_new
Tugas: Rangkai sapaan ${period} singkat (maksimal 3 kalimat) yang merekomendasikan tayangan terbaru & rating bagus di Netflix berikut ini (sebutkan ratingnya secara natural jika menarik):
${titlesText}
Hubungkan dengan momen istirahat atau waktu santai pembaca sesuai waktu sekarang (${period}, ${wib.full}, WIB), lalu arahkan secara halus untuk mengecek ketersediaan paket atau melakukan order di akhir kalimat.`;
  } else {
    modeInstruction = `MODE AKTIF: soft_selling_general
Tugas: Rangkai sapaan ${period} singkat (maksimal 3 kalimat) yang merayu pembaca secara halus untuk menikmati waktu istirahat atau santai dengan tontonan berkualitas tanpa gangguan iklan. Sesuaikan nuansa dengan waktu sekarang (${period}, ${wib.full}, WIB), dan ajak mengecek opsi paket di menu bawah secara elegan tanpa menyebut judul film atau serial tertentu.`;
  }

  const prompt = `Anda adalah asisten komunikasi profesional untuk layanan akses menonton Netflix.

${modeInstruction}

ATURAN KETAT GAYA BAHASA & FORMAT (WAJIB DIPATUHI):
1. Gunakan bahasa Indonesia standar yang santai, dewasa, persuasif (soft-selling), sopan, dan elegan.
2. Maksimal 3 kalimat saja, dipisah dengan jeda baris seperlunya agar nyaman dibaca di layar HP dan tidak kaku seperti koran.
3. DILARANG menggunakan bahasa alay atau slang berlebihan seperti: "gas", "yuk", "guys", "bestie", "auto", "banget", "sih", "deh", "dong", "nih", "kuy", "best".
4. DILARANG menggunakan kalimat hard-selling murahan seperti: "Beli sekarang!", "Promo terbatas!", "Murah meriah!", "Jangan sampai kehabisan!", atau tanda seru berlebihan.
5. Gunakan 1 sampai 2 emoji yang rapi dan elegan (misalnya ☕ atau 🎬) agar pesan terasa hidup namun tetap berkelas. Jangan berlebihan.
6. Wajib menebalkan setiap judul film atau serial menggunakan tag HTML <b>Judul</b> (contoh: <b>Black Mirror</b>). Jangan gunakan tanda bintang ** atau *.
7. JANGAN mengulang gaya pembuka atau struktur kalimat yang sama dengan 5 riwayat pesan terakhir berikut:
${historyBlock}

Keluarkan HANYA teks pesan akhirnya saja tanpa kata pengantar atau tanda kutip.`;

  const modelsToTry = [
    process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    'gemini-flash-latest',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash'
  ];

  for (const model of modelsToTry) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.75,
            maxOutputTokens: 320
          }
        }),
        signal: controller.signal
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        console.error(`[MorningBroadcast] Gemini (${model}) HTTP ${res.status}: ${errBody.slice(0, 150)}`);
        continue;
      }

      const data = await res.json();
      const generated = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (generated) {
        return sanitizeTelegramHtml(generated);
      }
    } catch (err) {
      console.error(`[MorningBroadcast] Gemini (${model}) Error:`, err.message);
    } finally {
      clearTimeout(timeout);
    }
  }

  console.error('[MorningBroadcast] Semua model Gemini gagal, menggunakan fallback.');
  if (mode === 'trending_new' && titles.length > 0) {
    return buildDirectTmdbRecommendationMessage(titles, true);
  }
  const idx = Math.floor(Math.random() * STATIC_FALLBACK_TEMPLATES.length);
  return STATIC_FALLBACK_TEMPLATES[idx];
}

function sanitizeTelegramHtml(text) {
  let out = String(text || '');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  out = out.replace(/\*([^*\n]+)\*/g, '<b>$1</b>');
  out = out.replace(/<b>/gi, '___OPEN_B___').replace(/<\/b>/gi, '___CLOSE_B___');
  out = out.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  out = out.replace(/___OPEN_B___/g, '<b>').replace(/___CLOSE_B___/g, '</b>');
  return out;
}

function isUserBlockedError(err) {
  const msg = (err?.response?.body?.description || err?.message || '').toLowerCase();
  const code = err?.response?.statusCode || err?.code;
  return (
    code === 403 ||
    msg.includes('forbidden') ||
    msg.includes('blocked by the user') ||
    msg.includes('chat not found') ||
    msg.includes('user is deactivated') ||
    msg.includes('bot was kicked')
  );
}

function getCurrentWibHour() {
  const h = Number(new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    hour12: false,
    timeZone: 'Asia/Jakarta'
  }).format(new Date()));
  return Number.isNaN(h) ? 8 : (h % 24);
}

function parseFilmHoursInput(rawText) {
  const parts = String(rawText || '')
    .split(/[\s,;]+/)
    .map(s => parseInt(s.trim(), 10))
    .filter(n => !Number.isNaN(n) && n >= 0 && n <= 23);
  const unique = [...new Set(parts)].sort((a, b) => a - b);
  return unique;
}

async function getFilmBroadcastConfig(pool) {
  const defaultCfg = { enabled: true, hours: [8] };
  if (!pool) return defaultCfg;
  try {
    const [rows] = await pool.execute('SELECT value FROM settings WHERE name = "film_broadcast_config" LIMIT 1');
    if (rows && rows[0] && rows[0].value) {
      const parsed = JSON.parse(rows[0].value);
      const hours = Array.isArray(parsed.hours) ? parseFilmHoursInput(parsed.hours.join(',')) : [8];
      return {
        enabled: parsed.enabled !== false,
        hours: hours.length > 0 ? hours : [8]
      };
    }
  } catch (e) {}
  return defaultCfg;
}

async function saveFilmBroadcastConfig(pool, cfg) {
  const normalized = {
    enabled: cfg && cfg.enabled !== false,
    hours: (cfg && Array.isArray(cfg.hours) && cfg.hours.length > 0)
      ? parseFilmHoursInput(cfg.hours.join(','))
      : [8]
  };
  await pool.execute(
    'INSERT INTO settings (name, value) VALUES ("film_broadcast_config", ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
    [JSON.stringify(normalized)]
  );
  return normalized;
}

async function runMorningBroadcast({ pool, bot, adminChatId, previewOnly = false, force = false }) {
  const startTime = Date.now();
  await ensureBroadcastTables(pool);

  if (!previewOnly && !force) {
    const cfg = await getFilmBroadcastConfig(pool);
    if (!cfg.enabled) {
      return { status: 'skipped', reason: 'disabled_by_admin' };
    }
    const currentWibHour = getCurrentWibHour();
    if (!cfg.hours.includes(currentWibHour)) {
      return {
        status: 'skipped',
        reason: 'not_scheduled_hour',
        current_wib_hour: currentWibHour,
        scheduled_hours: cfg.hours
      };
    }
    // Anti-double send dalam 45 menit terakhir
    try {
      const [recentRows] = await pool.execute(
        'SELECT id FROM broadcast_logs WHERE created_at >= (NOW() - INTERVAL 45 MINUTE) LIMIT 1'
      );
      if (recentRows && recentRows.length > 0) {
        return { status: 'skipped', reason: 'already_sent_this_hour', current_wib_hour: currentWibHour };
      }
    } catch (e) {}
  }

  // 1. Gatekeeper Stok TiDB (skip jika previewOnly admin)
  const [stockRows] = await pool.execute('SELECT COUNT(*) AS count FROM stocks WHERE status = "available"');
  const availableStock = Number(stockRows[0]?.count || 0);

  if (availableStock === 0 && !previewOnly) {
    if (adminChatId) {
      await bot.sendMessage(
        adminChatId,
        '⚠️ *Broadcast Pagi Dibatalkan Otomatis*\n\nStok akun Netflix di database saat ini kosong (`0` tersedia). Pengiriman ke pengguna dilewati.',
        { parse_mode: 'Markdown' }
      ).catch(() => {});
    }
    return { status: 'skipped', reason: 'out_of_stock' };
  }

  // 2. Siklus Judul Tren TMDB (terbaru & rating tinggi)
  const { mode, titles, reason } = await pickNewTrendingTitles(pool);

  // 3. Ambil 5 riwayat pesan terakhir & generate pesan pagi
  let recentMessages = [];
  try {
    const [historyRows] = await pool.execute(
      'SELECT message_text FROM broadcast_logs ORDER BY id DESC LIMIT 5'
    );
    recentMessages = historyRows.map(r => r.message_text);
  } catch (e) {}

  const messageText = await generateMorningMessage({ mode, titles, recentMessages });
  const replyMarkup = {
    inline_keyboard: [[{ text: '🛒 Cek Paket Netflix', callback_data: 'menu_order' }]]
  };

  if (previewOnly) {
    return {
      status: 'preview',
      mode,
      reason: reason || null,
      titles,
      message_text: messageText
    };
  }

  // Simpan judul yang terpilih ke aired_trending_titles
  if (mode === 'trending_new' && titles.length > 0) {
    for (const item of titles) {
      await pool.execute(
        'INSERT INTO aired_trending_titles (tmdb_key, title, media_type) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE aired_at = CURRENT_TIMESTAMP',
        [item.tmdb_key, item.title, item.media_type]
      ).catch(err => console.error('[MorningBroadcast] Gagal simpan aired_trending_titles:', err.message));
    }
  }

  // 4. Eksekusi Broadcast ke User Aktif
  const [userRows] = await pool.execute('SELECT chat_id FROM users WHERE is_active = 1');
  const totalUsers = userRows.length;

  const batchSize = 20;
  const batchDelayMs = totalUsers > 400 ? 650 : 1000;
  const maxExecutionMs = 52000;

  let sentCount = 0;
  let failedCount = 0;
  let truncatedByTimeout = false;

  for (let i = 0; i < totalUsers; i += batchSize) {
    if (Date.now() - startTime > maxExecutionMs) {
      truncatedByTimeout = true;
      break;
    }

    const batch = userRows.slice(i, i + batchSize);
    const results = await Promise.allSettled(
      batch.map(u => bot.sendMessage(u.chat_id, messageText, { parse_mode: 'HTML', reply_markup: replyMarkup }))
    );

    const blockedIds = [];
    results.forEach((res, idx) => {
      if (res.status === 'fulfilled') {
        sentCount++;
      } else {
        failedCount++;
        if (isUserBlockedError(res.reason)) {
          blockedIds.push(batch[idx].chat_id);
        }
      }
    });

    if (blockedIds.length > 0) {
      const placeholders = blockedIds.map(() => '?').join(',');
      await pool.execute(
        `UPDATE users SET is_active = 0 WHERE chat_id IN (${placeholders})`,
        blockedIds
      ).catch(err => console.error('[MorningBroadcast] Gagal update user non-aktif:', err.message));
    }

    if (i + batchSize < totalUsers) {
      await new Promise(resolve => setTimeout(resolve, batchDelayMs));
    }
  }

  const featuredTitles = titles.length > 0 ? titles.map(t => t.title).join(', ') : null;

  await pool.execute(
    'INSERT INTO broadcast_logs (message_text, mode, featured_titles, sent_count, failed_count) VALUES (?, ?, ?, ?, ?)',
    [messageText, mode, featuredTitles, sentCount, failedCount]
  ).catch(() => {});

  return {
    status: 'completed',
    mode,
    featured_titles: featuredTitles,
    available_stock: availableStock,
    total_active_users: totalUsers,
    sent_count: sentCount,
    failed_count: failedCount,
    truncated_by_timeout: truncatedByTimeout,
    duration_ms: Date.now() - startTime
  };
}

module.exports = {
  runMorningBroadcast,
  getRecommendedNetflixTitles,
  buildDirectTmdbRecommendationMessage,
  getFilmBroadcastConfig,
  saveFilmBroadcastConfig,
  parseFilmHoursInput,
  getCurrentWibHour
};
