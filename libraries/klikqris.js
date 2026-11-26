const KLIKQRIS_API_URL = process.env.KLIKQRIS_API_URL || 'https://klikqris.com/api';
const KLIKQRIS_API_KEY = process.env.KLIKQRIS_API_KEY;
const KLIKQRIS_MERCHANT_ID = process.env.KLIKQRIS_MERCHANT_ID;

/**
 * Membuat transaksi QRIS menggunakan endpoint MY PG (qrisv2)
 */
async function createTransaction(amount, orderId, keterangan = '') {
  try {
    const payload = {
      order_id: String(orderId),
      id_merchant: String(KLIKQRIS_MERCHANT_ID),
      amount: Number(amount),
      keterangan: keterangan || `Order #${orderId}`
    };

    if (process.env.CALLBACK_URL) {
      payload.callback_url = process.env.CALLBACK_URL;
    }

    const res = await fetch(`${KLIKQRIS_API_URL}/qrisv2/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': KLIKQRIS_API_KEY,
        'id_merchant': String(KLIKQRIS_MERCHANT_ID)
      },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok || data.status === false) {
      throw new Error(data.message || `HTTP ${res.status}: ${res.statusText}`);
    }
    return data;
  } catch (error) {
    console.error('❌ KlikQRIS MY PG createTransaction Error:', error.message);
    throw error;
  }
}

/**
 * Memeriksa status transaksi QRIS menggunakan endpoint MY PG (qrisv2)
 */
async function getTransactionDetail(orderId) {
  try {
    const res = await fetch(`${KLIKQRIS_API_URL}/qrisv2/status/${KLIKQRIS_MERCHANT_ID}/${orderId}`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': KLIKQRIS_API_KEY,
        'id_merchant': String(KLIKQRIS_MERCHANT_ID)
      }
    });

    const data = await res.json();
    if (!res.ok || data.status === false) {
      throw new Error(data.message || `HTTP ${res.status}: ${res.statusText}`);
    }
    return data;
  } catch (error) {
    console.error(`❌ KlikQRIS MY PG getTransactionDetail Error for ${orderId}:`, error.message);
    throw error;
  }
}

module.exports = {
  createTransaction,
  getTransactionDetail
};
