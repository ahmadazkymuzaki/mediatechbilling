const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');
const logger = require('../config/logger');

class PdfReportService {
    async generateMonthlyFinancePDF(data, outputPath) {
        return new Promise((resolve, reject) => {
            try {
                const doc = new PDFDocument({ margin: 50 });
                const writeStream = fs.createWriteStream(outputPath);

                doc.pipe(writeStream);

                // Header
                doc.fontSize(20).text('LAPORAN KEUANGAN BULAN INI', { align: 'center' });
                doc.fontSize(12).text(`Dicetak pada: ${new Date().toLocaleString('id-ID')}`, { align: 'center' });
                doc.moveDown();

                // Summary Table
                const totalIncome = data.reduce((sum, item) => item.type === 'Income' ? sum + item.amount : sum, 0);
                const totalExpense = data.reduce((sum, item) => item.type === 'Expense' ? sum + item.amount : sum, 0);
                const netProfit = totalIncome - totalExpense;

                doc.fontSize(14).text('Ringkasan:', { underline: true });
                doc.fontSize(12).text(`Total Pemasukan: Rp ${totalIncome.toLocaleString('id-ID')}`);
                doc.fontSize(12).text(`Total Pengeluaran: Rp ${totalExpense.toLocaleString('id-ID')}`);
                doc.fontSize(12).text(`Saldo Bersih: Rp ${netProfit.toLocaleString('id-ID')}`);
                doc.moveDown();

                // Transaction Table Header
                doc.fontSize(14).text('Detail Transaksi:', { underline: true });
                doc.moveDown(0.5);

                const tableTop = doc.y;
                const col1 = 50;
                const col2 = 150;
                const col3 = 250;
                const col4 = 450;

                doc.fontSize(10).font('Helvetica-Bold');
                doc.text('Tanggal', col1, tableTop);
                doc.text('Tipe', col2, tableTop);
                doc.text('Keterangan', col3, tableTop);
                doc.text('Nominal', col4, tableTop);

                doc.moveTo(50, tableTop + 15).lineTo(550, tableTop + 15).stroke();

                let y = tableTop + 25;
                doc.font('Helvetica');

                data.forEach(item => {
                    const dateStr = new Date(item.date).toLocaleDateString('id-ID');
                    const amountStr = `Rp ${item.amount.toLocaleString('id-ID')}`;
                    
                    doc.text(dateStr, col1, y);
                    doc.text(item.type === 'Income' ? 'Pemasukan' : 'Pengeluaran', col2, y);
                    doc.text(item.description || item.category || '-', col3, y, { width: 190 });
                    doc.text(amountStr, col4, y);

                    y += 20;

                    if (y > 700) {
                        doc.addPage();
                        y = 50;
                    }
                });

                doc.end();

                writeStream.on('finish', () => {
                    resolve(outputPath);
                });

                writeStream.on('error', (err) => {
                    reject(err);
                });

            } catch (error) {
                logger.error('Error generating PDF report', error);
                reject(error);
            }
        });
    }

    async generateInvoicePDF(invoice, outputPath) {
        return new Promise((resolve, reject) => {
            try {
                const doc = new PDFDocument({ margin: 50 });
                const writeStream = fs.createWriteStream(outputPath);
                const { getSetting } = require('../config/settingsManager');
                const companyName = getSetting('company_header', 'ISP MONITOR');

                doc.pipe(writeStream);

                // Logo/Header
                doc.fontSize(25).text(companyName, { align: 'right' });
                doc.fontSize(10).text(getSetting('company_slogan', ''), { align: 'right' });
                doc.moveDown();

                doc.fontSize(20).text('INVOICE', { underline: true });
                doc.fontSize(10).text(`Nomor: #${invoice.invoice_number}`);
                doc.text(`Tanggal: ${new Date(invoice.created_at).toLocaleDateString('id-ID')}`);
                doc.text(`Jatuh Tempo: ${new Date(invoice.due_date).toLocaleDateString('id-ID')}`);
                doc.moveDown();

                // Billing Info
                const customerName = invoice.customer_name || invoice.non_customer_name || 'Pelanggan Umum';
                doc.fontSize(12).font('Helvetica-Bold').text('Tagihan Untuk:');
                doc.font('Helvetica').text(customerName);
                if (invoice.customer_phone) doc.text(invoice.customer_phone);
                doc.moveDown();

                // Items Table
                const tableTop = doc.y;
                const colDesc = 50;
                const colQty = 350;
                const colPrice = 400;
                const colTotal = 480;

                doc.fontSize(10).font('Helvetica-Bold');
                doc.text('Deskripsi', colDesc, tableTop);
                doc.text('Qty', colQty, tableTop);
                doc.text('Harga', colPrice, tableTop);
                doc.text('Total', colTotal, tableTop);

                doc.moveTo(50, tableTop + 15).lineTo(550, tableTop + 15).stroke();

                let y = tableTop + 25;
                doc.font('Helvetica');

                const items = Array.isArray(invoice.items) ? invoice.items : [];
                
                if (items.length > 0) {
                    items.forEach(item => {
                        doc.text(item.description, colDesc, y, { width: 290 });
                        doc.text(item.quantity.toString(), colQty, y);
                        doc.text(Math.round(item.price).toLocaleString('id-ID'), colPrice, y);
                        doc.text(Math.round(item.total).toLocaleString('id-ID'), colTotal, y);
                        y += 20;
                    });
                } else {
                    doc.text(invoice.package_name || 'Layanan Internet', colDesc, y);
                    doc.text('1', colQty, y);
                    doc.text(Math.round(invoice.amount).toLocaleString('id-ID'), colPrice, y);
                    doc.text(Math.round(invoice.amount).toLocaleString('id-ID'), colTotal, y);
                    y += 20;
                }

                doc.moveTo(50, y).lineTo(550, y).stroke();
                y += 10;

                // Grand Total
                doc.fontSize(12).font('Helvetica-Bold');
                doc.text('GRAND TOTAL:', colPrice - 30, y);
                doc.text(`Rp ${Math.round(invoice.amount).toLocaleString('id-ID')}`, colTotal, y);

                // Footer
                doc.moveDown(4);
                doc.fontSize(10).font('Helvetica').text(getSetting('invoice_notes', 'Terima kasih telah berlangganan.'), { align: 'center' });

                doc.end();

                writeStream.on('finish', () => resolve(outputPath));
                writeStream.on('error', (err) => reject(err));

            } catch (error) {
                logger.error('Error generating Invoice PDF', error);
                reject(error);
            }
        });
    }
}

module.exports = new PdfReportService();
