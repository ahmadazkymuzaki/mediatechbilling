const crypto = require('crypto');
const { getSetting } = require('./settingsManager');
const paymentGatewayConfig = require('./payment-gateways');

class PaymentGatewayManager {

    constructor() {
        this.gateways = {};
        this.activeGateway = null;
        this.configs = {};
        this._initGateways();
    }

    _initGateways() {
        this.gateways = {};
        this.configs = {};

        for (const id of paymentGatewayConfig.SUPPORTED_PROVIDERS) {
            const cfg = paymentGatewayConfig.getProviderConfig(id);
            this.configs[id] = cfg;
            if (!cfg || !cfg.enabled) {
                continue;
            }
            const validation = paymentGatewayConfig.validateProviderConfig(id, cfg);
            if (!validation.configured) {
                console.warn(`[PAYMENT_GATEWAY] ${id} is enabled but incomplete (${validation.missingFields.join(', ')}); skipping init`);
                continue;
            }
            try {
                if (id === 'midtrans') {
                    this.gateways.midtrans = new MidtransGateway(cfg);
                } else if (id === 'xendit') {
                    this.gateways.xendit = new XenditGateway(cfg);
                } else if (id === 'tripay') {
                    this.gateways.tripay = new TripayGateway(cfg);
                }
                console.log(`[PAYMENT_GATEWAY] ${id} initialized successfully (mode=${cfg.mode})`);
            } catch (error) {
                console.error(`[PAYMENT_GATEWAY] Failed to initialize ${id}:`, error.message);
            }
        }

        const active = paymentGatewayConfig.getActiveGatewayId();
        this.activeGateway = (active && this.gateways[active]) ? active : null;
    }

    getActiveGateway() {
        return this.activeGateway;
    }

    // Reload .env + operational metadata and reinitialize gateways safely without server restart
    reload() {
        try {
            paymentGatewayConfig.reloadEnvFromDisk();
        } catch (err) {
            console.error('[PAYMENT_GATEWAY] Failed reloading .env from disk:', err.message);
        }
        this._initGateways();
        return { active: this.activeGateway, initialized: Object.keys(this.gateways) };
    }

    async createPayment(invoice, gateway = null) {
        const selectedGateway = gateway || this.activeGateway;
        
        if (!selectedGateway) {
            throw new Error('No payment gateway is active');
        }
        
        if (!this.gateways[selectedGateway]) {
            throw new Error(`Gateway ${selectedGateway} is not initialized or not available`);
        }

        if (!this.configs[selectedGateway] || !this.configs[selectedGateway].enabled) {
            throw new Error(`Gateway ${selectedGateway} is not enabled`);
        }

        try {
            const result = await this.gateways[selectedGateway].createPayment(invoice);
            return {
                ...result,
                gateway: selectedGateway
            };
        } catch (error) {
            console.error(`Error creating payment with ${selectedGateway}:`, error.message);
            throw error;
        }
    }

    async createPaymentWithMethod(invoice, gateway = null, method = null, paymentType = 'invoice', customRef = null) {
        const selectedGateway = gateway || this.activeGateway;
        
        if (!selectedGateway || !this.gateways[selectedGateway]) {
            throw new Error(`Payment gateway ${selectedGateway} is not enabled or configured`);
        }

        if (!this.configs[selectedGateway] || !this.configs[selectedGateway].enabled) {
            throw new Error(`Gateway ${selectedGateway} is not enabled`);
        }

        try {
            console.log(`[PAYMENT_GATEWAY] Creating payment with gateway: ${selectedGateway}, method: ${method}, type: ${paymentType}`);
            let result;
            if (selectedGateway === 'tripay') {
                result = await this.gateways[selectedGateway].createPaymentWithMethod(invoice, method, paymentType, customRef);
            } else if (typeof this.gateways[selectedGateway].createPaymentWithMethod === 'function' && method && method !== 'all') {
                result = await this.gateways[selectedGateway].createPaymentWithMethod(invoice, method, paymentType);
            } else {
                result = await this.gateways[selectedGateway].createPayment(invoice, paymentType);
            }
            
            return {
                ...result,
                gateway: selectedGateway,
                payment_method: method
            };
        } catch (error) {
            console.error(`Error creating payment with ${selectedGateway} (method: ${method}):`, error);
            throw error;
        }
    }

