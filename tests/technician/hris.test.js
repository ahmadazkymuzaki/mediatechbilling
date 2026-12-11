const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hris-'));
process.env.DB_PATH = path.join(dir, 'test.db');

const express = require('express');
const ejs = require('ejs');
const { dbRun, dbGet, dbAll } = require('../../services/dbService');
const { lateMinutes, isOvernight, invalidSetting } = require('../../utils/hrisRules');

// 08.20 WIB = 01.20 UTC
const wib = (time) => new Date(`2026-12-11T${time}:00+07:00`);

test('telat dinilai hanya bila jam masuk diisi, dengan toleransi dan jadwal shift', () => {
    assert.strictEqual(lateMinutes(wib('09:00'), { workStart: '', tolerance: 15 }), 0);
    assert.strictEqual(lateMinutes(wib('08:15'), { workStart: '08:00', tolerance: '15' }), 0);
    assert.strictEqual(lateMinutes(wib('08:20'), { workStart: '08:00', tolerance: '15' }), 20);
    assert.strictEqual(lateMinutes(wib('07:30'), { workStart: '08:00', tolerance: 0 }), 0);
    assert.strictEqual(lateMinutes(wib('14:05'), { workStart: '08:00', tolerance: 15, shift: 'Siang' }), 0);
    assert.strictEqual(lateMinutes(wib('00:30'), { workStart: '08:00', tolerance: 15, shift: 'Malam' }), 150);
});

test('shift malam kemarin boleh ditutup, absen pagi yang terlupa tidak', () => {
    const open = (iso) => ({ clock_in: new Date(iso).toISOString(), clock_out: null });
    assert.ok(isOvernight(open('2026-12-10T22:00:00+07:00'), wib('06:00')));
    assert.ok(!isOvernight(open('2026-12-10T08:00:00+07:00'), wib('07:00')));
    assert.ok(!isOvernight(open('2026-12-09T22:00:00+07:00'), wib('06:00')));
});

test('pengaturan yang tidak masuk akal ditolak', () => {
    assert.strictEqual(invalidSetting({ office_latitude: '-7,545', late_penalty: '1' }), 'office_latitude');
    assert.strictEqual(invalidSetting({ max_attendance_radius: '0' }), 'max_attendance_radius');
    assert.strictEqual(invalidSetting({ work_start_time: '8 pagi' }), 'work_start_time');
    assert.strictEqual(invalidSetting({ office_latitude: '-7.545461', work_start_time: '', late_tolerance_minutes: '15' }), null);
});

let server;
let base;
const form = (url, data) => fetch(base + url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data) })
    .then((r) => r.headers.get('location'));

test.before(async () => {
    await dbRun('CREATE TABLE IF NOT EXISTS hris_settings (id INTEGER PRIMARY KEY AUTOINCREMENT, setting_key TEXT UNIQUE, setting_value TEXT, description TEXT)');
    await dbRun('CREATE TABLE IF NOT EXISTS attendances (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, date DATE, clock_in DATETIME, clock_out DATETIME, photo_in VARCHAR, lat_in VARCHAR, lng_in VARCHAR, status VARCHAR)');
    await dbRun('CREATE TABLE IF NOT EXISTS payrolls (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, month INTEGER, year INTEGER, basic_salary DECIMAL, allowance DECIMAL, deduction DECIMAL, net_salary DECIMAL, status VARCHAR)');
    await dbRun('CREATE TABLE IF NOT EXISTS technicians (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, role TEXT, base_salary DECIMAL, is_active INTEGER)');
    await dbRun("INSERT INTO technicians (id, name, phone, role, base_salary, is_active) VALUES (1,'Budi','1','technician',1000000,1)");
    await dbRun("INSERT INTO hris_settings (setting_key, setting_value) VALUES ('late_penalty','10000'), ('office_latitude','-7.5')");
    await dbRun("INSERT INTO attendances (user_id, date, clock_in, status) VALUES (1,'2026-11-02','2026-11-02T01:00:00Z','Telat'), (1,'2026-11-03','2026-11-03T01:00:00Z','Hadir'), (1,'2026-10-01','2026-10-01T01:00:00Z','Hadir')");
    const app = express();
    app.use(express.urlencoded({ extended: true }));
    // halaman asli butuh sidebar; di test cukup lihat data yang dikirim ke view
    app.use((req, res, next) => { res.render = (view, data) => res.json({ view, data }); next(); });
    app.use('/admin/hris', require('../../routes/adminHris'));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}/admin/hris`;
});
test.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await new Promise((r) => setTimeout(r, 1000));
});

test('pengaturan: bawaan tidak menimpa, nilai salah tidak disimpan', async () => {
    const page = await (await fetch(`${base}/settings`)).json();
    const values = Object.fromEntries(page.data.settings.map((s) => [s.setting_key, s.setting_value]));
    assert.strictEqual(values.office_latitude, '-7.5');
    assert.strictEqual(values.work_start_time, '');
    assert.match(await form('/settings', { 'settings[office_latitude]': 'salah' }), /invalid=office_latitude/);
    assert.match(await form('/settings', { 'settings[work_start_time]': '08:00' }), /saved=1/);
    assert.strictEqual((await dbGet("SELECT setting_value v FROM hris_settings WHERE setting_key='work_start_time'")).v, '08:00');
});

test('gaji: denda telat dipotong sekali, duplikat dan angka salah ditolak', async () => {
    const input = { user_id: 1, month: 11, year: 2026, allowance: 50000, deduction: 0 };
    assert.match(await form('/payrolls/generate', input), /result=ok/);
    assert.match(await form('/payrolls/generate', input), /result=exists/);
    assert.match(await form('/payrolls/generate', { ...input, month: 13 }), /result=invalid/);
    assert.match(await form('/payrolls/generate', { ...input, month: 10, deduction: 5000000 }), /result=negative/);
    const rows = await dbAll('SELECT * FROM payrolls');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].net_salary, 1000000 + 50000 - 10000);
});

test('absensi: rekap per bulan', async () => {
    const page = await (await fetch(`${base}/attendances?month=2026-11`)).json();
    assert.strictEqual(page.data.attendances.length, 2);
    assert.deepStrictEqual(page.data.recap, [{ name: 'Budi', total: 2, late: 1, open: 2 }]);
    assert.strictEqual((await (await fetch(`${base}/attendances?month=all`)).json()).data.attendances.length, 3);
});
