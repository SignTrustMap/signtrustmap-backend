export interface VnpayConfig {
  tmnCode: string;
  hashSecret: string;
  paymentUrl: string;
  apiUrl: string;
  returnUrl: string;
  version: string;
  command: string;
  currCode: string;
  locale: 'vn' | 'en';
  orderType: string;
  expireMinutes: number;
  timeoutMs: number;
}

export function getVnpayConfig(): VnpayConfig {
  const isProd = process.env.NODE_ENV === 'production';
  const defaultWebUrl = isProd ? 'https://signmap.site' : 'http://localhost:5173';
  const webUrl = (process.env.FRONTEND_URL || process.env.WEB_URL || defaultWebUrl).replace(/\/$/, '');

  const rawLocale = (process.env.VNPAY_LOCALE || 'vn').toLowerCase();
  const locale: 'vn' | 'en' = rawLocale === 'en' ? 'en' : 'vn';

  return {
    tmnCode: process.env.VNPAY_TMN_CODE || '',
    hashSecret: process.env.VNPAY_HASH_SECRET || '',
    paymentUrl:
      process.env.VNPAY_PAYMENT_URL ||
      'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
    apiUrl:
      process.env.VNPAY_API_URL ||
      'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
    returnUrl: process.env.VNPAY_RETURN_URL || `${webUrl}/wallet`,
    version: process.env.VNPAY_VERSION || '2.1.0',
    command: 'pay',
    currCode: 'VND',
    locale,
    orderType: process.env.VNPAY_ORDER_TYPE || 'other',
    expireMinutes: Number(process.env.VNPAY_EXPIRE_MINUTES) || 15,
    timeoutMs: Number(process.env.VNPAY_TIMEOUT_MS) || 5000,
  };
}
