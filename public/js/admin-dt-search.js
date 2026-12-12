/**
 * Pencarian DataTables (server-side) yang tahan macet.
 * Masalah yang ditangani: setelah satu gambar ulang tabel gagal di tengah jalan, DataTables membiarkan penanda internal
 * bAjaxDataGet = false sehingga pencarian berikutnya tidak lagi memanggil server ("ngeleg") sampai halaman dimuat ulang.
 * Modul ini memulihkan penanda itu sebelum setiap pencarian, menjaga agar pencarian yang terlambat tidak menimpa yang baru,
 * dan memunculkan pesan bila permintaan gagal atau tidak dijawab.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.AdmDtSearch = factory();
}(typeof self !== 'undefined' ? self : this, function () {
    function attach(opts) {
        const o = Object.assign({ delay: 350, watchdogMs: 10000, setTimeout, clearTimeout, notify: function () {}, log: function () {} }, opts);
        let timer = null;
        let seq = 0;

        function unstick() {
            try {
                const st = o.getDt().settings()[0];
                if (st && st.bAjaxDataGet === false) { st.bAjaxDataGet = true; o.log('penanda bAjaxDataGet dipulihkan'); }
                if (st) o.getDt().processing(false);
            } catch (_) {}
        }

        function run() {
            const dt = o.getDt();
            if (!dt) return;
            unstick();
            const mine = ++seq;
            let answered = false;
            const onXhr = function () { answered = true; };
            dt.one('xhr.dt', onXhr);
            try {
                dt.search(o.getValue()).draw();
            } catch (err) {
                o.log('draw gagal: ' + (err && err.message));
                unstick();
                o.notify('Pencarian gagal diproses, mencoba lagi...', 'warning');
                try { dt.ajax.reload(null, false); } catch (_) {}
                return;
            }
            // Tidak ada jawaban dari server dalam batas waktu: pulihkan dan ulangi sekali
            o.setTimeout(function () {
                if (answered || mine !== seq) return;
                dt.off('xhr.dt', onXhr);
                unstick();
                o.notify('Pencarian tidak dijawab server, mencoba lagi...', 'warning');
                try { dt.ajax.reload(null, false); } catch (_) {}
            }, o.watchdogMs);
        }

        return {
            onInput: function () { o.clearTimeout(timer); timer = o.setTimeout(run, o.delay); },
            run: run,
            unstick: unstick
        };
    }
    return { attach };
}));
