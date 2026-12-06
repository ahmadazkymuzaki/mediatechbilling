const db = require('./database');

/**
 * Mengambil instance database SQLite yang aktif.
 * @returns {import('sqlite3').Database} Instance database aktif
 */
function getDb() {
    return db;
}

/**
 * Wrapper Promise untuk fungsi db.get() SQLite (mengambil 1 row).
 * @param {string} sql - Query SQL yang akan dijalankan
 * @param {Array} params - Array parameter untuk query (binding)
 * @returns {Promise<any>} Promise yang me-resolve row data atau null
 */
const dbGet = (sql, params = []) => {
    return new Promise((resolve, reject) => {
        const db = getDb();
        if (!db) return reject(new Error('Koneksi Database belum siap'));
        
        db.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
        });
    });
};

/**
 * Wrapper Promise untuk fungsi db.all() SQLite (mengambil multi row).
 * @param {string} sql - Query SQL yang akan dijalankan
 * @param {Array} params - Array parameter untuk query (binding)
 * @returns {Promise<Array>} Promise yang me-resolve array row data
 */
const dbAll = (sql, params = []) => {
    return new Promise((resolve, reject) => {
        const db = getDb();
        if (!db) return reject(new Error('Koneksi Database belum siap'));
        
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });
};

/**
 * Wrapper Promise untuk fungsi db.run() SQLite (INSERT, UPDATE, DELETE).
 * @param {string} sql - Query SQL yang akan dijalankan
 * @param {Array} params - Array parameter untuk query (binding)
 * @returns {Promise<Object>} Promise me-resolve object berisi { lastID, changes }
 */
const dbRun = (sql, params = []) => {
    return new Promise((resolve, reject) => {
        const db = getDb();
        if (!db) return reject(new Error('Koneksi Database belum siap'));
        
        db.run(sql, params, function(err) {
            if (err) {
                reject(err);
            } else {
                // context 'this' pada callback db.run() berisi .lastID & .changes
                resolve({ lastID: this.lastID, changes: this.changes });
            }
        });
    });
};

// Transaction management with AsyncLocalStorage for concurrency safety
const { AsyncLocalStorage } = require('async_hooks');
const transactionStorage = new AsyncLocalStorage();
let transactionLock = Promise.resolve();

/**
 * Wrapper for Custom Transaction Process.
 * Handles async callbacks correctly and prevents nested BEGIN TRANSACTION calls
 * by using SAVEPOINTs for inner levels and a Mutex Lock for concurrency.
 * @param {Function} callback - function to execute with {get, all, run} helpers
 */
const dbTransaction = async (callback) => {
    const db = getDb();
    if (!db) throw new Error('Koneksi Database belum siap');
    
    const store = transactionStorage.getStore() || { depth: 0 };
    
    // Acquire Lock (only for root transaction of a specific flow)
    if (store.depth === 0) {
        const previousLock = transactionLock;
        let release;
        transactionLock = new Promise(resolve => { release = resolve; });
        await previousLock;
        
        try {
            return await transactionStorage.run({ depth: 1 }, () => 
                executeTransaction(db, callback, 1, release)
            );
        } catch (err) {
            release();
            throw err;
        }
    } else {
        // Already nested in this flow
        const newDepth = store.depth + 1;
        return await transactionStorage.run({ depth: newDepth }, () => 
            executeTransaction(db, callback, newDepth)
        );
    }
};

/**
 * Internal logic for executing transaction/savepoint
 */
async function executeTransaction(db, callback, currentDepth, releaseLock) {
    const isRoot = (currentDepth === 1);
    const savepointName = `sp_${currentDepth}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const startCmd = isRoot ? 'BEGIN IMMEDIATE TRANSACTION' : `SAVEPOINT ${savepointName}`;
    const commitCmd = isRoot ? 'COMMIT' : `RELEASE SAVEPOINT ${savepointName}`;
    const rollbackCmd = isRoot ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${savepointName}`;

    try {
        // Start transaction/savepoint
        await new Promise((resolve, reject) => {
            db.run(startCmd, (err) => err ? reject(err) : resolve());
        });

        // Execute callback
        const result = await callback({ get: dbGet, all: dbAll, run: dbRun });

        // Commit/Release
        await new Promise((resolve, reject) => {
            db.run(commitCmd, (err) => err ? reject(err) : resolve());
        });

        return result;
    } catch (error) {
        // Rollback - wrap in try to avoid "no such savepoint" crashing the process
        try {
            await new Promise((resolve) => {
                db.run(rollbackCmd, (err) => {
                    if (err) {
                        console.warn(`[DB-TRANS] Rollback warning: ${err.message}`);
                    }
                    resolve();
                });
            });
        } catch (rollbackErr) {
            console.error('[DB-TRANS] Rollback fatal error:', rollbackErr);
        }
        throw error;
    } finally {
        if (isRoot && releaseLock) {
            releaseLock();
        }
    }
}

module.exports = {
    getDb,
    dbGet,
    dbAll,
    dbRun,
    dbTransaction
};
