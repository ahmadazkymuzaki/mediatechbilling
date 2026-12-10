const axios = require('axios');
const { getSetting } = require('./settingsManager');
const logger = require('./logger');

/**
 * Validator untuk konfigurasi Mikrotik
 * Mendeteksi settingan IP yang tidak sesuai atau dummy
 */
class ConfigValidator {
    constructor() {
        this.validationResults = {
            mikrotik: { isValid: false, errors: [], warnings: [] },
            overall: { isValid: false, needsAttention: false }
        };
    }

    /**
     * Validasi format IP address
     */
    isValidIPAddress(ip) {
        // Regex untuk validasi IPv4
        const ipv4Regex = /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;
        
        // Cek format IP
        if (!ipv4Regex.test(ip)) {
            return false;
        }

        // Cek IP yang tidak valid/dummy
        const dummyIPs = [
            '0.0.0.0',           // Invalid
            '127.0.0.1',         // Localhost (mungkin dummy)
            '192.168.1.1',       // Router default umum
            '192.168.0.1',       // Router default umum
            '10.0.0.1',          // Router default umum
            '172.16.0.1',        // Router default umum
            'localhost',         // Hostname localhost
            'example.com',       // Domain dummy
            'test.com',          // Domain dummy
            'dummy',             // Kata dummy
            'admin',             // Kata admin
            'test'               // Kata test
        ];

        return !dummyIPs.includes(ip.toLowerCase());
    }

    /**
     * Validasi port number
     */
    isValidPort(port) {
        const portNum = parseInt(port);
        return portNum >= 1 && portNum <= 65535;
    }

    /**
     * Validasi URL format
     */
    isValidURL(url) {
        try {
            const urlObj = new URL(url);
            return this.isValidIPAddress(urlObj.hostname) || urlObj.hostname.includes('.');
        } catch (e) {
            return false;
        }
    }

    
        /**
     * Test koneksi ke Mikrotik
     */
    async testMikrotikConnection() {
        const mikrotikHost = getSetting('mikrotik_host', '192.168.1.1');
        const mikrotikPort = getSetting('mikrotik_port', '8728');
        const mikrotikUser = getSetting('mikrotik_user', 'admin');
        const mikrotikPassword = getSetting('mikrotik_password', '');

        try {

            // Validasi IP address
            if (!this.isValidIPAddress(mikrotikHost)) {
                return {
                    success: false,
                    error: 'IP address Mikrotik tidak valid',
                    details: `IP: ${mikrotikHost}`
                };
            }

            // Validasi port
            if (!this.isValidPort(mikrotikPort)) {
                return {
                    success: false,
                    error: 'Port Mikrotik tidak valid',
                    details: `Port: ${mikrotikPort}`
                };
            }

            // Validasi credentials
            if (!mikrotikUser || !mikrotikPassword) {
                return {
                    success: false,
                    error: 'Username atau password Mikrotik tidak dikonfigurasi',
                    details: `Username: ${mikrotikUser ? 'Ada' : 'Kosong'}, Password: ${mikrotikPassword ? 'Ada' : 'Kosong'}`
                };
            }

            // Test koneksi menggunakan API Mikrotik (simulasi)
            // Karena tidak ada library Mikrotik yang tersedia, kita test dengan ping atau TCP connection
            const { getMikrotikConnection } = require('./mikrotik');
            
            // Coba koneksi dengan timeout sangat pendek untuk login
            const connection = await Promise.race([
                getMikrotikConnection(),
                new Promise((_, reject) => 
                    setTimeout(() => reject(new Error('Connection timeout')), 3000)
                )
            ]);

            if (connection) {
                return {
                    success: true,
                    message: 'Koneksi ke Mikrotik berhasil',
                    details: `Host: ${mikrotikHost}:${mikrotikPort}, User: ${mikrotikUser}`
                };
            } else {
                return {
                    success: false,
                    error: 'Koneksi ke Mikrotik gagal',
                    details: 'Tidak dapat membuat koneksi ke router Mikrotik'
                };
            }

        } catch (error) {
            let errorMessage = 'Gagal koneksi ke Mikrotik';
            let errorDetails = error.message;

            if (error.message.includes('timeout')) {
                errorMessage = 'Mikrotik tidak merespons';
                errorDetails = `Timeout - server mungkin tidak aktif atau tidak dapat dijangkau pada ${mikrotikHost}:${mikrotikPort}`;
            } else if (error.message.includes('ECONNREFUSED')) {
                errorMessage = 'Koneksi ke Mikrotik ditolak';
                errorDetails = `Port ${mikrotikPort} mungkin salah atau service tidak berjalan`;
            } else if (error.code === 'ENOTFOUND') {
                errorMessage = 'Host Mikrotik tidak ditemukan';
                errorDetails = `Alamat IP ${mikrotikHost} tidak dapat dijangkau. Periksa koneksi jaringan.`;
            }

            return {
                success: false,
                error: errorMessage,
                details: errorDetails
            };
        }
    }

