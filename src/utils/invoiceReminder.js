const moment = require('moment-timezone');

const DEFAULT_TIMEZONE = 'Asia/Jakarta';

function timezone() {
  return process.env.TASK_DEFAULT_TIMEZONE || DEFAULT_TIMEZONE;
}

/**
 * Placeholder yang di UI berarti "belum diisi", jadi jangan dianggap nomor invoice.
 * Contoh dari data lama: "-", "--", en/em dash, "N/A".
 */
const INVOICE_NUMBER_PLACEHOLDERS = new Set(['-', '--', '–', '—', 'n/a', 'na', 'n.a.']);

/** Nomor invoice dianggap ada bila bukan kosong/spasi dan bukan placeholder. */
function hasInvoiceNumber(paymentData) {
  const v = paymentData?.invoice_number;
  if (v == null) return false;
  const trimmed = String(v).trim();
  if (trimmed === '') return false;
  return !INVOICE_NUMBER_PLACEHOLDERS.has(trimmed.toLowerCase());
}

function isPaymentPaid(paymentData) {
  const st = paymentData?.status;
  return st === 1 || st === '1' || st === 'paid';
}

/**
 * Selisih hari kalender (WIB) dari hari ini ke tanggal jatuh tempo.
 * Positif = belum jatuh tempo, 0 = hari ini, negatif = sudah lewat.
 */
function daysUntilDue(deadline, now = new Date()) {
  const dl = moment.tz(deadline, timezone());
  if (!dl.isValid()) return null;
  const today = moment.tz(now, timezone()).startOf('day');
  return dl.startOf('day').diff(today, 'days');
}

/**
 * BUG-101: tagihan yang masih perlu diisi nomor invoice (termasuk yang sudah
 * dibayar — nomor invoice tetap perlu untuk pembukuan; di daftar ditandai isPaid).
 */
function needsInvoiceNumber(paymentData) {
  return !hasInvoiceNumber(paymentData);
}

/**
 * BUG-101: tagihan tanpa nomor invoice tampil mulai 1 bulan sebelum jatuh tempo
 * (tanggal yang sama di bulan sebelumnya: jatuh tempo 15 Des → mulai 15 Nov), dan
 * tetap tampil setelah lewat jatuh tempo sampai nomor invoice diisi.
 * Tagihan tanpa jatuh tempo (data lama) tidak bisa dihitung batasnya → selalu tampil.
 */
function isInvoiceNumberReminderDue(paymentData, now = new Date()) {
  if (!needsInvoiceNumber(paymentData)) return false;
  if (!paymentData?.payment_deadline) return true;

  const tz = timezone();
  const dueDay = moment.tz(paymentData.payment_deadline, tz);
  if (!dueDay.isValid()) return true;

  const reminderStart = dueDay.clone().startOf('day').subtract(1, 'month');
  const today = moment.tz(now, tz).startOf('day');
  return !today.isBefore(reminderStart);
}

module.exports = {
  hasInvoiceNumber,
  isPaymentPaid,
  daysUntilDue,
  needsInvoiceNumber,
  isInvoiceNumberReminderDue,
};
