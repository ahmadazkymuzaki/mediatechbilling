/* Halaman Autentikasi CWMP (admin): mode per cakupan, kredensial terverifikasi, dan apa yang dikirim ONU. */
window.CwmpAuth = ui => {
    'use strict';
    const { h, api, run, toast, btn, card, table, td, field, formDialog, confirmBox, badge, emptyState, reload, when } = ui;
    const SCOPE = { default: 'Bawaan (semua)', vendor: 'Vendor', model: 'Model', device: 'Perangkat' };
    const MODE = { terbuka: ['', 'Terbuka'], amati: ['blue', 'Amati'], wajib: ['ok', 'Wajib'] };
    const RESULT = { berhasil: 'ok', cocok: 'ok', gagal: 'bad', 'tidak cocok': 'bad', 'diblokir sementara': 'bad', 'tanpa kredensial': 'warn' };
    const select = (options, value) => h('select', null, options.map(([v, t]) => h('option', { value: v, selected: v === value }, t)));
    const send = (path, body) => api(path, { method: 'POST', body });
    const done = (close, text) => { close(); toast(text); reload(); };

    function scopeFields(preset = {}) {
        const scope = select(Object.entries(SCOPE), preset.scope || 'device');
        const key = h('input', { value: preset.key || '', maxlength: 100, autocapitalize: 'none' });
        return { scope, key, fields: [field('Cakupan', scope), field('Serial / Product Class / Manufacturer', key, 'Kosongkan untuk cakupan Bawaan.')] };
    }

    function ruleForm(preset) {
        const s = scopeFields(preset), mode = select(Object.entries(MODE).map(([v, m]) => [v, m[1]]), (preset && preset.mode) || 'amati');
        formDialog('Mode autentikasi', [...s.fields, field('Mode', mode, 'Wajib hanya bisa dipilih bila perangkat dalam cakupan sudah punya kredensial terverifikasi.')],
            'Simpan', async close => { await send('/cwmp/rules', { scope: s.scope.value, key: s.key.value, mode: mode.value }); done(close, 'Mode disimpan.'); });
    }

    function credForm(preset, testing) {
        const s = scopeFields(preset);
        const user = h('input', { value: (preset && preset.username) || '', required: true, maxlength: 128, autocapitalize: 'none' });
        const pass = h('input', { type: 'password', required: true, maxlength: 256, autocomplete: 'new-password' });
        formDialog(testing ? 'Uji kredensial' : 'Kredensial terverifikasi', [...s.fields, field('Username ONU → ACS', user), field('Password', pass, testing ? 'Tidak disimpan.' : 'Disimpan sebagai hash, tidak bisa ditampilkan lagi.')],
            testing ? 'Uji' : 'Simpan', async close => {
                const body = { scope: s.scope.value, key: s.key.value, username: user.value, password: pass.value };
                if (!testing) { await send('/cwmp/creds', body); return done(close, 'Kredensial disimpan.'); }
                const r = await send('/cwmp/test', body);
                close();
                toast(r.ok ? 'Cocok dengan kredensial tersimpan.' : 'Tidak cocok.', r.ok ? undefined : 'bad');
            });
    }

    const act = (title, text, label, path, body, message) => run(async () => {
        if (!await confirmBox(title, text, label)) return;
        await send(path, body); toast(message); reload();
    });

    async function page(put) {
        const r = await api('/cwmp');
        const alive = r.gateAt && Date.now() - new Date(r.gateAt).getTime() < 2 * 60 * 1000;
        const name = x => x.scope === 'default' ? '-' : x.label || x.key;
        put(
            alive ? null : h('p', { class: 'callout bad banner' }, 'Gerbang CWMP tidak terdeteksi. Aturan di halaman ini baru berlaku bila modem terhubung lewat cwmp-gate.js.'),
            h('p', { class: 'hint' }, 'Tanpa aturan, semua ONU diterima tanpa autentikasi seperti sebelumnya. Mulai dari mode Amati pada satu modem uji. Kredensial di ONU tidak pernah diubah otomatis.'),
            h('div', { class: 'toolbar end' }, btn('Uji kredensial', () => credForm(null, true), { kind: 'sm', ic: 'check' }),
                btn('Tambah kredensial', () => credForm(), { kind: 'sm', ic: 'plus' }), btn('Atur mode', () => ruleForm(), { kind: 'primary', ic: 'plus' })),
            card('Mode', r.rules.length ? table(['Cakupan', 'Berlaku untuk', 'Mode', 'Aksi'], r.rules.map(x => h('tr', null,
                td('Cakupan', SCOPE[x.scope]), td('Berlaku untuk', name(x)), td('Mode', badge(MODE[x.mode][0], MODE[x.mode][1])),
                td('Aksi', h('div', { class: 'acts' }, btn('Ubah', () => ruleForm(x), { kind: 'sm', ic: 'edit' }),
                    btn('Hapus', act('Hapus aturan', 'Cakupan ini kembali mengikuti aturan yang lebih umum.', 'Hapus', '/cwmp/rules/delete', { scope: x.scope, key: x.key }, 'Aturan dihapus.'), { kind: 'sm danger', ic: 'trash' })))))) : emptyState('list', 'Belum ada aturan', 'Semua perangkat dalam mode Terbuka.')),
            card('Kredensial terverifikasi', r.creds.length ? table(['Cakupan', 'Berlaku untuk', 'Username', 'Sumber', 'Aksi'], r.creds.map(x => h('tr', null,
                td('Cakupan', SCOPE[x.scope]), td('Berlaku untuk', name(x)), td('Username', x.username), td('Sumber', x.source),
                td('Aksi', btn('Hapus', act('Hapus kredensial', `Kredensial ${x.username} akan dihapus dari panel. ONU tidak diubah.`, 'Hapus', '/cwmp/creds/delete', { scope: x.scope, key: x.key }, 'Kredensial dihapus.'), { kind: 'sm danger', ic: 'trash' }))))) : emptyState('list', 'Belum ada kredensial', 'Yang belum diketahui tetap Unknown.')),
            card('Yang dikirim ONU', r.seen.length ? table(['Serial', 'Model', 'Autentikasi', 'Username', 'Hasil', 'Waktu', 'Aksi'], r.seen.map(x => h('tr', null,
                td('Serial', h('span', { class: 'mono' }, x.sn)), td('Model', x.model || '-'), td('Autentikasi', x.auth === 'none' ? 'Tidak dikirim' : x.auth), td('Username', x.username || 'Unknown'),
                td('Hasil', badge(RESULT[x.result] || '', x.result)), td('Waktu', when(x.at)),
                td('Aksi', x.candidate ? btn('Setujui', act('Setujui kredensial', `Kredensial yang dikirim ${x.sn} (username ${x.username}) dijadikan kredensial terverifikasi perangkat ini. Pastikan perangkatnya memang milik Anda.`, 'Setujui', '/cwmp/approve', { sn: x.sn }, 'Kredensial disetujui.'), { kind: 'sm', ic: 'check' }) : '-')))) : emptyState('clock', 'Belum ada catatan', 'Terisi setelah ONU terhubung dalam mode Amati atau Wajib.')),
            card('Log autentikasi', r.events.length ? table(['Waktu', 'Serial', 'IP', 'Mode', 'Username', 'Hasil'], r.events.map(x => h('tr', null,
                td('Waktu', when(x.at)), td('Serial', h('span', { class: 'mono' }, x.sn)), td('IP', x.ip || '-'), td('Mode', x.mode), td('Username', x.username || '-'), td('Hasil', badge(RESULT[x.result] || '', x.result))))) : emptyState('history', 'Belum ada kejadian', 'Password tidak pernah dicatat.')));
    }
    return { page };
};
