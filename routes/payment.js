const invoiceBalance = require('../services/invoiceBalance');
const express = require('express');
const router = express.Router();
const billingManager = require('../config/billing');
const serviceSuspension = require('../config/serviceSuspension');
const { adminAuth } = require('./adminAuth');
const { publicApiRateLimit } = require('../middleware/security');
const auditService = require('../services/auditService');

// Check if current session/user may create or view payment for a given invoice
async function canAccessInvoicePayment(req, invoice) {
    if (req.session && req.session.isAdmin) return true;
    if (req.session && req.session.agentId) return true;
    if (req.session && req.session.collectorToken) return true;
    if (req.session && req.session.cashierToken) return true;
    if (req.session && req.session.phone) {
        const cust = await billingManager.getCustomerByPhone(req.session.phone);
        if (cust && Number(cust.id) === Number(invoice.customer_id)) return true;
    }
    if (req.session && req.session.customer_username && !req.session.customer_username.startsWith('temp_')) {
        const cust = await billingManager.getCustomerByUsername(req.session.customer_username);
        if (cust && Number(cust.id) === Number(invoice.customer_id)) return true;
    }
    if (req.session && Number(req.session.detected_customer_id) === Number(invoice.customer_id)) {
        return true;
    }
    if (req.session && Array.isArray(req.session.quickPayAllowedCustomerIds) &&
        req.session.quickPayAllowedCustomerIds.includes(Number(invoice.customer_id))) {
        return true;
    }
    return false;
}

// Load settings
function loadSettings() {
    try {
        const { getSettingsWithCache } = require('../config/settingsManager');
        return getSettingsWithCache();
    } catch (error) {
        console.error('Error loading settings:', error);
        return {};
    }
}

// Create online payment
router.post('/create', publicApiRateLimit, async (req, res) => {
    try {
        const { invoice_id, gateway } = req.body;
        
        if (!invoice_id) {
            return res.status(400).json({
                success: false,
                message: 'Invoice ID is required'
            });
        }
        
        // Fetch invoice to perform ownership and gateway validations
        let invoice;
        try {
            invoice = await billingManager.getInvoiceById(invoice_id);
        } catch (e) {
            return res.status(500).json({ success: false, message: 'Failed to load invoice' });
        }
        if (!invoice) {
            return res.status(404).json({ success: false, message: 'Invoice not found' });
        }

        const authorized = await canAccessInvoicePayment(req, invoice);
        if (!authorized) {
            return res.status(403).json({
                success: false,
                message: 'Akses ditolak. Cek tagihan atau login terlebih dahulu.'
            });
        }

        // Check if invoice is already paid
        if (invoice.status === 'paid') {
            return res.status(400).json({
                success: false,
                message: 'Invoice sudah dibayar'
            });
        }

        // Note: Tripay minimum amount validation removed for production
        // In production mode, Tripay doesn't have minimum amount restriction

        const { method } = req.body;
        // Quick Pay mengirim scope: satu bulan (tertua) atau semua tagihan terbuka
        const scope = ['single', 'all'].includes(req.body.scope) ? req.body.scope : null;
        if (scope) {
            const open = await invoiceBalance.openInvoices(billingManager.db, invoice.customer_id);
            const anchor = scope === 'all' ? open[open.length - 1] : open[0];
            if (!anchor || anchor.id !== invoice.id) {
                return res.status(409).json({ success: false, message: 'Daftar tagihan berubah. Silakan cek tagihan lagi.' });
            }
        }
        let result;

        if (method && method !== 'all') {
            result = await billingManager.createOnlinePaymentWithMethod(invoice_id, gateway, method, 'invoice', null, null, scope);
        } else {
            result = await billingManager.createOnlinePayment(invoice_id, gateway, scope);
        }
        
        res.json({
            success: true,
            message: 'Payment created successfully',
            data: result
        });
    } catch (error) {
        console.error('Error creating payment:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to create payment'
        });
    }
});