    async handleWebhook(payload, gateway) {
        if (!this.gateways[gateway]) {
            throw new Error(`Gateway ${gateway} is not initialized or not available`);
        }

        try {
            // Support either raw body or { body, headers, rawBody }
            const body = payload && payload.body ? payload.body : payload;
            const headers = payload && payload.headers ? payload.headers : {};
            const rawBody = payload && payload.rawBody ? payload.rawBody : null;
            console.log(`[PAYMENT_GATEWAY] Processing webhook from ${gateway}`);

            const result = await this.gateways[gateway].handleWebhook(body, headers, rawBody);

            // Normalize the result to ensure consistent format
            const normalizedResult = {
                order_id: result.order_id || result.merchant_ref || result.external_id || body.order_id,
                status: result.status || body.status || 'pending',
                amount: result.amount || body.amount || body.gross_amount,
                payment_type: result.payment_type || body.payment_type || body.payment_method,
                fraud_status: result.fraud_status || body.fraud_status || 'accept',
                reference: result.reference || result.invoice_id || null
            };
            
            console.log(`[PAYMENT_GATEWAY] Normalized webhook result for ${gateway}: order_id=${normalizedResult.order_id}, status=${normalizedResult.status}`);
            return normalizedResult;
        } catch (error) {
            console.error(`[PAYMENT_GATEWAY] Error handling webhook from ${gateway}:`, error.message);
            throw error;
        }
    }

    getGatewayStatus() {
        const status = {};
        for (const id of paymentGatewayConfig.SUPPORTED_PROVIDERS) {
            const cfg = this.configs[id] || paymentGatewayConfig.getProviderConfig(id);
            const validation = paymentGatewayConfig.validateProviderConfig(id, cfg);
            status[id] = {
                enabled: Boolean(cfg && cfg.enabled),
                active: id === this.activeGateway,
                initialized: Boolean(this.gateways[id]),
                configured: validation.configured,
                mode: cfg ? cfg.mode : 'sandbox'
            };
        }
        return status;
    }

    async getAvailablePaymentMethods() {
        const methods = [];

        // Midtrans methods (if enabled & initialized)
        if (this.configs.midtrans && this.configs.midtrans.enabled && this.gateways.midtrans) {
            methods.push({
                gateway: 'midtrans',
                method: 'all',
                name: 'Kartu Kredit/Debit & E-Wallet',
                icon: 'bi-credit-card',
                color: 'primary'
            });
        }

        // Xendit methods (if enabled & initialized)
        if (this.configs.xendit && this.configs.xendit.enabled && this.gateways.xendit) {
            methods.push({
                gateway: 'xendit',
                method: 'all',
                name: 'Xendit Payment',
                icon: 'bi-credit-card-2-front',
                color: 'info'
            });
        }

        // Tripay methods (if enabled & initialized)
        if (this.configs.tripay && this.configs.tripay.enabled && this.gateways.tripay) {
            try {
                const tripayMethods = await this.gateways.tripay.getAvailablePaymentMethods();
                methods.push(...tripayMethods);
            } catch (error) {
                console.error('Error getting Tripay payment methods:', error.message);
                const defaultTripayMethods = [
                    { gateway: 'tripay', method: 'QRIS', name: 'QRIS', icon: 'bi-qr-code', color: 'info' },
                    { gateway: 'tripay', method: 'DANA', name: 'DANA', icon: 'bi-wallet2', color: 'success' },
                    { gateway: 'tripay', method: 'GOPAY', name: 'GoPay', icon: 'bi-wallet', color: 'warning' },
                    { gateway: 'tripay', method: 'OVO', name: 'OVO', icon: 'bi-phone', color: 'danger' },
                    { gateway: 'tripay', method: 'BRIVA', name: 'Bank BRI', icon: 'bi-bank', color: 'dark' },
                    { gateway: 'tripay', method: 'SHOPEEPAY', name: 'ShopeePay', icon: 'bi-bag', color: 'secondary' }
                ];
                methods.push(...defaultTripayMethods);
            }
        }

        return methods;
    }
}

class MidtransGateway {

    constructor(config) {
        if (!config || !config.server_key || !config.client_key) {
            throw new Error('Midtrans configuration is incomplete. Missing server_key or client_key.');
        }
        
        this.config = config;
        this.midtransClient = require('midtrans-client');
        this.snap = new this.midtransClient.Snap({
            isProduction: config.production,
            serverKey: config.server_key,
            clientKey: config.client_key
        });
    }

