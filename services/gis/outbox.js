/**
 * Outbox: tempat memberi tahu GIS bahwa data billing berubah, tanpa menunggu jadwal.
 * Pemanggil tinggal `notifyBillingChange('odp')`; job digabung per layer per jendela waktu (debounce)
 * sehingga ratusan perubahan beruntun hanya menghasilkan satu sinkron. Gagal enqueue tidak boleh
 * mengganggu operasi billing (selalu ditelan).
 */
const { ALL_LAYERS } = require('./billingSource');

const DEBOUNCE_SECONDS = 120;
const bucket = (seconds) => Math.floor(Date.now() / (seconds * 1000));

async function notifyBillingChange(queue, layer, { debounceSeconds = DEBOUNCE_SECONDS } = {}) {
    try {
        if (!ALL_LAYERS.includes(layer)) return { skipped: true };
        return await queue.enqueue({
            operation: 'billing_sync', payload: { layers: [layer] }, delaySeconds: Math.min(debounceSeconds, 30),
            idempotencyKey: `billing_sync:${layer}:${bucket(debounceSeconds)}`
        });
    } catch (e) { return { error: e.message }; }
}

module.exports = { notifyBillingChange, DEBOUNCE_SECONDS };