    /**
     * Validasi lengkap semua konfigurasi
     */
    async validateAllConfigurations() {
        console.log('🔍 [CONFIG_VALIDATOR] Memulai validasi konfigurasi...');
        
        // Reset hasil validasi
        this.validationResults = {
            mikrotik: { isValid: false, errors: [], warnings: [] },
            overall: { isValid: false, needsAttention: false }
        };

        // Validasi Mikrotik
        console.log('🔍 [CONFIG_VALIDATOR] Memvalidasi konfigurasi Mikrotik...');
        const mikrotikResult = await this.testMikrotikConnection();
        
        if (mikrotikResult.success) {
            this.validationResults.mikrotik.isValid = true;
            console.log('✅ [CONFIG_VALIDATOR] Mikrotik: Konfigurasi valid');
        } else {
            this.validationResults.mikrotik.errors.push(mikrotikResult.error);
            console.log(`❌ [CONFIG_VALIDATOR] Mikrotik: ${mikrotikResult.error}`);
        }

        // Evaluasi hasil keseluruhan
        this.validationResults.overall.isValid = 
            this.validationResults.mikrotik.isValid;
        
        this.validationResults.overall.needsAttention = 
            this.validationResults.mikrotik.errors.length > 0;

        console.log(`🔍 [CONFIG_VALIDATOR] Validasi selesai. Status: ${this.validationResults.overall.isValid ? 'VALID' : 'PERLU PERHATIAN'}`);
        
        return this.validationResults;
    }

    /**
     * Dapatkan ringkasan validasi untuk ditampilkan ke admin
     */
    getValidationSummary() {
        const summary = {
            status: this.validationResults.overall.isValid ? 'valid' : 'warning',
            message: '',
            details: {
                mikrotik: {
                    status: this.validationResults.mikrotik.isValid ? 'valid' : 'error', 
                    message: this.validationResults.mikrotik.isValid ? 'Konfigurasi Mikrotik valid' : 'Konfigurasi Mikrotik bermasalah',
                    errors: this.validationResults.mikrotik.errors
                }
            }
        };

        if (this.validationResults.overall.isValid) {
            summary.message = 'Semua konfigurasi sistem valid dan siap digunakan';
        } else {
            const errorCount = this.validationResults.mikrotik.errors.length;
            summary.message = `Ditemukan ${errorCount} masalah konfigurasi yang perlu diperbaiki`;
        }

        return summary;
    }

    /**
     * Cek apakah konfigurasi saat ini menggunakan settingan default/dummy
     */
    checkForDefaultSettings() {
        const warnings = [];
        
        // Cek Mikrotik
        const mikrotikHost = getSetting('mikrotik_host', '');
        const mikrotikUser = getSetting('mikrotik_user', '');
        const mikrotikPass = getSetting('mikrotik_password', '');
        
        if (mikrotikHost === '192.168.1.1' || mikrotikHost === '192.168.0.1' || mikrotikHost === '') {
            warnings.push('Mikrotik menggunakan IP default - pastikan sesuai dengan setup router Anda');
        }
        
        if (mikrotikUser === 'admin' || mikrotikUser === '') {
            warnings.push('Mikrotik menggunakan username default - pertimbangkan untuk mengubahnya');
        }
        
        if (mikrotikPass === 'admin' || mikrotikPass === 'password' || mikrotikPass === '') {
            warnings.push('Mikrotik menggunakan password default - segera ubah untuk keamanan');
        }

        return warnings;
    }
}

// Export instance singleton
const configValidator = new ConfigValidator();

module.exports = {
    ConfigValidator,
    configValidator,
    validateConfiguration: () => configValidator.validateAllConfigurations(),
    getValidationSummary: () => configValidator.getValidationSummary(),
    checkForDefaultSettings: () => configValidator.checkForDefaultSettings()
};