    async createPayment(invoice) {
        // Validate email to avoid Midtrans 400 on invalid format
        const email = (invoice.customer_email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(invoice.customer_email))
            ? invoice.customer_email
            : undefined;

        // Derive application base URL for callbacks (prefer config.base_url, fallback to settings)
        const hostSettingMid = getSetting('server_host', 'localhost');
        const hostMid = (hostSettingMid && String(hostSettingMid).trim()) || 'localhost';
        const portMid = getSetting('server_port', '3003');
        const defaultAppBaseMid = `http://${hostMid}${portMid ? `:${portMid}` : ''}`;
        const rawBaseMid = (this.config.base_url || defaultAppBaseMid || '').toString().trim();
        const appBaseUrlMid = rawBaseMid.replace(/\/+$/, '');

        const parameter = {
            transaction_details: {
                order_id: `INV-${invoice.invoice_number}`,
                gross_amount: parseInt(invoice.amount)
            },
            customer_details: {
                first_name: invoice.customer_name,
                phone: invoice.customer_phone || '',
                ...(email ? { email } : {})
            },
            item_details: [{
                id: invoice.package_id || 'PACKAGE-001',
                price: parseInt(invoice.amount),
                quantity: 1,
                name: invoice.package_name || 'Internet Package'
            }],
            callbacks: {
                finish: `${appBaseUrlMid}/payment/finish`,
                error: `${appBaseUrlMid}/payment/error`,
                pending: `${appBaseUrlMid}/payment/pending`
            }
        };

        const transaction = await this.snap.createTransaction(parameter);
        
        return {
            payment_url: transaction.redirect_url,
            token: transaction.token,
            order_id: parameter.transaction_details.order_id
        };
    }

    async handleWebhook(payload, _headers = {}) {
        try {
            const { timingSafeEqualStr } = require('../utils/securityConfig');
            // Verify signature in constant time
            if (!payload || !payload.order_id || !payload.status_code || !payload.gross_amount || !payload.signature_key) {
                throw new Error('Missing Midtrans webhook signature parameters');
            }
            const expectedSignature = crypto
                .createHash('sha512')
                .update(String(payload.order_id) + String(payload.status_code) + String(payload.gross_amount) + String(this.config.server_key || ''))
                .digest('hex');

            if (!timingSafeEqualStr(String(payload.signature_key), expectedSignature)) {
                throw new Error('Invalid signature');
            }

            // Map Midtrans status to our standard status (approve capture only if fraud_status is accept)
            let status = 'pending';
            const fraudStatus = payload.fraud_status || 'accept';
            if (payload.transaction_status === 'settlement') {
                status = 'success';
            } else if (payload.transaction_status === 'capture') {
                status = fraudStatus === 'accept' ? 'success' : 'pending';
            } else if (payload.transaction_status === 'pending') {
                status = 'pending';
            } else if (payload.transaction_status === 'deny' || payload.transaction_status === 'expire' || payload.transaction_status === 'cancel') {
                status = 'failed';
            }

            const result = {
                order_id: payload.order_id,
                status: status,
                amount: Number(payload.gross_amount),
                payment_type: payload.payment_type,
                fraud_status: fraudStatus
            };

            console.log(`[MIDTRANS] Webhook processed:`, result);
            return result;
        } catch (error) {
            console.error(`[MIDTRANS] Webhook error:`, error.message);
            throw error;
        }
    }
}

class XenditGateway {

    constructor(config) {
        if (!config || !config.api_key) {
            throw new Error('Xendit configuration is incomplete. Missing api_key.');
        }
        
        if (!config.api_key.startsWith('xnd_')) {
            throw new Error('Invalid Xendit API key. API key must start with "xnd_".');
        }
        
        this.config = config;
        const { Xendit } = require('xendit-node');
        this.xenditClient = new Xendit({
            secretKey: config.api_key
        });
    }

    async createPayment(invoice) {
        // Derive application base URL for redirects (prefer config.base_url, fallback to settings)
        const hostSettingXe = getSetting('server_host', 'localhost');
        const hostXe = (hostSettingXe && String(hostSettingXe).trim()) || 'localhost';
        const portXe = getSetting('server_port', '3003');
        const defaultAppBaseXe = `http://${hostXe}${portXe ? `:${portXe}` : ''}`;
        const rawBaseXe = (this.config.base_url || defaultAppBaseXe || '').toString().trim();
        const appBaseUrlXe = rawBaseXe.replace(/\/+$/, '');

        const invoiceData = {
            externalID: `INV-${invoice.invoice_number}`,
            amount: parseInt(invoice.amount),
            description: `Pembayaran ${invoice.package_name}`,
            customer: {
                givenNames: invoice.customer_name,
                email: invoice.customer_email || 'customer@example.com',
                mobileNumber: invoice.customer_phone || ''
            },
            successRedirectURL: `${appBaseUrlXe}/payment/success`,
            failureRedirectURL: `${appBaseUrlXe}/payment/failed`
        };

        const xenditInvoice = await this.xenditClient.Invoice.createInvoice(invoiceData);
        
        return {
            payment_url: xenditInvoice.invoice_url,
            token: xenditInvoice.id,
            order_id: invoiceData.externalID
        };
    }

