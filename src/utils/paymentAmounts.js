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

/**
 * Lunas bila pembayaran menutup nilai yang harus dibayar. Data lama yang ditandai
 * paid tanpa catatan jumlah bayar tetap dianggap lunas (tidak ada angka pembanding).
 */
function isFullyPaid(p) {
  const paid = paidAmount(p);
  if (paid <= 0) return isPaymentPaid(p);
  return isFullyPaidAmount(p, paid);
}

/**
 * Dibayar sebagian: ada pembayaran tetapi belum menutup nilai tagihan — termasuk
 * data lama yang di DB ditandai paid padahal jumlah bayarnya kurang.
 */
function isPartiallyPaid(p) {
  const paid = paidAmount(p);
  return paid > 0 && !isFullyPaidAmount(p, paid);
}

/** Sisa/outstanding satu tagihan: nilai yang harus dibayar - yang sudah dibayar. */
function remainingAmount(p) {
  if (isFullyPaid(p)) return 0;
  return Math.max(0, amountDue(p) - paidAmount(p));
}

/** @returns {'paid'|'paid_partial'|'unpaid'|'expired'} */
function paymentDisplayStatus(p) {
  if (isPartiallyPaid(p)) return 'paid_partial';
  if (isFullyPaid(p)) return 'paid';
  const st = p?.status;
  if (st === 2 || st === '2' || st === 'expired') return 'expired';
  return 'unpaid';
}

/**
 * BUG-103: keterlambatan tagihan dalam hari kalender (WIB), dihitung dari jatuh
 * tempo ke tanggal bayar. Contoh: jatuh tempo 22 Des, dibayar 25 Des => 3 hari.
 * Dibayar sebelum/tepat jatuh tempo => 0 (ditampilkan "-").
 * Belum ada tanggal bayar => dihitung sampai hari ini (utang masih berjalan),
 * kecuali tagihan sudah lunas tanpa catatan tanggal bayar => 0.
 * Hanya untuk tagihan yang sudah punya nomor invoice (BUG-101).
 */
function agingDays(p, now = new Date()) {
  if (!hasInvoiceNumber(p) || !p?.payment_deadline) return 0;

  let reference = now;
  if (p.payment_date) {
    const paidAt = new Date(p.payment_date);
    if (!Number.isNaN(paidAt.getTime())) reference = paidAt;
    else if (isFullyPaid(p)) return 0;
  } else if (isFullyPaid(p)) {
    return 0;
  }

  const left = daysUntilDue(p.payment_deadline, reference);
  return left !== null && left < 0 ? -left : 0;
}

module.exports = {
  invoiceTotal,
  amountDue,
  paidAmount,
  isFullyPaidAmount,
  isFullyPaid,
  isPartiallyPaid,
  remainingAmount,
  paymentDisplayStatus,
  agingDays,
};
