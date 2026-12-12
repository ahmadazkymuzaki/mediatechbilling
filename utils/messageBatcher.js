/**
 * Menggabungkan pesan teks yang dikirim berurutan oleh orang yang sama, supaya bot menunggu sampai
 * pengirim selesai mengetik lalu menjawab SEKALI. Pesan pertama menjadi "pemimpin" yang menunggu;
 * pesan berikutnya hanya ditambahkan ke antrean (collect mengembalikan null untuk mereka).
 */
const pending = new Map();

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {string} key pengirim
 * @param {string} text isi pesan
 * @param {{quietMs?:number, maxMs?:number, maxMessages?:number, now?:()=>number, sleep?:(ms:number)=>Promise}} opts
 * @returns {Promise<string|null>} teks gabungan untuk pemimpin; null untuk pesan yang ikut digabung
 */
async function collect(key, text, opts = {}) {
    const { quietMs = 8000, maxMs = 30000, maxMessages = 15, now = Date.now, sleep = realSleep } = opts;
    const entry = pending.get(key);
    if (entry) {
        if (entry.texts.length < maxMessages) entry.texts.push(text);
        entry.last = now();
        return null;
    }
    if (quietMs <= 0) return text;

    const mine = { texts: [text], start: now(), last: now() };
    pending.set(key, mine);
    try {
        for (;;) {
            const t = now();
            const quiet = t - mine.last;
            if (quiet >= quietMs || t - mine.start >= maxMs || mine.texts.length >= maxMessages) break;
            await sleep(Math.min(quietMs - quiet, Math.max(maxMs - (t - mine.start), 50)));
        }
    } finally {
        pending.delete(key);
    }
    return mine.texts.join('\n');
}

const reset = () => pending.clear();

module.exports = { collect, reset };
