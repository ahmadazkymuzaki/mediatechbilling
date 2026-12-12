/**
 * Pencarian DataTables (server-side) yang tahan macet dan memberi tahu bila gagal.
 * - Debounce ketikan, satu pencarian per jeda ketik.
 * - Pengawas: bila server tidak menjawab dalam batas waktu, tabel dipulihkan dan pencarian diulang sekali.
 * - Pada DataTables versi lama, penanda internal bAjaxDataGet yang tertinggal false membuat pencarian tidak lagi
 *   memanggil server; penanda itu dipulihkan sebelum tiap pencarian (versi 1.13 tidak memakainya, jadi tidak berpengaruh).
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.AdmDtSearch = factory();
}(typeof self !== 'undefined' ? self : this, function () {
    function attach(opts) {
        const o = Object.assign({ delay: 350, watchdogMs: 10000, setTimeout, clearTimeout, notify: function () {}, log: function () {} }, opts);
        let timer = null;
        let seq = 0;
        // setTimeout/clearTimeout bawaan browser tidak boleh dipanggil sebagai method objek lain (Illegal invocation)
        const later = function (fn, ms) { return o.setTimeout.call(undefined, fn, ms); };
        const cancel = function (id) { return o.clearTimeout.call(undefined, id); };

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
            later(function () {
                if (answered || mine !== seq) return;
                dt.off('xhr.dt', onXhr);
                unstick();
                o.notify('Pencarian tidak dijawab server, mencoba lagi...', 'warning');
                try { dt.ajax.reload(null, false); } catch (_) {}
            }, o.watchdogMs);
        }

        return {
            onInput: function () { cancel(timer); timer = later(run, o.delay); },
            run: run,
            unstick: unstick
        };
    }
    return { attach };
}));
