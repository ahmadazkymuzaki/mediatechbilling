const axios = require('axios');
const logger = require('./logger');
const { normalizePhone } = require('../utils/phone');

class WhatsAppWablas {
    constructor() {
        this.apiToken = null;
        this.secretKey = null;
        this.baseUrl = 'https://tegal.wablas.com'; // Default URL
        this.isConnected = false;
        this.phoneNumber = null;
        this.deviceId = null;
    }

    /**
     * Initialize Wablas API with credentials
     */
    initialize(config) {
        this.apiToken = config.apiToken || config.api_token || '';
        this.secretKey = config.secretKey || config.secret_key || '';
        this.baseUrl = config.baseUrl || config.base_url || 'https://tegal.wablas.com';

        if (!this.apiToken) {
            logger.warn('WhatsApp Wablas: Missing api_token in config');
            return false;
        }

        logger.info(`WhatsApp Wablas initialized with token: ${this.apiToken.substring(0, 5)}...`);
        return true;
    }

    /**
     * Connect/Verify Wablas API connection
     */
    async connect() {
        try {
            const cleanBaseUrl = this.baseUrl.replace(/\/+$/, '');
            // Verify credentials by getting device info
            // Documentation says: GET https://tegal.wablas.com/api/device/info?token=$token
            const response = await axios.get(
                `${cleanBaseUrl}/api/device/info`,
                {
                    params: {
                        token: this.apiToken
                    }
                }
            );

            if (response.data && response.data.status === true) {
                this.isConnected = response.data.data.status === 'connected';
                this.phoneNumber = response.data.data.sender;
                this.deviceId = response.data.data.serial;
                logger.info(`WhatsApp Wablas connection status: ${response.data.data.status} for ${this.phoneNumber}`);
                return true;
            }

            logger.error('WhatsApp Wablas verification failed:', response.data.message || 'Unknown error');
            return false;
        } catch (error) {
            logger.error('WhatsApp Wablas connection failed:', error.message);
            this.isConnected = false;
            return false;
        }
    }

    /**
     * Send text message
     */
    async sendMessage(phoneNumber, message) {
        try {
            const formattedPhone = this.formatPhoneNumber(phoneNumber);
            
            // POST https://tegal.wablas.com/api/send-message
            // Headers: Authorization: token.secret_key
            const cleanBaseUrl = this.baseUrl.replace(/\/+$/, '');
            const response = await axios.post(
                `${cleanBaseUrl}/api/send-message`,
                {
                    phone: formattedPhone,
                    message: message,
                    isGroup: phoneNumber.endsWith('@g.us') ? 'true' : 'false'
                },
                {
                    headers: {
                        'Authorization': this.secretKey ? `${this.apiToken}.${this.secretKey}` : this.apiToken,
                        'Content-Type': 'application/json'
                    }
                }
            );

            if (response.data && response.data.status === true) {
                const msgId = response.data.data?.messages?.[0]?.id;
                logger.info(`WhatsApp Wablas: Message sent to ${formattedPhone}, ID: ${msgId}`);
                return { success: true, messageId: msgId };
            }

            return { success: false, error: response.data.message || 'Unknown error from Wablas' };
        } catch (error) {
            logger.error('WhatsApp Wablas: Failed to send message:', error.response?.data || error.message);
            return { success: false, error: error.message };
        }
    }

    /**
     * Send media message (image, document, etc.)
     */
    async sendMedia(phoneNumber, mediaUrl, mediaType = 'image', caption = '') {
        try {
            const formattedPhone = this.formatPhoneNumber(phoneNumber);
            let endpoint = '/api/send-image'; // Default
            let payloadKey = 'image';

            if (mediaType === 'document') {
                endpoint = '/api/send-document';
                payloadKey = 'document';
            } else if (mediaType === 'video') {
                endpoint = '/api/send-video';
                payloadKey = 'video';
            } else if (mediaType === 'audio') {
                endpoint = '/api/send-audio';
                payloadKey = 'audio';
            }

            const cleanBaseUrl = this.baseUrl.replace(/\/+$/, '');
            const response = await axios.post(
                `${cleanBaseUrl}${endpoint}`,
                {
                    phone: formattedPhone,
                    [payloadKey]: mediaUrl,
                    caption: caption,
                    isGroup: phoneNumber.endsWith('@g.us') ? 'true' : 'false'
                },
                {
                    headers: {
                        'Authorization': this.secretKey ? `${this.apiToken}.${this.secretKey}` : this.apiToken,
                        'Content-Type': 'application/json'
                    }
                }
            );

            if (response.data && response.data.status === true) {
                const msgId = response.data.data?.messages?.[0]?.id;
                logger.info(`WhatsApp Wablas: Media sent to ${formattedPhone}, ID: ${msgId}`);
                return { success: true, messageId: msgId };
            }

            return { success: false, error: response.data.message || 'Unknown error from Wablas' };
        } catch (error) {
            logger.error('WhatsApp Wablas: Failed to send media:', error.response?.data || error.message);
            return { success: false, error: error.message };
        }
    }

    /**
     * Format phone number for Wablas (must start with country code without +)
     */
    formatPhoneNumber(phoneNumber) {
        if (!phoneNumber) return '';
        
        // If it's a group JID, return as is
        if (phoneNumber.endsWith('@g.us')) {
            return phoneNumber;
        }

        return normalizePhone(phoneNumber);
    }

    /**
     * Get connection status
     */
    getStatus() {
        return {
            connected: this.isConnected,
            phoneNumber: this.phoneNumber,
            deviceId: this.deviceId,
            provider: 'wablas',
            status: this.isConnected ? 'connected' : 'disconnected'
        };
    }

    /**
     * Disconnect (Not really applicable for API, but for consistency)
     */
    disconnect() {
        this.isConnected = false;
        logger.info('WhatsApp Wablas session cleared locally');
    }
}

// Create singleton instance
const wablasAPI = new WhatsAppWablas();

module.exports = wablasAPI;