// Payment webhook handlers
router.post('/webhook/midtrans', async (req, res) => {
    try {
        const result = await billingManager.handlePaymentWebhook({ body: req.body, headers: req.headers, rawBody: req.rawBody }, 'midtrans');
        console.log('✅ Midtrans webhook processed successfully:', result);
        auditService.logActivity({
            req,
            actor: { actorType: 'integration', actorRole: 'System', actorId: 'midtrans', actorName: 'Midtrans Webhook' },
            action: 'WEBHOOK_PAYMENT',
            module: 'PAYMENT',
            resourceType: 'PAYMENT_GATEWAY',
            resourceId: String(req.body?.order_id || result?.invoice_id || 'midtrans'),
            description: `Webhook Midtrans diproses: ${result?.message || 'OK'}`,
            afterData: { order_id: req.body?.order_id, status: req.body?.transaction_status, amount: req.body?.gross_amount }
        }).catch(() => {});
        res.status(200).json(result);
    } catch (error) {
        console.error('❌ Midtrans webhook error:', error.message);
        const statusCode = /signature|token/i.test(error.message) ? 401 : 400;
        auditService.logSecurityIncident({
            req,
            eventType: statusCode === 401 ? 'INVALID_PAYMENT_SIGNATURE' : 'PAYMENT_WEBHOOK_FAILED',
            severity: /underpayment|signature|token/i.test(error.message) ? 'HIGH' : 'WARNING',
            riskScore: /underpayment|signature|token/i.test(error.message) ? 85 : 55,
            actorType: 'integration',
            actorRole: 'Anonymous',
            targetResource: `webhook:midtrans:${req.body?.order_id || ''}`,
            description: `Midtrans webhook rejected: ${error.message}`,
            status: 'BLOCKED'
        }).catch(() => {});
        res.status(statusCode).json({
            success: false,
            message: 'Webhook validation failed'
        });
    }
});

router.post('/webhook/xendit', async (req, res) => {
    try {
        const result = await billingManager.handlePaymentWebhook({ body: req.body, headers: req.headers, rawBody: req.rawBody }, 'xendit');
        console.log('✅ Xendit webhook processed successfully:', result);
        auditService.logActivity({
            req,
            actor: { actorType: 'integration', actorRole: 'System', actorId: 'xendit', actorName: 'Xendit Webhook' },
            action: 'WEBHOOK_PAYMENT',
            module: 'PAYMENT',
            resourceType: 'PAYMENT_GATEWAY',
            resourceId: String(req.body?.external_id || result?.invoice_id || 'xendit'),
            description: `Webhook Xendit diproses: ${result?.message || 'OK'}`
        }).catch(() => {});
        res.status(200).json(result);
    } catch (error) {
        console.error('❌ Xendit webhook error:', error.message);
        const statusCode = /signature|token/i.test(error.message) ? 401 : 400;
        auditService.logSecurityIncident({
            req,
            eventType: statusCode === 401 ? 'INVALID_PAYMENT_SIGNATURE' : 'PAYMENT_WEBHOOK_FAILED',
            severity: /underpayment|signature|token/i.test(error.message) ? 'HIGH' : 'WARNING',
            riskScore: /underpayment|signature|token/i.test(error.message) ? 85 : 55,
            actorType: 'integration',
            actorRole: 'Anonymous',
            targetResource: `webhook:xendit:${req.body?.external_id || ''}`,
            description: `Xendit webhook rejected: ${error.message}`,
            status: 'BLOCKED'
        }).catch(() => {});
        res.status(statusCode).json({
            success: false,
            message: 'Webhook validation failed'
        });
    }
});

