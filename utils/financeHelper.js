const dbService = require('../services/dbService');

/**
 * Fungsi helper untuk urusan finansial.
 * Karena telah dipastikan ada pemisahan antara tabel invoices (tagihan utuh) 
 * dan tabel payments (uang reel masuk), perhitungan pendapatan diambil dari tabel payments.
 * Pengeluaran diambil dari tabel expenses (biaya operasional).
 */

/**
 * Menghitung Laba Bersih (Net Profit) bulanan setelah dikurangi biaya operasional
 * 
 * @param {number|string} year - Tahun (contoh: 2024)
 * @param {number|string} month - Bulan (1-12)
 * @returns {Promise<Object>} Object berisi total pendapatan, pengeluaran, dan laba bersih
 */
const calculateMonthlyNetProfit = async (year, month) => {
    try {
        // Format YYYY-MM
        const paddedMonth = month.toString().padStart(2, '0');
        const yearMonth = `${year}-${paddedMonth}`;
        
        // 1. Total Pendapatan Riil = Jumlah 'amount' dari 'payments' di bulan tersebut
        // Menggunakan strftime SQLite pada kolom payment_date (DATETIME)
        const incomeQuery = `
            SELECT SUM(amount) as total_income 
            FROM payments 
            WHERE strftime('%Y-%m', payment_date) = ?
        `;
        
        // 2. Total Biaya Operasional = Jumlah 'amount' dari 'expenses' di bulan tersebut
        // Menggunakan strftime SQLite pada kolom expense_date (DATE)
        const expenseQuery = `
            SELECT SUM(amount) as total_expense 
            FROM expenses 
            WHERE strftime('%Y-%m', expense_date) = ?
        `;
        
        // Menjalankan query paralel agar lebih efisien
        const [incomeResult, expenseResult] = await Promise.all([
            dbService.dbGet(incomeQuery, [yearMonth]),
            dbService.dbGet(expenseQuery, [yearMonth])
        ]);
        
        // Extract nilai (default ke 0 jika kosong/null)
        const totalIncome = incomeResult?.total_income || 0;
        const totalExpense = expenseResult?.total_expense || 0;
        
        // Laba Bersih = Pendapatan Riil - Pengeluaran Operasional
        const netProfit = totalIncome - totalExpense;
        
        return {
            success: true,
            period: yearMonth,
            year: parseInt(year),
            month: parseInt(month),
            summary: {
                totalIncome: totalIncome,
                totalOperationalCost: totalExpense,
                netProfit: netProfit
            }
        };
    } catch (error) {
        console.error(`[FINANCE_HELPER] Error calculating net profit for ${year}-${month}:`, error);
        throw error;
    }
};

module.exports = {
    calculateMonthlyNetProfit
};
