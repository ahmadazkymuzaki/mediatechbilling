const { localDate } = require('../utils/billingPeriod');
const dbService = require('./dbService');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');

/**
 * Service for analyzing customer payment habits and credit scoring.
 */
class FinanceAnalyticsService {
    /**
     * Get habit analytics for all customers.
     * @returns {Promise<Array>} List of customers with their payment habit data
     */
    async getCustomerHabits() {
        const sql = `
            SELECT 
                c.id as customer_id,
                c.name,
                c.username,
                c.phone,
                AVG(CASE 
                    WHEN i.status = 'paid' AND i.payment_date IS NOT NULL 
                    THEN julianday(i.payment_date) - julianday(i.due_date)
                    ELSE NULL 
                END) as avg_delay_days,
                SUM(CASE 
                    WHEN i.status = 'unpaid' AND julianday('now', '+7 hours') > julianday(i.due_date)
                    THEN i.amount 
                    ELSE 0 
                END) as total_arrears,
                MAX(CASE 
                    WHEN i.status = 'unpaid' AND julianday('now', '+7 hours') - julianday(i.due_date) > 30
                    THEN 1
                    ELSE 0
                END) as has_long_arrears
            FROM customers c
            LEFT JOIN invoices i ON c.id = i.customer_id
            GROUP BY c.id, c.name, c.username
        `;

        const rows = await dbService.dbAll(sql);
        
        return rows.map(row => {
            const avgDelay = row.avg_delay_days !== null ? Math.round(row.avg_delay_days * 100) / 100 : 0;
            const arrears = row.total_arrears || 0;
            const hasLongArrears = row.has_long_arrears === 1;

            let habitCategory = 'Sangat Baik';
            let habitColor = 'green';
            let habitBadge = '🟢';

            if (avgDelay > 7 || hasLongArrears) {
                habitCategory = 'Bermasalah';
                habitColor = 'red';
                habitBadge = '🔴';
            } else if (avgDelay > 0) {
                habitCategory = 'Kurang Disiplin';
                habitColor = 'yellow';
                habitBadge = '🟡';
            }

            return {
                ...row,
                avg_delay_days: avgDelay,
                total_arrears: arrears,
                category: habitCategory,
                color: habitColor,
                badge: habitBadge
            };
        });
    }

    /**
     * Get detailed habit analytics for a single customer.
     * @param {number} customerId 
     */
    async getCustomerHabitByDetail(customerId) {
        const habits = await this.getCustomerHabits();
        const customerHabit = habits.find(h => h.customer_id == customerId);
        
        if (!customerHabit) return null;

        const historySql = `
            SELECT 
                invoice_number,
                amount,
                due_date,
                payment_date,
                status,
                CASE 
                    WHEN status = 'paid' AND payment_date IS NOT NULL 
                    THEN CAST(julianday(payment_date) - julianday(due_date) AS INTEGER)
                    WHEN status = 'unpaid' AND julianday('now', '+7 hours') > julianday(i.due_date)
                    THEN CAST(julianday('now', '+7 hours') - julianday(i.due_date) AS INTEGER)
                    ELSE 0
                END as delay_days
            FROM invoices i
            WHERE i.customer_id = ?
            ORDER BY i.due_date DESC
        `;
        
        const history = await dbService.dbAll(historySql, [customerId]);
        
        return {
            ...customerHabit,
            history
        };
    }

    /**
     * Generate Excel report for customer habits.
     * @param {Array} data - The analytic data
     * @returns {Promise<ExcelJS.Workbook>}
     */
    async generateExcel(data) {
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Payment habits');

        worksheet.columns = [
            { header: 'Nama Pelanggan', key: 'name', width: 25 },
            { header: 'Username', key: 'username', width: 20 },
            { header: 'Kategori', key: 'category', width: 15 },
            { header: 'Rata-rata Telat (Hari)', key: 'avg_delay_days', width: 20 },
            { header: 'Total Tunggakan', key: 'total_arrears', width: 20 },
        ];

        // Format header
        worksheet.getRow(1).font = { bold: true };
        worksheet.getRow(1).alignment = { vertical: 'middle', horizontal: 'center' };

        data.forEach(item => {
            worksheet.addRow({
                name: item.name,
                username: item.username,
                category: `${item.badge} ${item.category}`,
                avg_delay_days: item.avg_delay_days,
                total_arrears: item.total_arrears
            });
        });

        // Add some basic styling to category column based on values
        worksheet.eachRow((row, rowNumber) => {
            if (rowNumber > 1) {
                const categoryCell = row.getCell('category');
                const val = categoryCell.value || '';
                if (val.includes('Bermasalah')) {
                    categoryCell.font = { color: { argb: 'FFFF0000' }, bold: true };
                } else if (val.includes('Sangat Baik')) {
                    categoryCell.font = { color: { argb: 'FF00B050' }, bold: true };
                }
            }
        });

        return workbook;
    }

