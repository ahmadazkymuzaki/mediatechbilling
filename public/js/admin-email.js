// Halaman Email & SMTP Settings. Semua teks dari server dipasang lewat textContent.
(() => {
    const $ = (id) => document.getElementById(id);
    const SMTP = { smtpProvider: 'provider', smtpHost: 'host', smtpPort: 'port', smtpSecurity: 'security', smtpUser: 'user', smtpSenderName: 'senderName', smtpSenderEmail: 'senderEmail', smtpReplyTo: 'replyTo' };
    const OTP = { otpTtlMinutes: 'ttlMinutes', otpLength: 'length', otpCooldownSeconds: 'cooldownSeconds', otpMaxAttempts: 'maxAttempts', otpMaxPerAccountHour: 'maxPerAccountHour', otpMaxPerIpHour: 'maxPerIpHour' };
    const PORTALS = ['customer', 'technician', 'admin'];
    const templates = {};
    let current = null;

    const el = (tag, props = {}, ...kids) => {
        const node = Object.assign(document.createElement(tag), props);
        node.append(...kids.filter(Boolean));
        return node;
    };
    const say = (text, bad) => {
        $('emAlert').textContent = text;
        $('emAlert').className = 'alert ' + (bad ? 'alert-danger' : 'alert-success');
        $('emAlert').scrollIntoView({ block: 'nearest' });
    };
    async function call(url, body) {
        const res = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) } : { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.message || 'Permintaan gagal.');
        return data;
    }
    const act = async (button, task) => {
        button.disabled = true;
        try { await task(); } catch (e) { say(e.message, true); }
        button.disabled = false;
    };

    function showConfig(config) {
        for (const [id, key] of Object.entries(SMTP)) $(id).value = config.smtp[key] ?? '';
        for (const [id, key] of Object.entries(OTP)) $(id).value = config.otp[key];
        for (const p of PORTALS) $('portal_' + p).checked = config.otp.portals[p];
        $('smtpEnabled').checked = config.smtp.enabled;
        $('otpEnabled').checked = config.otp.enabled;
        $('logoUrl').value = config.logoUrl || '';
        $('smtpPassword').value = '';
        $('smtpPassword').placeholder = config.smtp.hasPassword ? '•••••••• (tersimpan)' : '';
        $('smtpPasswordHint').textContent = !config.keyReady
            ? 'EMAIL_SECRET_KEY belum diisi di .env server, password belum bisa disimpan.'
            : !config.smtp.passwordReadable ? 'Password tersimpan tidak bisa dibuka (kunci berubah). Isi ulang.'
                : config.smtp.hasPassword ? 'Kosongkan bila tidak diganti.' : 'Disimpan terenkripsi.';
        const t = config.lastTest;
        $('lastTest').textContent = t ? `Uji terakhir ${new Date(t.at).toLocaleString('id-ID')}: ${t.message}` : 'Belum pernah diuji.';
        $('lastTest').className = 'small mt-2 ' + (t ? (t.ok ? 'text-success' : 'text-danger') : 'text-secondary');
    }

    function showLog(log) {
        $('mailLog').replaceChildren(...(log.length ? log.map((r) => el('tr', {},
            el('td', { textContent: new Date(r.at).toLocaleString('id-ID') }),
            el('td', { textContent: r.type }),
            el('td', { textContent: r.recipient || '-' }),
            el('td', { textContent: r.ok ? 'Terkirim' : r.error, className: r.ok ? 'text-success' : 'text-danger' })))
            : [el('tr', {}, el('td', { colSpan: 4, className: 'text-secondary', textContent: 'Belum ada pengiriman.' }))]));
    }

    function showAccounts(accounts) {
        $('accountRows').replaceChildren(...accounts.map((a) => {
            const email = el('input', { type: 'email', className: 'form-control form-control-sm', placeholder: 'email@domain' });
            const code = el('input', { className: 'form-control form-control-sm d-none', inputMode: 'numeric', maxLength: 8, placeholder: 'Kode' });
            const send = el('button', { type: 'button', className: 'btn btn-sm btn-outline-primary', textContent: 'Kirim kode' });
            const confirm = el('button', { type: 'button', className: 'btn btn-sm btn-primary d-none', textContent: 'Verifikasi' });
            const remove = a.email ? el('button', { type: 'button', className: 'btn btn-sm btn-outline-danger', textContent: 'Hapus' }) : null;
            const payload = () => ({ role: a.role, id: a.id, email: email.value.trim(), code: code.value });
            send.addEventListener('click', () => act(send, async () => {
                say((await call('/admin/email/api/accounts/send', payload())).message);
                code.classList.remove('d-none');
                confirm.classList.remove('d-none');
                code.focus();
            }));
            confirm.addEventListener('click', () => act(confirm, async () => {
                const r = await call('/admin/email/api/accounts/confirm', payload());
                say(r.message);
                showAccounts(r.accounts);
            }));
            if (remove) remove.addEventListener('click', () => act(remove, async () => {
                const r = await call('/admin/email/api/accounts/remove', payload());
                say(r.message);
                showAccounts(r.accounts);
            }));
            return el('tr', {},
                el('td', {}, el('div', { className: 'fw-semibold', textContent: a.name }), el('div', { className: 'text-secondary', textContent: a.role === 'admin' ? 'Admin' : 'Teknisi' })),
                el('td', { textContent: a.email || '-' }),
                el('td', {}, email, code),
                el('td', {}, el('div', { className: 'd-flex gap-1 flex-wrap' }, send, confirm, remove)));
        }));
    }

    const keepTemplate = () => { if (current) templates[current] = { ...templates[current], subject: $('tplSubject').value, body: $('tplBody').value }; };
    function pickTemplate(type) {
        current = type;
        $('tplSubject').value = templates[type].subject;
        $('tplBody').value = templates[type].body;
        preview();
    }
    async function preview() {
        try {
            const { preview: p } = await call('/admin/email/api/preview', { type: current, subject: $('tplSubject').value, body: $('tplBody').value });
            $('tplPreviewSubject').textContent = p.subject;
            $('tplPreview').srcdoc = p.html;
        } catch (e) { say(e.message, true); }
    }

    async function load() {
        const data = await call('/admin/email/api');
        showConfig(data.config);
        showLog(data.log);
        showAccounts(data.accounts);
        for (const t of data.templates) templates[t.type] = t;
        $('tplType').replaceChildren(...data.templates.map((t) => el('option', { value: t.type, textContent: t.label })));
        current = null;
        pickTemplate(data.templates[0].type);
    }

    $('tplType').addEventListener('change', () => { keepTemplate(); pickTemplate($('tplType').value); });
    $('tplPreviewButton').addEventListener('click', preview);
    $('smtpSecurity').addEventListener('change', () => { $('smtpPort').value = $('smtpSecurity').value === 'ssl' ? 465 : 587; });

    $('emForm').addEventListener('submit', (event) => {
        event.preventDefault();
        act(event.submitter, async () => {
            keepTemplate();
            const smtp = { enabled: $('smtpEnabled').checked, password: $('smtpPassword').value };
            for (const [id, key] of Object.entries(SMTP)) smtp[key] = $(id).value;
            const otp = { enabled: $('otpEnabled').checked, portals: Object.fromEntries(PORTALS.map((p) => [p, $('portal_' + p).checked])) };
            for (const [id, key] of Object.entries(OTP)) otp[key] = $(id).value;
            const r = await call('/admin/email/api', { smtp, otp, templates, logoUrl: $('logoUrl').value.trim() });
            showConfig(r.config);
            say(r.message);
        });
    });

    const refreshLog = async () => {
        const data = await call('/admin/email/api');
        showLog(data.log);
        showConfig(data.config);
    };
    $('testConnection').addEventListener('click', () => act($('testConnection'), async () => {
        const { result } = await call('/admin/email/api/test', {});
        say(result.message, !result.ok);
        await refreshLog();
    }));
    $('testSend').addEventListener('click', () => act($('testSend'), async () => {
        try { say((await call('/admin/email/api/test-send', { to: $('testTo').value.trim() })).message); } finally { await refreshLog().catch(() => {}); }
    }));

    load().catch((e) => say(e.message, true));
})();
