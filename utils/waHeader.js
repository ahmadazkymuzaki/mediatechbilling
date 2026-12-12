/** Gabungkan header perusahaan dengan isi pesan: selalu satu baris kosong di antaranya, apa pun isi pengaturan header. */
function withHeader(header, message) {
    const head = String(header ?? '').replace(/\s+$/u, '');
    return head ? `${head}\n\n${message}` : String(message ?? '');
}

module.exports = { withHeader };