    /**
     * Generate PDF report for customer habits.
     * @param {Array} data - The analytic data
     * @param {Object} stream - Response stream or file stream
     */
    async generatePDF(data, stream) {
        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        doc.pipe(stream);

        // Header
        doc.fontSize(18).font('Helvetica-Bold').text('Laporan Audit Pembayaran MediaTech Digital', { align: 'center' });
        doc.fontSize(10).font('Helvetica').text(`Dicetak pada: ${new Date().toLocaleString('id-ID')}`, { align: 'center' });
        doc.moveDown(2);

        // Table Header
        const tableTop = doc.y;
        const col1 = 50;
        const col2 = 180;
        const col3 = 280;
        const col4 = 380;
        const col5 = 480;

        doc.fontSize(10).font('Helvetica-Bold');
        doc.text('Nama Pelanggan', col1, tableTop);
        doc.text('Kategori', col2, tableTop);
        doc.text('Rata-rata Telat', col3, tableTop);
        doc.text('Tunggakan', col4, tableTop);
        doc.text('Skor', col5, tableTop);

        doc.moveTo(50, tableTop + 15).lineTo(550, tableTop + 15).stroke();

        let y = tableTop + 25;
        doc.font('Helvetica');

        data.forEach(item => {
            // Check for page break
            if (y > 750) {
                doc.addPage();
                y = 50;
                // Redraw headers on new page
                doc.fontSize(10).font('Helvetica-Bold');
                doc.text('Nama Pelanggan', col1, y);
                doc.text('Kategori', col2, y);
                doc.text('Rata-rata Telat', col3, y);
                doc.text('Tunggakan', col4, y);
                doc.text('Skor', col5, y);
                doc.moveTo(50, y + 15).lineTo(550, y + 15).stroke();
                y += 25;
                doc.font('Helvetica');
            }

            doc.text(item.name || '-', col1, y, { width: 120 });
            
            // Category with color mapping
            if (item.color === 'red') doc.fillColor('red');
            else if (item.color === 'green') doc.fillColor('green');
            else doc.fillColor('orange');
            
            doc.text(item.category || '-', col2, y);
            doc.fillColor('black'); // Reset to black

            doc.text(`${item.avg_delay_days || 0} hari`, col3, y);
            doc.text(`Rp ${(item.total_arrears || 0).toLocaleString('id-ID')}`, col4, y);
            doc.text(item.badge || '-', col5, y);

            y += 20;
        });

        doc.end();
    }
    /**
     * Get dashboard analytics for charts.
     */
    async getDashboardAnalytics() {
        const now = new Date();
        
        // 1. Query MRR (6 Months)
        const mrrSql = `
            WITH RECURSIVE months(date) AS (
                SELECT date('now', '+7 hours', 'start of month', '-5 months')
                UNION ALL
                SELECT date(date, '+1 month') FROM months WHERE date < date('now', '+7 hours', 'start of month')
            )
            SELECT 
                strftime('%Y-%m', m.date) as month_val,
                COALESCE(SUM(i.amount_paid), 0) as total_revenue
            FROM months m
            LEFT JOIN invoices i ON strftime('%Y-%m', i.payment_date) = strftime('%Y-%m', m.date) 
                                AND (LOWER(i.status) = 'paid' OR LOWER(i.status) = 'partial')
            GROUP BY month_val
            ORDER BY month_val ASC
        `;
        
        const mrrRows = await dbService.dbAll(mrrSql);
        const mrrData = {
            labels: mrrRows.map(row => {
                const [year, month] = row.month_val.split('-');
                const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
                return monthNames[parseInt(month) - 1];
            }),
            values: mrrRows.map(row => row.total_revenue)
        };

        // 2. Query Payment Status Ratio (Current Month)
        const currentMonthStr = localDate(now).slice(0, 7);
        const statusSql = `
            SELECT 
                status,
                CASE 
                    WHEN LOWER(status) = 'unpaid' AND date(due_date) < date('now', '+7 hours') THEN 'Overdue'
                    ELSE status
                END as derived_status,
                COUNT(*) as count
            FROM invoices
            WHERE strftime('%Y-%m', due_date) = ?
            GROUP BY derived_status
        `;
        
        const statusRows = await dbService.dbAll(statusSql, [currentMonthStr]);
        const statusData = {
            labels: ['Lunas', 'Partial', 'Belum Lunas', 'Nunggak'],
            values: [0, 0, 0, 0]
        };

        statusRows.forEach(row => {
            const s = (row.derived_status || '').toLowerCase();
            if (s === 'paid') statusData.values[0] += row.count;
            else if (s === 'partial') statusData.values[1] += row.count;
            else if (s === 'unpaid') statusData.values[2] += row.count;
            else if (s === 'overdue') statusData.values[3] += row.count;
        });

        return { mrr: mrrData, statusRatio: statusData };
    }

