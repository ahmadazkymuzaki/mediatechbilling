// Template email: subjek dan isi teks bisa diubah admin; tata letak HTML tetap.
const tail = `Kode ini berlaku selama {minutes} menit dan hanya dapat digunakan satu kali.

Jangan berikan kode ini kepada siapa pun, termasuk pihak yang mengaku sebagai petugas MediaTech Digital.

Jika Anda tidak merasa melakukan permintaan ini, abaikan email ini.

Salam,
MediaTech Digital`;

const make = (subject, intro) => ({ subject, body: `Halo,\n\n${intro}\n\nKode OTP Anda:\n\n{code}\n\n${tail}` });

const DEFAULTS = {
    otp_login: make('Kode Verifikasi Login MediaTech Digital', 'Kami menerima permintaan verifikasi login ke akun MediaTech Digital Anda.'),
    verify_email: make('Verifikasi Email MediaTech Digital', 'Masukkan kode berikut untuk memverifikasi alamat email akun MediaTech Digital Anda.'),
    change_email: make('Konfirmasi Perubahan Email MediaTech Digital', 'Ada permintaan mengganti email akun MediaTech Digital Anda ke alamat ini.'),
    reset_password: make('Kode Reset Password MediaTech Digital', 'Ada permintaan mengatur ulang password akun MediaTech Digital Anda.'),
};

const LABELS = { otp_login: 'OTP Login', verify_email: 'Verifikasi Email', change_email: 'Perubahan Email', reset_password: 'Reset Password' };

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function render(type, settings, { code, minutes }) {
    const t = settings.templates?.[type] || DEFAULTS[type] || DEFAULTS.otp_login;
    const fill = (s) => s.replace(/\{code\}/g, code).replace(/\{minutes\}/g, String(minutes));
    const paragraphs = t.body.split(/\n{2,}/).map((p) => (p.trim() === '{code}'
        ? `<div style="font-size:32px;font-weight:700;letter-spacing:8px;text-align:center;background:#eef4ff;color:#0b1f4d;border-radius:8px;padding:16px;margin:0 0 16px">${escapeHtml(code)}</div>`
        : `<p style="margin:0 0 16px">${escapeHtml(fill(p)).replace(/\n/g, '<br>')}</p>`)).join('');
    const logo = settings.logoUrl ? `<img src="${escapeHtml(settings.logoUrl)}" alt="" width="32" height="32" style="vertical-align:middle;margin-right:10px">` : '';
    const html = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#f4f6fa;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="background:#0b1f4d;color:#ffffff;padding:18px 24px;font-size:18px;font-weight:700;border-bottom:3px solid #0b5ed7">${logo}MediaTech Digital</td></tr>
<tr><td style="padding:24px;font-size:15px;line-height:1.6">${paragraphs}</td></tr>
</table></td></tr></table></body></html>`;
    return { subject: fill(t.subject), text: fill(t.body), html };
}

module.exports = { DEFAULTS, LABELS, render };