    async handleWebhook(payload, headers = {}, rawBody = null) {
        try {
            const { timingSafeEqualStr } = require('../utils/securityConfig');
            if (!this.config.callback_token) {
                throw new Error('Xendit callback token not configured');
            }
            const headerToken = headers['x-callback-token'] || headers['X-Callback-Token'] || headers['X-CALLBACK-TOKEN'];
            if (!headerToken || !timingSafeEqualStr(String(headerToken), String(this.config.callback_token))) {
                throw new Error('Invalid callback token');
            }

            // Map Xendit status to our standard status
            let status = 'pending';
            if (payload.status === 'PAID') status = 'success';
            else if (payload.status === 'PENDING') status = 'pending';
            else if (payload.status === 'EXPIRED' || payload.status === 'FAILED') status = 'failed';

            const result = {
                order_id: payload.external_id,
                status: status,
                amount: payload.amount,
                payment_type: payload.payment_channel,
                invoice_id: payload.id
            };

            console.log(`[XENDIT] Webhook processed:`, result);
            return result;
        } catch (error) {
            console.error(`[XENDIT] Webhook error:`, error);
            throw error;
        }
    }
}

class TripayGateway {

    constructor(config) {
        if (!config || !config.api_key || !config.private_key || !config.merchant_code) {
            throw new Error('Tripay configuration is incomplete. Missing api_key, private_key, or merchant_code.');
        }
        
        this.config = config;
        // Use proper API base path for production and sandbox
        this.baseUrl = config.production ? 'https://tripay.co.id/api' : 'https://tripay.co.id/api-sandbox';
    }

    async createPayment(invoice, paymentType = 'invoice') {
        return this.createPaymentWithMethod(invoice, this.config.method || 'BRIVA', paymentType);
    }