    /**
     * Get aggregated business metrics for AI analysis.
     */
    async getBusinessMetrics() {
        const now = new Date();
        const firstDayOfMonth = localDate(new Date(now.getFullYear(), now.getMonth(), 1));
        const lastDayOfMonth = localDate(new Date(now.getFullYear(), now.getMonth() + 1, 0));
        const currentMonthStr = localDate(now).slice(0, 7);

        // 1. Customer Stats
        const customerStats = await dbService.dbGet(`
            SELECT 
                COUNT(*) as total,
                SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active,
                SUM(CASE WHEN status != 'active' THEN 1 ELSE 0 END) as inactive
            FROM customers
        `);

        // 2. Revenue (Paid This Month)
        const revenueStats = await dbService.dbGet(`
            SELECT 
                COALESCE(SUM(amount), 0) as total_paid,
                COUNT(*) as count
            FROM invoices 
            WHERE status = 'paid' 
            AND strftime('%Y-%m', payment_date) = ?
        `, [currentMonthStr]);

        // 3. Unpaid Invoices (Arrears)
        const unpaidStats = await dbService.dbGet(`
            SELECT 
                COALESCE(SUM(amount - COALESCE(amount_paid, 0)), 0) as total_unpaid,
                COUNT(*) as count,
                SUM(CASE WHEN date(due_date) < date('now', '+7 hours') THEN 1 ELSE 0 END) as overdue_count
            FROM invoices 
            WHERE status != 'paid' AND status != 'void'
        `);

        // 4. Complaints (Trouble Reports from JSON)
        let complaintsCount = 0;
        try {
            const troubleReportPath = path.join(__dirname, '../logs/trouble_reports.json');
            if (fs.existsSync(troubleReportPath)) {
                const data = JSON.parse(fs.readFileSync(troubleReportPath, 'utf8'));
                // Count reports from this month
                complaintsCount = data.filter(r => r.createdAt && r.createdAt.startsWith(currentMonthStr)).length;
            }
        } catch (err) {
            console.error('[FINANCE-ANALYTICS] Failed to read trouble reports:', err.message);
        }

        // 5. Offline Routers (From MikroTik)
        let offlineRoutersCount = 0;
        try {
            const mikrotik = require('../config/mikrotik');
            const inactiveUsers = await mikrotik.getInactivePPPoEUsers();
            if (inactiveUsers && inactiveUsers.success) {
                offlineRoutersCount = inactiveUsers.totalInactive || 0;
            }
        } catch (err) {
            console.error('[FINANCE-ANALYTICS] Failed to get offline routers:', err.message);
        }

        return {
            month: now.toLocaleString('id-ID', { month: 'long', year: 'numeric' }),
            customers: {
                total: customerStats.total || 0,
                active: customerStats.active || 0,
                inactive: customerStats.inactive || 0
            },
            revenue: {
                total_paid: revenueStats.total_paid || 0,
                invoice_count: revenueStats.count || 0
            },
            arrears: {
                total_unpaid: unpaidStats.total_unpaid || 0,
                invoice_count: unpaidStats.count || 0,
                overdue_count: unpaidStats.overdue_count || 0
            },
            operations: {
                complaints_this_month: complaintsCount,
                offline_routers_now: offlineRoutersCount
            }
        };
    }
}

module.exports = new FinanceAnalyticsService();