router.post('/webhook/tripay', async (req, res) => {
    try {
        // Check if this is a voucher payment based on order_id pattern
        const orderId = String(req.body.order_id || req.body.merchant_ref || '');
        const isVoucherPayment = orderId.includes('VCR-') || orderId.includes('VOUCHER-');
        
        if (isVoucherPayment) {
            console.log('🎫 Detected voucher payment, processing voucher webhook');
            
            // Import voucher webhook handler function directly
            const { handleVoucherWebhook } = require('./publicVoucher');
            
            try {
                const result = await handleVoucherWebhook(req.body, req.headers, req.rawBody);
                console.log('🎫 Voucher webhook response:', result);
                auditService.logActivity({
                    req,
                    actor: { actorType: 'integration', actorRole: 'System', actorId: 'tripay', actorName: 'Tripay Webhook' },
                    action: 'WEBHOOK_VOUCHER_PAYMENT',
                    module: 'PAYMENT',
                    resourceType: 'VOUCHER',
                    resourceId: orderId || 'tripay',
                    description: `Webhook Tripay voucher diproses`
                }).catch(() => {});
                res.status(200).json(result);
            } catch (voucherError) {
                console.error('🎫 Voucher webhook error:', voucherError.message);
                const statusCode = /signature|token/i.test(voucherError.message) ? 401 : 400;
                auditService.logSecurityIncident({
                    req,
                    eventType: statusCode === 401 ? 'INVALID_PAYMENT_SIGNATURE' : 'PAYMENT_WEBHOOK_FAILED',
                    severity: 'HIGH',
                    riskScore: 80,
                    actorType: 'integration',
                    actorRole: 'Anonymous',
                    targetResource: `webhook:tripay:${orderId}`,
                    description: `Tripay voucher webhook rejected: ${voucherError.message}`,
                    status: 'BLOCKED'
                }).catch(() => {});
                res.status(statusCode).json({
                    success: false,
                    message: 'Voucher webhook validation failed'
                });
            }
        } else {
            console.log('💰 Processing invoice payment');
            const result = await billingManager.handlePaymentWebhook({ body: req.body, headers: req.headers, rawBody: req.rawBody }, 'tripay');
            auditService.logActivity({
                req,
                actor: { actorType: 'integration', actorRole: 'System', actorId: 'tripay', actorName: 'Tripay Webhook' },
                action: 'WEBHOOK_PAYMENT',
                module: 'PAYMENT',
                resourceType: 'PAYMENT_GATEWAY',
                resourceId: orderId || 'tripay',
                description: `Webhook Tripay invoice diproses`
            }).catch(() => {});
            res.status(200).json(result);
        }
    } catch (error) {
        console.error('Universal webhook error:', error.message);
        const statusCode = /signature|token/i.test(error.message) ? 401 : 400;
        auditService.logSecurityIncident({
            req,
            eventType: statusCode === 401 ? 'INVALID_PAYMENT_SIGNATURE' : 'PAYMENT_WEBHOOK_FAILED',
            severity: /underpayment|signature|token/i.test(error.message) ? 'HIGH' : 'WARNING',
            riskScore: 80,
            actorType: 'integration',
            actorRole: 'Anonymous',
            targetResource: 'webhook:tripay',
            description: `Tripay webhook rejected: ${error.message}`,
            status: 'BLOCKED'
        }).catch(() => {});
        res.status(statusCode).json({
            success: false,
            message: 'Webhook validation failed'
        });
    }
});