    async createPaymentWithMethod(invoice, method, paymentType = 'invoice', customRef = null) {
        // Derive application base URL for callbacks
        const hostSetting = getSetting('server_host', 'localhost');
        const host = (hostSetting && String(hostSetting).trim()) || 'localhost';
        const port = getSetting('server_port', '3003');
        const defaultAppBase = `http://${host}${port ? `:${port}` : ''}`;
        const rawBase = (this.config.base_url || defaultAppBase || '').toString().trim();
        const baseNoSlash = rawBase.replace(/\/+$/, ''); // remove trailing slash
        if (!/^https?:\/\//i.test(baseNoSlash)) {
            throw new Error(`Invalid base_url for Tripay callbacks: "${rawBase}". Please set a full URL starting with http:// or https:// in settings (payment_gateway.tripay.base_url) or set valid server_host/server_port.`);
        }
        const appBaseUrl = baseNoSlash;

        // Use method from customer choice, not admin settings
        const selectedMethod = method || 'BRIVA'; // Default to BRIVA if no method specified
        console.log(`[TRIPAY] Creating payment with method: ${selectedMethod} (from customer choice: ${method})`);

        // Validate and sanitize customer data for Tripay
        const customerName = invoice.customer_name ? invoice.customer_name.trim() : 'Customer';
        const customerEmail = invoice.customer_email ? invoice.customer_email.trim() : 'customer@example.com';
        let customerPhone = invoice.customer_phone ? invoice.customer_phone.trim() : '';
        
        // Tripay has limits on customer name length (max ~50 characters)
        // Very long names cause "Internal service error"
        const sanitizedCustomerName = customerName.length > 50 ? customerName.substring(0, 47) + '...' : customerName;
        
        console.log(`[TRIPAY] Customer name sanitization: "${customerName}" -> "${sanitizedCustomerName}" (length: ${customerName.length} -> ${sanitizedCustomerName.length})`);
        
        // Penyesuaian format nomor telepon khusus beberapa metode e-wallet
        try {
            const digitsOnly = customerPhone.replace(/\D/g, '');
            if (String(selectedMethod).toUpperCase() === 'DANA') {
                // DANA cenderung lebih stabil dengan format lokal 08xxxxxxxxxx
                if (digitsOnly.startsWith('62')) {
                    customerPhone = '0' + digitsOnly.slice(2);
                } else if (!digitsOnly.startsWith('0') && digitsOnly.length >= 9) {
                    customerPhone = '0' + digitsOnly;
                } else {
                    customerPhone = digitsOnly;
                }

                // Enforce length between 10-13 digits for DANA
                const danaDigits = customerPhone.replace(/\D/g, '');
                if (danaDigits.length < 10) {
                    // pad conservatively by duplicating last digit
                    const padLen = 10 - danaDigits.length;
                    customerPhone = danaDigits + (danaDigits.slice(-1) || '0').repeat(padLen);
                } else if (danaDigits.length > 13) {
                    // trim to last 12 digits and ensure starts with 08
                    const last12 = danaDigits.slice(-12);
                    customerPhone = last12.startsWith('8') ? ('0' + last12) : ('0' + last12.replace(/^\d/, '8'));
                }
            } else {
                // Metode lain tetap gunakan nomor bersih (tanpa simbol), prioritaskan E164 sederhana tanpa +
                if (digitsOnly.startsWith('0')) {
                    customerPhone = '62' + digitsOnly.slice(1);
                } else {
                    customerPhone = digitsOnly;
                }
            }
        } catch (_) {
            // keep original customerPhone on parsing issues
        }

        const orderData = {
            method: selectedMethod,
            merchant_ref: customRef || `INV-${invoice.invoice_number}`,
            amount: parseInt(invoice.amount),
            customer_name: sanitizedCustomerName,
            customer_email: customerEmail,
            customer_phone: customerPhone,
            order_items: [{
                name: invoice.package_name || 'Internet Package',
                price: parseInt(invoice.amount),
                quantity: 1
            }],
            callback_url: paymentType === 'voucher' ? `${appBaseUrl}/voucher/payment-webhook` : `${appBaseUrl}/payment/webhook/tripay`,
            return_url: paymentType === 'voucher' ? `${appBaseUrl}/voucher/finish` : `${appBaseUrl}/payment/finish`
        };

        // Extra logging to debug DANA internal errors (safe fields only)
        if (String(selectedMethod).toUpperCase() === 'DANA') {
            console.log('[TRIPAY][DANA] Prepared order data:', {
                merchant_ref: orderData.merchant_ref,
                amount: orderData.amount,
                customer_name: orderData.customer_name,
                customer_phone: orderData.customer_phone,
                callback_url: orderData.callback_url,
                return_url: orderData.return_url
            });
        }

        // Tripay signature: HMAC SHA256 of merchant_code + merchant_ref + amount using private_key
        const rawSign = `${this.config.merchant_code}${orderData.merchant_ref}${orderData.amount}`;
        const signature = crypto
            .createHmac('sha256', this.config.private_key)
            .update(rawSign)
            .digest('hex');

        // Use axios for better stability on server environments (handles DNS/IPv6 better than built-in fetch)
        const axios = require('axios');
        
        try {
            const response = await axios.post(`${this.baseUrl}/transaction/create`, {
                merchant_code: this.config.merchant_code,
                ...orderData,
                signature: signature
            }, {
                headers: {
                    'Authorization': `Bearer ${this.config.api_key}`,
                    'Content-Type': 'application/json'
                }
            });

            const result = response.data;

            if (result.success) {
                return {
                    payment_url: result.data.checkout_url,
                    token: result.data.reference,
                    order_id: orderData.merchant_ref,
                    payment_data: result.data // Store full data for local checkout
                };
            } else {
                throw new Error(result.message || 'Failed to create payment');
            }
        } catch (error) {
            console.error('[TRIPAY] Request error:', error.response ? error.response.data : error.message);
            throw new Error(error.response && error.response.data && error.response.data.message ? error.response.data.message : error.message);
        }
    }

