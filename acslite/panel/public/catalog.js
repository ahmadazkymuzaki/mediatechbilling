/* Katalog multi-vendor: Kategori Modem, Model Perangkat, Parameter Perangkat, dan tab detail perangkat. */
window.Catalog = ui => {
    'use strict';
    const { h, api, run, toast, btn, iconBtn, card, table, td, field, check, formDialog, dialog, confirmBox, badge, emptyState, kv, can, reload, show } = ui;
    const STATUS = { supported: ['ok', 'Didukung'], unsupported: ['', 'Not Supported'], unknown: ['warn', 'Belum diketahui'], error: ['bad', 'Error'] };
    const LEVEL = { global: 'Global', vendor: 'Vendor', model: 'Model' };
    const statusBadge = s => badge(STATUS[s][0], STATUS[s][1]);
    const accessBadge = a => badge(a === 'rw' ? 'blue' : '', a === 'rw' ? 'Baca/tulis' : 'Baca saja');
    const select = (options, value, attrs = {}) => h('select', attrs, options.map(([v, t]) => h('option', { value: v, selected: v === value }, t)));
    const entries = o => Object.entries(o);
    const device = sn => '/devices/' + encodeURIComponent(sn);

    /* ---------- kategori modem ---------- */
    async function pageVendors(put) {
        const r = await api('/catalog');
        const edit = v => {
            const name = h('input', { value: v ? v.name : '', required: true, minlength: 2, maxlength: 40 });
            const match = h('input', { value: v ? v.match.join(', ') : '', maxlength: 200, autocapitalize: 'none' });
            formDialog(v ? 'Ubah kategori' : 'Kategori baru', [field('Nama vendor', name),
                field('Kata pengenal (pisahkan koma)', match, 'Dicocokkan dengan Manufacturer yang dilaporkan modem (sebagian teks), atau OUI 6 digit.')],
            'Simpan', async close => {
                await api('/vendors' + (v ? '/' + v.id : ''), { method: v ? 'PUT' : 'POST', body: { name: name.value, match: match.value } });
                close(); toast('Kategori disimpan.'); reload();
            });
        };
        const remove = v => run(async () => {
            if (!await confirmBox('Hapus kategori', `Kategori "${v.name}" akan dihapus.`, 'Hapus')) return;
            await api('/vendors/' + v.id, { method: 'DELETE' }); toast('Kategori dihapus.'); reload();
        });
        put(can('admin') ? h('div', { class: 'toolbar end' }, btn('Kategori baru', () => edit(), { kind: 'primary', ic: 'plus' })) : null,
            card('', table(['Vendor', 'Kata pengenal', 'Model', ...(can('admin') ? ['Aksi'] : [])], r.vendors.map(v => h('tr', null,
                td('Vendor', h('b', null, v.name), v.builtin ? h('small', null, 'Bawaan, untuk perangkat yang belum dikenali') : null),
                td('Pengenal', v.match.join(', ') || h('span', { class: 'mut' }, '-')),
                td('Model', v.models),
                can('admin') ? td('Aksi', v.builtin ? h('span', { class: 'mut' }, '-') : h('div', { class: 'acts' }, btn('Ubah', () => edit(v), { kind: 'sm', ic: 'edit' }), btn('Hapus', remove(v), { kind: 'sm danger', ic: 'trash' }))) : null)))));
    }

    /* ---------- model perangkat ---------- */
    async function pageModels(put) {
        const r = await api('/catalog');
        const edit = (m, from) => {
            const v = m || from || {};
            const vendor = select(r.vendors.map(x => [x.id, x.name]), v.vendorId || 'generic');
            const input = (value, extra = {}) => h('input', { value: value || '', maxlength: 80, autocapitalize: 'none', ...extra });
            const pc = input(v.productClass, { required: true }), name = input(m ? m.modelName : v.productClass);
            const hw = input(m ? m.hardware : ''), sw = input(m ? m.software : ''), oui = input(v.oui, { maxlength: 6, pattern: '[0-9A-Fa-f]{6}' });
            const desc = input(m ? m.description : '', { maxlength: 300 });
            const support = select(entries(r.support), m ? m.support : 'untested');
            formDialog(m ? 'Ubah model' : 'Model baru', [field('Vendor', vendor), field('Product Class', pc, 'Harus sama dengan yang dilaporkan modem.'), field('Nama model', name),
                field('Versi hardware', hw, from ? `Terdeteksi: ${from.hardware || '-'}. Kosong = semua versi.` : 'Kosong = semua versi.'),
                field('Versi firmware', sw, from ? `Terdeteksi: ${from.software || '-'}. Kosong = semua versi.` : 'Kosong = semua versi.'),
                field('OUI', oui), field('Deskripsi', desc), field('Status dukungan', support)],
            'Simpan', async close => {
                await api('/models' + (m ? '/' + m.id : ''), { method: m ? 'PUT' : 'POST', body: { vendorId: vendor.value, productClass: pc.value, modelName: name.value, hardware: hw.value, software: sw.value, oui: oui.value, description: desc.value, support: support.value } });
                close(); toast('Model disimpan.'); reload();
            });
        };
        const remove = m => run(async () => {
            if (!await confirmBox('Hapus model', `Model "${m.modelName}" akan dihapus dari katalog.`, 'Hapus')) return;
            await api('/models/' + m.id, { method: 'DELETE' }); toast('Model dihapus.'); reload();
        });
        const params = m => run(async () => {
            const list = await api(`/models/${m.id}/params`);
            const groups = entries(r.categories).map(([k, t]) => [t, list.filter(p => p.category === k)]).filter(g => g[1].length);
            dialog('Parameter ' + m.modelName, [h('p', { class: 'hint' }, m.devices ? `Berdasarkan ${m.devices} perangkat model ini. "Belum diketahui" berarti belum diperiksa.` : 'Belum ada perangkat model ini yang terhubung.'),
                groups.map(([title, items]) => [h('h4', null, title), h('div', { class: 'stack-list' }, items.map(p => h('div', { class: 'item' },
                    h('div', null, h('b', null, p.label), h('small', null, LEVEL[p.level] + (p.custom ? ' · custom' : '') + (p.access === 'rw' ? ' · baca/tulis' : ' · baca saja'))),
                    h('div', { class: 'item-end' }, statusBadge(p.status), p.total ? h('small', null, 'terbaca di ' + p.devices + ' dari ' + p.total) : null))))])], null, true);
        });
        const auto = h('input', { type: 'checkbox', checked: r.autoDiscovery, disabled: !can('admin') });
        auto.addEventListener('change', run(async () => {
            await api('/autodiscovery', { method: 'PUT', body: { on: auto.checked } });
            toast(auto.checked ? 'Discovery otomatis aktif.' : 'Discovery otomatis dimatikan.');
        }));
        put(
            card('', h('div', { class: 'pad' }, check(auto, 'Periksa parameter otomatis untuk firmware baru'),
                h('p', { class: 'hint' }, 'Hanya membaca. Paling banyak satu modem per menit, dan satu kali untuk setiap kombinasi model + firmware.'))),
            r.detected.length ? card('Terdeteksi, belum terdaftar', h('div', { class: 'pad stack-list' }, r.detected.map(x => h('div', { class: 'item' },
                h('div', null, h('b', null, x.productClass || 'Tanpa product class'),
                    h('small', null, [x.manufacturer, x.hardware && 'HW ' + x.hardware, x.software && 'FW ' + x.software, x.count + ' perangkat'].filter(Boolean).join(' · '))),
                h('div', { class: 'item-end' }, x.scanned ? badge('ok', 'Sudah diperiksa') : badge('warn', 'Belum diperiksa'),
                    can('admin') && x.productClass ? btn('Daftarkan', () => edit(null, x), { kind: 'sm', ic: 'plus' }) : null))))) : null,
            can('admin') ? h('div', { class: 'toolbar end' }, btn('Model baru', () => edit(), { kind: 'primary', ic: 'plus' })) : null,
            card('', table(['Model', 'Vendor', 'Hardware / Firmware', 'Dukungan', 'Perangkat', 'Aksi'], r.models.map(m => h('tr', null,
                td('Model', h('b', null, m.modelName), h('small', { class: 'mono' }, m.productClass + (m.oui ? ' · ' + m.oui : '')), m.description ? h('small', null, m.description) : null),
                td('Vendor', m.vendor),
                td('Versi', h('span', null, m.hardware || 'Semua HW'), h('small', null, m.software || 'Semua FW')),
                td('Dukungan', badge(m.support === 'tested' ? 'ok' : m.support === 'partial' ? 'warn' : m.support === 'unsupported' ? 'bad' : '', r.support[m.support])),
                td('Perangkat', m.devices),
                td('Aksi', h('div', { class: 'acts' }, btn('Parameter', params(m), { kind: 'sm', ic: 'list' }),
                    can('admin') ? [iconBtn('edit', 'Ubah', () => edit(m)), iconBtn('trash', 'Hapus', remove(m), 'danger')] : null)))),
            emptyState('box', 'Belum ada model terdaftar', 'Daftarkan model dari daftar terdeteksi, atau tambah manual.'))));
    }

    /* ---------- parameter perangkat ---------- */
    const filter = { q: '', level: '', category: '', model: '', page: 1 };
    function testDialog(p, samples) {
        if (!samples.length) return toast('Belum ada perangkat untuk dijadikan sampel.', 'warn');
        const pick = select(samples.map(s => [s.sn, s.sn + (s.model ? ' — ' + s.model : '')]), samples[0].sn);
        const out = h('div', { role: 'status' });
        let go, running = 0;
        const paint = r => out.replaceChildren(h('p', { class: 'callout ' + (r.state === 'fail' ? 'bad' : r.state === 'ok' ? 'good-bg' : 'warn') },
            r.state === 'ok' ? 'Berhasil. Nilai dari modem: ' + (r.value === '' ? '(kosong)' : r.value) : r.reason), r.path ? h('p', { class: 'mono hint' }, r.path) : '');
        const start = run(async () => {
            const id = ++running;
            go.disabled = true;
            try {
                let r = await api('/registry/test', { method: 'POST', body: { id: p.id, sn: pick.value } });
                paint(r);
                for (let i = 0; i < 30 && r.state === 'pending' && out.isConnected && id === running; i++) {
                    await new Promise(x => setTimeout(x, 4000));
                    r = await api(`/registry/test?id=${encodeURIComponent(p.id)}&sn=${encodeURIComponent(pick.value)}`);
                    paint(r);
                }
                if (r.state === 'ok') reload();
            } finally { go.disabled = false; }
        });
        dialog('Uji parameter: ' + p.label, [field('Perangkat sampel', pick), h('p', { class: 'hint' }, 'Hanya membaca dari modem. Tidak ada nilai yang diubah.'), out],
            close => { go = btn('Uji sekarang', start, { kind: 'primary', ic: 'activity' }); return [btn('Tutup', close), go]; });
    }
    async function pageRegistry(put) {
        const r = await api('/catalog');
        const list = await api('/registry?' + new URLSearchParams(filter));
        filter.page = list.page;

        const edit = (p, copy) => {
            const v = p || copy || {};
            const key = h('input', { value: v.key || '', required: true, pattern: '[a-z][a-z0-9_]{1,29}', maxlength: 30, class: 'mono', autocapitalize: 'none', disabled: !!copy });
            const label = h('input', { value: v.label || '', required: true, maxlength: 60 });
            const level = select([['global', 'Global (semua perangkat)'], ['vendor', 'Vendor'], ['model', 'Model']], p ? p.level : r.models.length ? 'model' : r.vendors.length > 1 ? 'vendor' : 'global');
            const vendor = select(r.vendors.map(x => [x.id, x.name]), v.vendorId || (r.vendors[1] || r.vendors[0]).id);
            const model = select(r.models.map(m => [m.id, m.modelName + ' (' + m.vendor + ')']), v.modelId || (r.models[0] || {}).id);
            const vendorField = field('Vendor', vendor), modelField = field('Model', model, r.models.length ? null : 'Daftarkan model dulu di menu Model Perangkat.');
            const sync = () => { vendorField.hidden = level.value !== 'vendor'; modelField.hidden = level.value !== 'model'; };
            level.addEventListener('change', sync);
            sync();
            const category = select(entries(r.categories), v.category || 'custom');
            const type = select(r.types.map(t => [t, t]), v.type || 'text');
            const access = select([['ro', 'Baca saja (Read Only)'], ['rw', 'Baca/tulis (Read Write)']], v.access || 'ro');
            const paths = h('textarea', { rows: 4, class: 'mono', spellcheck: 'false', required: true });
            paths.value = v.paths ? v.paths.join('\n') : '';
            const rules = v.rules || {};
            const num = k => h('input', { type: 'number', step: 'any', value: rules[k] == null ? '' : rules[k], inputmode: 'decimal' });
            const min = num('min'), max = num('max'), minLength = num('minLength'), maxLength = num('maxLength');
            const options = h('input', { value: (rules.options || []).join(', '), maxlength: 400 });
            const desc = h('input', { value: v.description || '', maxlength: 300 });
            const sensitive = h('input', { type: 'checkbox', checked: !!v.sensitive });
            const enabled = h('input', { type: 'checkbox', checked: v.enabled !== false });
            formDialog(p ? 'Ubah parameter' : copy ? 'Sesuaikan parameter' : 'Parameter baru', [
                field('Nama parameter', key, 'Nama yang sama pada tingkat lebih spesifik menggantikan yang umum (Model > Vendor > Global).'),
                field('Nama tampilan', label), field('Berlaku untuk', level), vendorField, modelField,
                field('Path TR-069 (satu per baris, dicoba berurutan)', paths, '* = nomor apa pun. {wan:route}, {wan:internet}, {wan:bridge}, {wan:tr069} memilih WAN otomatis.'),
                field('Kategori', category), field('Tipe data', type), field('Akses', access, 'Modem tidak memberi tahu hak tulis lewat acslite, jadi pilih sesuai dokumentasi modem.'),
                h('h4', null, 'Aturan validasi (opsional)'),
                h('div', { class: 'two' }, field('Min', min), field('Max', max), field('Panjang min.', minLength), field('Panjang maks.', maxLength)),
                field('Pilihan yang diizinkan (pisahkan koma)', options), field('Deskripsi', desc),
                check(sensitive, 'Sensitif (hanya admin bisa melihat; nilainya tidak dicatat)'), check(enabled, 'Aktif (matikan untuk menyembunyikan di tingkat ini)')],
            'Simpan', async close => {
                await api('/registry' + (p ? '/' + p.id : ''), { method: p ? 'PUT' : 'POST', body: {
                    key: key.value.trim(), label: label.value, category: category.value, type: type.value, access: access.value, description: desc.value,
                    vendorId: level.value === 'vendor' ? vendor.value : '', modelId: level.value === 'model' ? model.value : '',
                    paths: paths.value.split('\n'), sensitive: sensitive.checked, enabled: enabled.checked,
                    rules: { min: min.value, max: max.value, minLength: minLength.value, maxLength: maxLength.value, options: options.value }
                } });
                close(); toast('Parameter disimpan. Uji pada perangkat sampel sebelum dipakai.'); reload();
            });
        };
        const remove = p => run(async () => {
            if (!await confirmBox('Hapus parameter', `Parameter "${p.label}" akan dihapus dari katalog (data modem tidak berubah).`, 'Hapus')) return;
            await api('/registry/' + p.id, { method: 'DELETE' }); toast('Parameter dihapus.'); reload();
        });

        const search = h('input', { type: 'search', placeholder: 'Cari nama atau path', value: filter.q, 'aria-label': 'Cari parameter', enterkeyhint: 'search' });
        const apply = () => { if (search.value.trim() === filter.q) return; filter.q = search.value.trim(); filter.page = 1; reload(); };
        search.addEventListener('keydown', e => { if (e.key === 'Enter') apply(); });
        search.addEventListener('search', apply);
        const pick = (key, label, options) => select([['', label], ...options], filter[key], { 'aria-label': label, onchange: e => { filter[key] = e.target.value; filter.page = 1; reload(); } });

        put(
            h('div', { class: 'toolbar' },
                h('div', { class: 'search' }, ui.icon('search', 16), search),
                h('div', { class: 'selects' }, pick('level', 'Semua tingkat', entries(LEVEL)), pick('category', 'Semua kategori', entries(r.categories)), pick('model', 'Semua model', r.models.map(m => [m.id, m.modelName]))),
                can('admin') ? btn('Parameter baru', () => edit(), { kind: 'primary', ic: 'plus' }) : null),
            card('', h('div', null, table(['Parameter', 'Path', 'Berlaku', 'Tipe / Akses', 'Status', ...(can('admin') ? ['Aksi'] : [])], list.data.map(p => h('tr', null,
                td('Parameter', h('b', null, p.label), h('small', { class: 'mono' }, p.key), h('small', null, r.categories[p.category])),
                td('Path', h('span', { class: 'mono path', title: p.paths.join('\n') }, p.paths[0].replace('InternetGatewayDevice.', '')), p.paths.length > 1 ? h('small', null, '+' + (p.paths.length - 1) + ' alternatif') : null),
                td('Berlaku', badge(p.level === 'model' ? 'blue' : p.level === 'vendor' ? 'warn' : '', LEVEL[p.level]), h('small', null, p.model || p.vendor || (p.builtin ? 'bawaan' : 'custom'))),
                td('Tipe', h('span', null, p.type), accessBadge(p.access)),
                td('Status', h('div', { class: 'tags' }, !p.enabled ? badge('', 'Nonaktif') : p.builtin ? badge('', 'Standar') : p.testedAt ? badge('ok', 'Teruji') : badge('warn', 'Belum diuji'), p.sensitive ? badge('warn', 'Sensitif') : null)),
                can('admin') ? td('Aksi', h('div', { class: 'acts' }, btn('Uji', () => testDialog(p, r.samples), { kind: 'sm', ic: 'activity' }),
                    p.builtin ? btn('Sesuaikan', () => edit(null, p), { kind: 'sm', ic: 'edit' }) : [iconBtn('edit', 'Ubah', () => edit(p)), iconBtn('trash', 'Hapus', remove(p), 'danger')])) : null)),
            emptyState('list', 'Tidak ada parameter yang cocok', 'Ubah kata kunci atau filter.')),
            h('div', { class: 'pager' }, h('span', null, `${list.total} parameter · halaman ${list.page} dari ${list.pages}`), h('div', { class: 'grow' }),
                iconBtn('left', 'Halaman sebelumnya', () => { filter.page--; reload(); }, '', list.page <= 1),
                iconBtn('right', 'Halaman berikutnya', () => { filter.page++; reload(); }, '', list.page >= list.pages)))));
    }

    /* ---------- detail perangkat ---------- */
    function writeDialog(d, x, repaint) {
        const options = x.rules.options || (x.type === 'boolean' ? ['true', 'false'] : null);
        const input = options ? select(options.map(o => [o, o]), String(x.raw))
            : h('input', { type: x.sensitive ? 'password' : 'text', value: x.sensitive ? '' : x.raw, required: true, maxlength: x.rules.maxLength || 256, autocomplete: 'off', autocapitalize: 'none' });
        const management = d.wans.some(w => w.management && x.path.startsWith(w.link));
        const code = h('input', { maxlength: 4, minlength: 4, class: 'mono', autocomplete: 'off', required: management });
        formDialog('Ubah ' + x.label, [h('p', { class: 'mut mono' }, x.path), field('Nilai baru', input),
            x.type !== 'text' ? h('p', { class: 'callout warn' }, 'acslite mengirim semua nilai sebagai teks; sebagian modem menolak untuk tipe ini. Cek hasilnya dengan "Ambil info terbaru".') : null,
            management ? [h('p', { class: 'callout bad' }, 'Parameter pada WAN yang dipakai ACS. Bila salah, modem putus dari ACS.'), field('Ketik 4 karakter terakhir serial', code)] : null],
        'Kirim ke modem', async close => {
            await api(device(d.sn) + '/param', { method: 'POST', body: { id: x.id, value: input.value, confirm: code.value } });
            close(); toast('Perubahan masuk antrean.'); repaint();
        });
    }
    function valueOf(d, x) {
        if (x.status !== 'supported') return statusBadge(x.status);
        if (!x.has) return h('span', { class: 'mut' }, 'Kosong');
        if (!x.sensitive) return show(x.type, x.value);
        const out = h('span', { class: 'mono' }, '••••••••');
        return h('span', { class: 'secret' }, out, can('admin') ? btn('Lihat', run(async e => {
            const label = e.currentTarget.querySelector('span');
            if (label.textContent === 'Sembunyikan') { out.textContent = '••••••••'; label.textContent = 'Lihat'; return; }
            out.textContent = (await api(device(d.sn) + '/reveal', { method: 'POST', body: { param: x.id } })).value;
            label.textContent = 'Sembunyikan';
        }), { kind: 'sm' }) : null);
    }
    // daftar parameter satu kelompok; yang tidak didukung ditampilkan apa adanya, bukan nilai kosong
    function features(d, filterFn, repaint, emptyText) {
        const items = d.features.filter(filterFn);
        if (!items.length) return h('p', { class: 'hint' }, emptyText || 'Tidak ada parameter terdaftar untuk kelompok ini.');
        const none = items.every(x => x.status === 'unsupported');
        return [none ? h('p', { class: 'callout warn' }, 'Fitur pada kelompok ini tidak tersedia pada model/firmware ini.') : null,
            h('div', { class: 'features' }, items.map(x => h('div', { class: 'feature' + (x.status === 'supported' ? '' : ' off') },
                h('div', null, h('span', null, x.label), h('small', null, [x.custom ? LEVEL[x.level] : null, x.access === 'rw' ? 'baca/tulis' : null].filter(Boolean).join(' · '))),
                h('div', { class: 'feature-value' }, valueOf(d, x), x.writable && can('operator') ? iconBtn('edit', 'Ubah ' + x.label, () => writeDialog(d, x, repaint), 'ghost') : null))))];
    }
    function discoveryNote(d, discover) {
        if (d.discovery.pending) return h('p', { class: 'callout warn' }, 'Pemeriksaan parameter berjalan. Status akan diperbarui setelah modem menjawab.');
        return h('div', { class: 'discovery' }, h('small', null, d.discovery.at ? 'Parameter diperiksa ' + ui.when(d.discovery.at) : 'Dukungan parameter firmware ini belum diperiksa.'),
            can('operator') ? btn(d.discovery.at ? 'Periksa ulang' : 'Periksa parameter', discover, { kind: 'sm', ic: 'activity' }) : null);
    }

    return { pageVendors, pageModels, pageRegistry, features, discoveryNote };
};
