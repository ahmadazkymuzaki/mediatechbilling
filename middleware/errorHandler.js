const logger = require('../config/logger');
const auditService = require('../services/auditService');

/**
 * Format Response Middleware
 * Mengintercept res.json untuk memastikan setiap response API memiliki format { success, data, message }
 */
const responseFormatter = (req, res, next) => {
    const originalJson = res.json;

    res.json = function (body) {
        // Jangan intercept jika response murni berupa standard error express/buffer
        if (Buffer.isBuffer(body)) {
            return originalJson.call(this, body);
        }

        // Cek jika body sudah merupakan objek JSON dengan key 'success' atau DataTables format
        if (body && typeof body === 'object' && ('success' in body || 'draw' in body || 'recordsFiltered' in body)) {
            if (!('success' in body)) body.success = true;
            // Pastikan field data dan message selalu ada
            if (!('data' in body)) body.data = [];
            if (!('message' in body)) body.message = body.success ? 'Success' : 'Error';
            return originalJson.call(this, body);
        }

        // Tentukan status success berdasarkan HTTP status code
        const isSuccess = res.statusCode >= 200 && res.statusCode < 300;
        
        // Format ulang body agar seragam
        const formattedResponse = {
            success: isSuccess,
            data: [],
            message: isSuccess ? 'Success' : 'Terjadi kesalahan sistem'
        };

        if (body !== null && typeof body === 'object') {
            if (Array.isArray(body)) {
                formattedResponse.data = body;
            } else {
                // Ekstrak properti yang ada
                if ('data' in body) {
                    formattedResponse.data = body.data;
                } else if (!('message' in body && Object.keys(body).length === 1)) {
                    // Jika body adalah object murni selain sekedar { message: '...' }
                    formattedResponse.data = [body];
                }

                if ('message' in body) {
                    formattedResponse.message = body.message;
                } else if ('error' in body && !isSuccess) {
                    formattedResponse.message = body.error;
                }
            }
        } else if (body !== undefined && body !== null) {
            if (!isSuccess && typeof body === 'string') {
                formattedResponse.message = body;
            } else {
                formattedResponse.data = [body];
            }
        }

        return originalJson.call(this, formattedResponse);
    };

    // Helper untuk response sukses (opsional untuk routes baru)
    res.sendSuccess = (data = [], message = 'Success') => {
        return res.json({
            success: true,
            data: data,
            message: message
        });
    };

    // Helper untuk response error (opsional untuk routes baru)
    res.sendError = (error, statusCode = 500, message = 'Terjadi kesalahan sistem') => {
        const errorMsg = error instanceof Error ? error.message : (error || message);
        return res.status(statusCode).json({
            success: false,
            data: [],
            message: errorMsg
        });
    };

    next();
};

/**
 * Central Error Handler Middleware
 * Menangani error secara terpusat untuk semua route
 */
const errorHandler = (err, req, res, next) => {
    logger.error(`❌ [Central Error Handler] ${err.message}`, {
        path: req.originalUrl,
        method: req.method,
        stack: err.stack
    });

    const statusCode = err.statusCode || 500;
    const isSqlite = /SQLITE|database/i.test(String(err.code || err.message || ''));
    auditService.logSystemEvent({
        req,
        service: isSqlite ? 'SQLITE_DATABASE' : 'APPLICATION',
        category: isSqlite ? 'DATABASE' : 'APPLICATION',
        event: statusCode >= 500 ? 'UNHANDLED_HTTP_ERROR' : 'HTTP_REQUEST_ERROR',
        severity: statusCode >= 500 ? 'ERROR' : 'WARNING',
        errorCode: err.code || `HTTP_${statusCode}`,
        status: 'FAILED',
        message: `${req.method} ${req.originalUrl}: ${err.message || 'Unhandled error'}`,
        stackTrace: err,
        metadata: { statusCode, method: req.method, path: req.originalUrl }
    }).catch(() => {});

    const isProduction = process.env.NODE_ENV === 'production';
    const message = (statusCode >= 500 && isProduction)
        ? 'Terjadi kesalahan internal pada server'
        : (err.message || 'Internal Server Error');

    if (res.headersSent) {
        return next(err);
    }

    // Response diformat dan dikirim. Karena res.json sudah di-intercept di atas,
    // formatnya akan otomatis diatur dengan rapi.
    res.status(statusCode).json({
        success: false,
        data: [],
        message: message
    });
};

/**
 * Utility wrapper untuk async routes 
 * Mengalihkan Unhandled Promise Rejections ke next(err)
 */
const catchAsync = (fn) => {
    return (req, res, next) => {
        Promise.resolve(fn(req, res, next)).catch(next);
    };
};

module.exports = {
    responseFormatter,
    errorHandler,
    catchAsync
};
