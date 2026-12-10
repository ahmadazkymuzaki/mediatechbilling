/**
 * Interval Manager
 * Mengelola interval monitoring sistem dengan kemampuan restart real-time
 */

const { getSetting } = require('./settingsManager');
const logger = require('./logger');
const auditService = require('../services/auditService');
const healthCheckService = require('../services/healthCheckService');

class IntervalManager {
    constructor() {
        this.intervals = {
            rxPowerWarning: null,
            rxPowerRecap: null,
            offlineNotification: null
        };
        
        this.timeouts = {
            rxPowerWarning: null,
            rxPowerRecap: null,
            offlineNotification: null
        };
        
        this.isInitialized = false;
    }

    /**
     * Inisialisasi semua interval monitoring
     */
    initialize() {
        if (this.isInitialized) {
            logger.warn('IntervalManager already initialized, restarting...');
            this.stopAll();
        }

        this.startRXPowerWarning();
        this.startRXPowerRecap();
        this.startOfflineNotification();
        
        this.isInitialized = true;
        logger.info('IntervalManager initialized successfully');
        healthCheckService.recordWorkerHeartbeat('intervalManager', 'Online', { active: true });
        auditService.logSystemEvent({
            service: 'BACKGROUND_WORKER',
            category: 'BACKGROUND',
            event: 'WORKER_INITIALIZED',
            severity: 'INFO',
            status: 'OK',
            message: 'IntervalManager background monitoring worker dimulai'
        }).catch(() => {});
    }

    /**
     * Restart semua interval dengan pengaturan terbaru
     */
    restartAll() {
        logger.info('Restarting all intervals with latest settings...');
        this.stopAll();
        this.initialize();
    }

    /**
     * Stop semua interval dan timeout
     */
    stopAll() {
        Object.keys(this.intervals).forEach(key => {
            if (this.intervals[key]) {
                clearInterval(this.intervals[key]);
                this.intervals[key] = null;
            }
        });

        Object.keys(this.timeouts).forEach(key => {
            if (this.timeouts[key]) {
                clearTimeout(this.timeouts[key]);
                this.timeouts[key] = null;
            }
        });

        this.isInitialized = false;
        logger.info('All intervals stopped');
        healthCheckService.recordWorkerHeartbeat('intervalManager', 'Offline', { active: false });
        auditService.logSystemEvent({
            service: 'BACKGROUND_WORKER',
            category: 'BACKGROUND',
            event: 'WORKER_STOPPED',
            severity: 'WARNING',
            status: 'OFFLINE',
            message: 'IntervalManager background monitoring worker dihentikan'
        }).catch(() => {});
    }

    /**
     * Start RX Power Warning monitoring
     */
    startRXPowerWarning() {
        logger.info('startRXPowerWarning: nonaktif, menunggu data modem dari ACS Lite');
    }

    /**
     * Start RX Power Recap monitoring
     */
    startRXPowerRecap() {
        logger.info('startRXPowerRecap: nonaktif, menunggu data modem dari ACS Lite');
    }

    /**
     * Start Offline Notification monitoring
     */
    startOfflineNotification() {
        logger.info('startOfflineNotification: nonaktif, menunggu data modem dari ACS Lite');
    }

    /**
     * Restart interval tertentu
     */
    restartInterval(intervalType) {
        switch (intervalType) {
            case 'rxPowerWarning':
                if (this.intervals.rxPowerWarning) {
                    clearInterval(this.intervals.rxPowerWarning);
                    this.intervals.rxPowerWarning = null;
                }
                if (this.timeouts.rxPowerWarning) {
                    clearTimeout(this.timeouts.rxPowerWarning);
                    this.timeouts.rxPowerWarning = null;
                }
                this.startRXPowerWarning();
                break;

            case 'rxPowerRecap':
                if (this.intervals.rxPowerRecap) {
                    clearInterval(this.intervals.rxPowerRecap);
                    this.intervals.rxPowerRecap = null;
                }
                if (this.timeouts.rxPowerRecap) {
                    clearTimeout(this.timeouts.rxPowerRecap);
                    this.timeouts.rxPowerRecap = null;
                }
                this.startRXPowerRecap();
                break;

            case 'offlineNotification':
                if (this.intervals.offlineNotification) {
                    clearInterval(this.intervals.offlineNotification);
                    this.intervals.offlineNotification = null;
                }
                if (this.timeouts.offlineNotification) {
                    clearTimeout(this.timeouts.offlineNotification);
                    this.timeouts.offlineNotification = null;
                }
                this.startOfflineNotification();
                break;

            default:
                logger.warn(`Unknown interval type: ${intervalType}`);
        }
    }

    /**
     * Get status semua interval
     */
    getStatus() {
        return {
            isInitialized: this.isInitialized,
            intervals: {
                rxPowerWarning: !!this.intervals.rxPowerWarning,
                rxPowerRecap: !!this.intervals.rxPowerRecap,
                offlineNotification: !!this.intervals.offlineNotification
            },
            timeouts: {
                rxPowerWarning: !!this.timeouts.rxPowerWarning,
                rxPowerRecap: !!this.timeouts.rxPowerRecap,
                offlineNotification: !!this.timeouts.offlineNotification
            }
        };
    }

    /**
     * Get current interval settings
     */
    getCurrentSettings() {
        return {
            rxPowerWarning: {
                enabled: getSetting('rx_power_notification_enable', true),
                intervalMs: parseInt(getSetting('rx_power_warning_interval', 36000000)),
                intervalHours: Math.round(parseInt(getSetting('rx_power_warning_interval', 36000000)) / (1000 * 60 * 60))
            },
            rxPowerRecap: {
                enabled: getSetting('rxpower_recap_enable', true),
                intervalMs: parseInt(getSetting('rxpower_recap_interval', 21600000)),
                intervalHours: Math.round(parseInt(getSetting('rxpower_recap_interval', 21600000)) / (1000 * 60 * 60))
            },
            offlineNotification: {
                enabled: getSetting('offline_notification_enable', true),
                intervalMs: parseInt(getSetting('offline_notification_interval', 43200000)),
                intervalHours: Math.round(parseInt(getSetting('offline_notification_interval', 43200000)) / (1000 * 60 * 60))
            }
        };
    }
}

// Singleton instance
const intervalManager = new IntervalManager();

module.exports = intervalManager;
