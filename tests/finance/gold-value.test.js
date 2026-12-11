const test = require('node:test');
const assert = require('node:assert');
const financeService = require('../../services/financeService');

test('perhiasan tidak dinilai di atas harga beli, logam mulia tetap buyback', () => {
    const perhiasan = { gold_brand: 'Perhiasan', gold_type: 'gelang', purchase_price_per_gram: 1978866 };
    const antam = { gold_brand: 'Antam', gold_type: 'Logam Mulia 1g', purchase_price_per_gram: 2271000 };
    assert.strictEqual(financeService.goldValuePerGram(perhiasan, 2349000), 1978866);
    assert.strictEqual(financeService.goldValuePerGram({ ...perhiasan, purchase_price_per_gram: 2500000 }, 2349000), 2349000);
    assert.strictEqual(financeService.goldValuePerGram(antam, 2349000), 2349000);
    assert.strictEqual(financeService.goldValuePerGram(perhiasan, 0), 1978866);
});
