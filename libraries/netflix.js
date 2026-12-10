module.exports = async function NetflixCheckerFromCookies(cookies = '') {
  const res = await fetch('https://cknetflix.vercel.app/api/check', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      content: cookies,
      mode: 'fullinfo',
    }),
  })

  if (!res.ok) throw new Error('Gagal mendapatkan data netflix')
  const data = await res.json()
  if (data?.status === 'error') throw new Error('Cookie netflix tidak valid')

  const accountInfo = data?.account_info || null
  const onPaymentHold = String(accountInfo?.on_payment_hold || '').trim().toLowerCase()
  const hasService = String(accountInfo?.has_service || '').trim().toLowerCase()
  if (onPaymentHold === 'yes' || onPaymentHold === 'true' || hasService === 'no' || hasService === 'false') {
    throw new Error('Cookie netflix tidak valid')
  }

  const rawUrl = data?.token || data?.direct_login_url || data?.token_result?.direct_login_url || null

  const loginUrl = {
    browser: rawUrl,
    tv: rawUrl ? rawUrl.replace('browse', 'tv2') : null,
  }

  return {
    accountInfo,
    loginUrl,
  }
}