    async getAvailablePaymentMethods() {
        const axios = require('axios');
        try {
            // Get available payment channels from Tripay API
            const response = await axios.get(`${this.baseUrl}/merchant/payment-channel`, {
                headers: {
                    'Authorization': `Bearer ${this.config.api_key}`
                }
            });

            const result = response.data;
            
            if (!result.success) {
                throw new Error(result.message || 'Failed to get payment channels');
            }

            // Map Tripay channels to our format
            const methods = [];
            if (result.data && Array.isArray(result.data)) {
                result.data.forEach(channel => {
                    if (channel.active) {
                        let icon = 'bi-credit-card';
                        let color = 'primary';
                        
                        // Map specific icons and colors for known methods
                        switch (channel.code) {
                            case 'QRIS':
                                icon = 'bi-qr-code';
                                color = 'info';
                                break;
                            case 'DANA':
                                icon = 'bi-wallet2';
                                color = 'success';
                                break;
                            case 'GOPAY':
                                icon = 'bi-wallet';
                                color = 'warning';
                                break;
                            case 'OVO':
                                icon = 'bi-phone';
                                color = 'danger';
                                break;
                            case 'BRIVA':
                            case 'BNIVA':
                            case 'BSIVA':
                            case 'BRIVA':
                                icon = 'bi-bank';
                                color = 'dark';
                                break;
                            case 'SHOPEEPAY':
                                icon = 'bi-bag';
                                color = 'secondary';
                                break;
                            default:
                                if (channel.type === 'ewallet') {
                                    icon = 'bi-wallet';
                                    color = 'info';
                                } else if (channel.type === 'bank') {
                                    icon = 'bi-bank';
                                    color = 'primary';
                                }
                        }
                        
                        // Format fee for display
                        let feeDisplay = '';
                        if (channel.fee_customer) {
                            if (typeof channel.fee_customer === 'object') {
                                if (channel.fee_customer.flat && channel.fee_customer.flat > 0) {
                                    feeDisplay = `Rp ${parseInt(channel.fee_customer.flat).toLocaleString('id-ID')}`;
                                } else if (channel.fee_customer.percent && channel.fee_customer.percent > 0) {
                                    feeDisplay = `${channel.fee_customer.percent}%`;
                                } else {
                                    // Jika ada fee object tapi tidak ada nilai, tampilkan "Gratis"
                                    feeDisplay = 'Gratis';
                                }
                            } else if (channel.fee_customer !== 0 && channel.fee_customer !== '0') {
                                feeDisplay = channel.fee_customer.toString();
                            } else {
                                feeDisplay = 'Gratis';
                            }
                        } else {
                            // Jika tidak ada fee_customer, anggap gratis
                            feeDisplay = 'Gratis';
                        }

                        methods.push({
                            gateway: 'tripay',
                            method: channel.code,
                            name: require('../services/tripayChannelPrefs').label(channel.code, channel.name),
                            original_name: channel.name,
                            icon: icon,
                            color: color,
                            type: channel.type,
                            fee_customer: feeDisplay,
                            fee_detail: channel.fee_customer && typeof channel.fee_customer === 'object'
                                ? { flat: Number(channel.fee_customer.flat) || 0, percent: Number(channel.fee_customer.percent) || 0 }
                                : null,
                            logo_url: channel.icon_url || '',
                            fee_merchant: channel.fee_merchant,
                            minimum_amount: channel.minimum_amount,
                            maximum_amount: channel.maximum_amount
                        });
                    }
                });
            }
            
            console.log(`[TRIPAY] Found ${methods.length} active payment methods`);
            return methods;
        } catch (error) {
            console.error(`[TRIPAY] Error getting payment methods:`, error);
            throw error;
        }
    }

    async handleWebhook(payload, headers = {}, rawBody = null) {
        try {
            const { timingSafeEqualStr } = require('../utils/securityConfig');
            // Verify Tripay callback signature against raw request body when available
            const cbSig = headers['x-callback-signature'] || headers['X-Callback-Signature'] || headers['X-CALLBACK-SIGNATURE'];
            if (!cbSig || !this.config.private_key) {
                throw new Error('Missing Tripay callback signature or private key');
            }
            const signedPayload = rawBody ? rawBody : JSON.stringify(payload);
            const expected = crypto
                .createHmac('sha256', this.config.private_key)
                .update(signedPayload)
                .digest('hex');
            if (!timingSafeEqualStr(String(cbSig), expected)) {
                throw new Error('Invalid signature');
            }

            // Map Tripay status to our standard status
            let status = 'pending';
            if (payload.status === 'PAID') status = 'success';
            else if (payload.status === 'UNPAID') status = 'pending';
            else if (payload.status === 'EXPIRED' || payload.status === 'FAILED') status = 'failed';

            const result = {
                order_id: payload.merchant_ref,
                status: status,
                amount: payload.amount,
                payment_type: payload.payment_method,
                reference: payload.reference
            };

            console.log(`[TRIPAY] Webhook processed:`, result);
            return result;
        } catch (error) {
            console.error(`[TRIPAY] Webhook error:`, error);
            throw error;
        }
    }
}

module.exports = PaymentGatewayManager; 