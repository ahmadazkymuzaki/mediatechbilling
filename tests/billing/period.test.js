process.env.TZ = 'Asia/Jakarta'; // server produksi memakai WIB
const test = require('node:test');
const assert = require('node:assert');

const stub = (rel, exports) => { const file = require.resolve(rel); require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
const invoices = [];
let customers = [];
stub('../../config/billing', {
    getCustomers: async () => customers,
    getPackageById: async () => ({ price: 100000, tax_rate: 0 }),
    getInvoicesByCustomerAndDueDateRange: async (username, from, to) => invoices.filter((i) => i.username === username && i.due_date >= from && i.due_date <= to),
    calculatePriceWithTax: (price) => price,
    getCustomerArrears: async () => 0,
    createInvoice: async (data) => { const row = { ...data, id: invoices.length + 1, username: customers.find((c) => c.id === data.customer_id).username }; invoices.push(row); return row; },
    getCustomerById: async () => ({ wallet_balance: 0 }),
});
stub('../../config/whatsapp-notifications', { sendInvoiceCreatedNotification: async () => {} });

const { billingPeriod } = require('../../utils/billingPeriod');
const scheduler = require('../../config/scheduler');

test('jatuh tempo sama dengan tanggal tagihan di WIB', () => {
    assert.strictEqual(billingPeriod(2026, 11, 10).dueDate, '2026-12-10');
    assert.strictEqual(billingPeriod(2026, 11, 1).dueDate, '2026-12-01');
    assert.strictEqual(billingPeriod(2026, 11, 31).dueDate, '2026-12-28');
    assert.deepStrictEqual([billingPeriod(2027, 0, 5).start, billingPeriod(2027, 0, 5).end, billingPeriod(2027, 0, 5).legacyDate], ['2027-01-01', '2027-01-31', '2026-12-31']);
});

test('pembuatan otomatis: tanggal benar, tidak dobel, termasuk tagihan lama tanggal 1', async () => {
    customers = [
        { id: 1, username: 'satu', status: 'active', package_id: 1, billing_day: 1 },
        { id: 2, username: 'sepuluh', status: 'active', package_id: 1, billing_day: 10 },
        { id: 3, username: 'lama', status: 'active', package_id: 1, billing_day: 1 },
    ];
    // Dibuat dengan cara lama: tagihan Desember bertanggal 30 November.
    invoices.push({ id: 99, customer_id: 3, username: 'lama', due_date: '2026-11-30', notes: billingPeriod(2026, 11, 1).note });

    const december = new Date(2026, 11, 1, 3, 0);
    assert.strictEqual(await scheduler.generateMonthlyInvoices(december), 2);
    assert.deepStrictEqual(invoices.slice(1).map((i) => [i.username, i.due_date]), [['satu', '2026-12-01'], ['sepuluh', '2026-12-10']]);
    assert.strictEqual(await scheduler.generateMonthlyInvoices(december), 0);
    // Januari tetap terbit untuk semuanya.
    assert.strictEqual(await scheduler.generateMonthlyInvoices(new Date(2027, 0, 1, 3, 0)), 3);
});
