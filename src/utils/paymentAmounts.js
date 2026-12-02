const { hasInvoiceNumber, isPaymentPaid, daysUntilDue } = require('./invoiceReminder');

/** Selisih pembulatan rupiah yang masih dianggap lunas. */
const FULL_PAYMENT_TOLERANCE = 1;

function toNumber(v) {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Nilai invoice: Total Tagihan (termasuk PPN); data lama tanpa billing_amount memakai amount. */
function invoiceTotal(p) {
  const billing = toNumber(p?.billing_amount);
  return billing > 0 ? billing : toNumber(p?.amount);
}

/** Nilai yang harus dibayar tenant: nilai invoice dikurangi PPh yang dipotong tenant. */
function amountDue(p) {
  return Math.max(0, invoiceTotal(p) - toNumber(p?.pph));
}

function paidAmount(p) {
  return Math.max(0, toNumber(p?.paid_amount));
}

/** BUG-105: lunas bila yang dibayar sudah menutup nilai yang harus dibayar. */
function isFullyPaidAmount(p, paid) {
  const due = amountDue(p);
  if (due <= 0) return paid > 0;
  return paid + FULL_PAYMENT_TOLERANCE >= due;
}

function isPartiallyPaid(p) {
  if (isPaymentPaid(p)) return false;
  const paid = paidAmount(p);
  return paid > 0 && !isFullyPaidAmount(p, paid);
}

/** Sisa piutang satu tagihan (0 bila sudah berstatus paid). */
function remainingAmount(p) {
  if (isPaymentPaid(p)) return 0;
  return Math.max(0, amountDue(p) - paidAmount(p));
}

/** @returns {'paid'|'paid_partial'|'unpaid'|'expired'} */
function paymentDisplayStatus(p) {
  if (isPaymentPaid(p)) return 'paid';
  const st = p?.status;
  if (st === 2 || st === '2' || st === 'expired') return 'expired';
  return isPartiallyPaid(p) ? 'paid_partial' : 'unpaid';
}

/**
 * BUG-103: jumlah hari (kalender WIB) lewat jatuh tempo. Hanya untuk tagihan
 * belum lunas yang sudah punya nomor invoice (BUG-101).
 */
function agingDays(p, now = new Date()) {
  if (isPaymentPaid(p) || !hasInvoiceNumber(p) || !p?.payment_deadline) return 0;
  const left = daysUntilDue(p.payment_deadline, now);
  return left !== null && left < 0 ? -left : 0;
}

module.exports = {
  invoiceTotal,
  amountDue,
  paidAmount,
  isFullyPaidAmount,
  isPartiallyPaid,
  remainingAmount,
  paymentDisplayStatus,
  agingDays,
};