// Manual payment processing (Admin only)
router.post('/manual-process', adminAuth, async (req, res) => {
    try {
        const { invoice_id, payment_method, reference_number, notes } = req.body;
        
        if (!invoice_id) {
            return res.status(400).json({
                success: false,
                message: 'Invoice ID is required'
            });
        }

        // Get invoice details
        const invoice = await billingManager.getInvoiceById(invoice_id);
        if (!invoice) {
            return res.status(404).json({
                success: false,
                message: 'Invoice not found'
            });
        }

        // Check if invoice is already paid
        if (invoice.status === 'paid') {
            return res.status(400).json({
                success: false,
                message: 'Invoice is already paid'
            });
        }

        // Process payment via Waterfall
        const totalAmount = await invoiceBalance.payable(billingManager.db, invoice);

        const result = await billingManager.processWaterfallPayment({
            customerId: invoice.customer_id,
            amount: totalAmount,
            paymentMethod: payment_method || 'manual',
            notes: notes || 'Manual payment processing via web',
            adminName: 'System',
            referenceNumber: reference_number || `MANUAL_${Date.now()}`
        });

        const lastPaymentId = result.processedInvoices.length > 0 ? result.processedInvoices[result.processedInvoices.length - 1].id : null;
        
        if (result && result.success) {
            // Get customer info for notification
            const customer = await billingManager.getCustomerById(invoice.customer_id);
            
            // Send WhatsApp notification
            try {
                await billingManager.sendPaymentSuccessNotification(customer, invoice, totalAmount);
            } catch (notificationError) {
                console.error('Error sending notification:', notificationError);
            }
            
            res.json({
                success: true,
                message: 'Payment processed successfully via Waterfall',
                data: {
                    payment_id: lastPaymentId,
                    invoice_id: invoice_id,
                    status: 'paid',
                    payment_method: payment_method || 'manual'
                }
            });

            // Attempt immediate restore if eligible
            try {
                const refreshedCustomer = await billingManager.getCustomerById(invoice.customer_id);
                if (refreshedCustomer && refreshedCustomer.status === 'suspended') {
                    const customerInvoices = await billingManager.getInvoicesByCustomer(invoice.customer_id);
                    const unpaid = customerInvoices.filter(i => i.status === 'unpaid' || i.status === 'partial');
                    if (unpaid.length === 0) {
                        await serviceSuspension.restoreCustomerService(refreshedCustomer);
                    }
                }
            } catch (restoreErr) {
                console.error('Immediate restore check failed:', restoreErr);
            }
        } else {
            res.status(500).json({
                success: false,
                message: 'Failed to process payment'
            });
        }
    } catch (error) {
        console.error('Error in manual payment processing:', error);
        res.status(500).json({
            success: false,
            message: error.message || 'Failed to process payment'
        });
    }
});

// Check payment status
router.get('/status/:invoice_id', publicApiRateLimit, async (req, res) => {
    try {
        const { invoice_id } = req.params;
        
        const invoice = await billingManager.getInvoiceById(invoice_id);
        if (!invoice) {
            return res.status(404).json({
                success: false,
                message: 'Invoice not found'
            });
        }

        const authorized = await canAccessInvoicePayment(req, invoice);
        if (!authorized) {
            return res.status(403).json({
                success: false,
                message: 'Akses ditolak'
            });
        }

        // Get payment transactions
        const transactions = await billingManager.getPaymentTransactions(invoice_id);
        
        res.json({
            success: true,
            data: {
                invoice: {
                    id: invoice.id,
                    invoice_number: invoice.invoice_number,
                    amount: invoice.amount,
                    status: invoice.status,
                    due_date: invoice.due_date,
                    payment_method: invoice.payment_method,
                    payment_gateway: invoice.payment_gateway,
                    payment_status: invoice.payment_status
                },
                transactions: transactions,
                is_paid: invoice.status === 'paid'
            }
        });
    } catch (error) {
        console.error('Error checking payment status:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to check payment status'
        });
    }
});

// Payment callback pages
router.get('/finish', (req, res) => {
    const settings = loadSettings();
    res.render('customer/billing/payment-finish', {
        title: 'Payment Finish',
        appSettings: settings,
        status: req.query.status || 'success',
        order_id: req.query.order_id,
        transaction_status: req.query.transaction_status
    });
});

router.get('/error', (req, res) => {
    const settings = loadSettings();
    res.render('customer/billing/payment-error', {
        title: 'Payment Error',
        appSettings: settings,
        error_message: req.query.error_message || 'Payment failed'
    });
});

router.get('/pending', (req, res) => {
    const settings = loadSettings();
    res.render('customer/billing/payment-pending', {
        title: 'Payment Pending',
        appSettings: settings,
        order_id: req.query.order_id
    });
});

// Get payment transactions (Admin only)
router.get('/transactions', adminAuth, async (req, res) => {
    try {
        const { invoice_id } = req.query;
        const transactions = await billingManager.getPaymentTransactions(invoice_id);
        
        res.json({
            success: true,
            data: transactions
        });
    } catch (error) {
        console.error('Error getting transactions:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to retrieve transactions'
        });
    }
});

// Get gateway status (Admin only)
router.get('/gateway-status', adminAuth, async (req, res) => {
    try {
        const status = await billingManager.getGatewayStatus();
        
        res.json({
            success: true,
            data: status
        });
    } catch (error) {
        console.error('Error getting gateway status:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to get gateway status'
        });
    }
});

module.exports = router; 