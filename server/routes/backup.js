const express = require('express');
const crypto = require('crypto');
const { pool } = require('../config/db');
const { authMiddleware, requireRole } = require('../middleware/auth');
const { tenantId } = require('../middleware/tenant');

const router = express.Router();

function isValidCronAuth(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return process.env.NODE_ENV !== 'production';
  const header = req.headers.authorization || '';
  const expected = `Bearer ${secret}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * CRON: Automated Daily Database Snapshot (30-day retention)
 * Protected via CRON_SECRET Bearer token (Vercel Cron daily 02:00 UTC)
 */
router.get('/cron/daily-backup', async (req, res) => {
  if (!isValidCronAuth(req)) {
    return res.status(401).json({ error: 'Akses cron backup ditolak.' });
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS system_daily_backups (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        backup_date DATE NOT NULL,
        tables_summary JSON NOT NULL,
        payload_json LONGTEXT NOT NULL,
        byte_size INT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_backup_date (backup_date)
      )
    `);

    const [tenants] = await pool.query('SELECT id, name, slug FROM tenants').catch(() => [[]]);
    const [categories] = await pool.query('SELECT * FROM categories').catch(() => [[]]);
    const [products] = await pool.query('SELECT * FROM products').catch(() => [[]]);
    const [transactions] = await pool.query('SELECT * FROM transactions ORDER BY created_at DESC LIMIT 5000').catch(() => [[]]);
    const [transactionItems] = await pool.query('SELECT * FROM transaction_items ORDER BY id DESC LIMIT 15000').catch(() => [[]]);
    const [users] = await pool.query('SELECT id, tenant_id, username, role, full_name, is_active FROM users').catch(() => [[]]);

    const today = new Date().toISOString().slice(0, 10);
    const summary = {
      tenants: tenants.length,
      users: users.length,
      categories: categories.length,
      products: products.length,
      transactions: transactions.length,
      transaction_items: transactionItems.length,
    };

    const payload = JSON.stringify({
      backup_date: today,
      generated_at: new Date().toISOString(),
      summary,
      data: { tenants, users, categories, products, transactions, transaction_items: transactionItems },
    });

    await pool.query(
      `INSERT INTO system_daily_backups (backup_date, tables_summary, payload_json, byte_size)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         tables_summary = VALUES(tables_summary),
         payload_json = VALUES(payload_json),
         byte_size = VALUES(byte_size),
         created_at = CURRENT_TIMESTAMP`,
      [today, JSON.stringify(summary), payload, Buffer.byteLength(payload, 'utf8')]
    );

    // 30-day rolling retention
    const [pruned] = await pool.query(
      'DELETE FROM system_daily_backups WHERE created_at < DATE_SUB(NOW(), INTERVAL 30 DAY)'
    );

    return res.json({
      success: true,
      backup_date: today,
      byte_size: Buffer.byteLength(payload, 'utf8'),
      summary,
      pruned_rows: pruned.affectedRows || 0,
    });
  } catch (error) {
    console.error('[Daily Backup Cron Error]', error);
    return res.status(500).json({ error: 'Gagal menjalankan backup harian otomatis.' });
  }
});

/**
 * BACKUP 1: Full Database JSON Export
 * Hanya untuk admin (atau manager tingkat tinggi)
 */
router.get('/full', authMiddleware, requireRole(['admin']), async (req, res) => {
  const tid = tenantId(req);
  try {
    // Kumpulkan data penting dari database
    const [products] = await pool.query('SELECT * FROM products WHERE tenant_id = ?', [tid]);
    const [transactions] = await pool.query('SELECT * FROM transactions WHERE tenant_id = ? ORDER BY created_at DESC', [tid]);
    const [transactionItems] = await pool.query(`
      SELECT ti.* FROM transaction_items ti 
      JOIN transactions t ON ti.transaction_id = t.id 
      WHERE t.tenant_id = ?`, [tid]);
    const [categories] = await pool.query('SELECT * FROM categories WHERE tenant_id = ?', [tid]);
    
    // Jangan dump password hash milik user
    const [users] = await pool.query('SELECT id, username, role, full_name, is_active FROM users WHERE tenant_id = ?', [tid]);

    const backupData = {
      tenant_id: tid,
      generated_at: new Date().toISOString(),
      data: {
        users,
        categories,
        products,
        transactions,
        transaction_items: transactionItems
      }
    };

    // Jadikan ini file attachment
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="sikasir_backup_full_tenant_${tid}_${Date.now()}.json"`);
    
    res.json(backupData);
  } catch (error) {
    console.error('[Backup Full Error]', error);
    res.status(500).json({ error: 'Gagal membuat backup full' });
  }
});

/**
 * BACKUP 2: Transaksi CSV Export
 * Bisa diakses oleh admin dan manager (kasir tidak boleh)
 */
router.get('/transactions/csv', authMiddleware, requireRole(['admin', 'manager']), async (req, res) => {
  const tid = tenantId(req);
  try {
    const [transactions] = await pool.query(
      `SELECT t.id, t.created_at, t.total_amount, t.paid_amount, t.change_amount, t.payment_method, u.username as cashier_name
       FROM transactions t
       LEFT JOIN users u ON t.cashier_id = u.id
       WHERE t.tenant_id = ?
       ORDER BY t.created_at DESC`,
      [tid]
    );

    // Membuat header CSV
    let csvData = 'ID Transaksi,Tanggal,Kasir,Metode Pembayaran,Total,Dibayar,Kembalian\n';

    // Looping data menjadi CSV row
    transactions.forEach(row => {
      // Membersihkan teks agar tidak merusak koma di CSV
      const dateStr = new Date(row.created_at).toISOString().split('T').join(' ').substring(0, 19);
      const cashier = row.cashier_name || 'Tidak Diketahui';
      
      csvData += `"${row.id}","${dateStr}","${cashier}","${row.payment_method}","${row.total_amount}","${row.paid_amount}","${row.change_amount}"\n`;
    });

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="laporan_transaksi_tenant_${tid}_${Date.now()}.csv"`);
    
    res.send(csvData);
  } catch (error) {
    console.error('[Backup CSV Error]', error);
    res.status(500).json({ error: 'Gagal membuat laporan CSV' });
  }
});

module.exports = router;
