/**
 * Satu titik untuk fitur yang butuh akses modem (portal, bot, teknisi). GenieACS sudah dihapus dan
 * ACS Lite belum menyediakan akses ini ke Billing, jadi: pencarian menjawab "tidak ada" dan perintah menolak
 * dengan jelas. Tidak ada panggilan jaringan di sini. Sambungkan ke ACS Lite di berkas ini.
 */
const PESAN = 'Fitur kendali modem sedang tidak tersedia (menunggu ACS Lite). Silakan hubungi teknisi.';

const kosong = async () => null;
const daftar = async () => [];
const tolak = async () => { throw Object.assign(new Error(PESAN), { status: 503 }); };

let sock = null;
const setSock = (instance) => { sock = instance; };
// perintah chat: balas ke pengirim (argumen pertama berupa jid atau nomor)
const balas = async (jid) => { if (sock && typeof jid === 'string' && jid) await sock.sendMessage(jid, { text: PESAN }); };

const api = {
    getDevices: daftar, getDevicesCached: daftar,
    getDevice: kosong, getDeviceInfo: kosong, getDeviceInfoCached: kosong, getDeviceDetails: kosong, getDeviceByPhoneNumber: kosong,
    findDeviceByPhoneNumber: kosong, findDeviceByPPPoE: kosong, findDeviceBySN: kosong, findDeviceByTag: kosong, findDeviceByTagsMulti: kosong, findDeviceById: kosong,
    getWlanConfiguration: kosong, getVirtualParameters: kosong, getTaskStatus: kosong,
    setParameterValues: tolak, reboot: tolak, factoryReset: tolak, refreshDevice: tolak, updateDevice: tolak,
    addTagToDevice: tolak, removeTagFromDevice: tolak, get: tolak, post: tolak
};

const commands = new Proxy({ setSock }, { get: (target, name) => target[name] || (String(name).startsWith('handle') ? balas : undefined) });

module.exports = {
    ...api, api, commands, PESAN, setSock, balas,
    handleAddWAN: balas, addCustomerTag: balas, addTagByPPPoE: kosong
};
