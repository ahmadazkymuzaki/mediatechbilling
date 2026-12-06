const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const os = require('os');
const { getSettingsWithCache } = require('../config/settingsManager');

// Pre-generate 1MB buffer of random binary data to ensure fast zero-overhead download streaming
const CHUNK_SIZE = 1024 * 1024; // 1 MB
const RANDOM_BUFFER = crypto.randomBytes(CHUNK_SIZE);

/**
 * GET /api/speedtest/ip
 * Get Client IP & Server Info
 */
router.get('/ip', async (req, res) => {
    let clientIp = req.headers['x-forwarded-for'] ||
                   req.headers['x-real-ip'] ||
                   req.socket.remoteAddress ||
                   req.connection?.remoteAddress || '127.0.0.1';
    
    if (clientIp.includes(',')) {
        clientIp = clientIp.split(',')[0].trim();
    }
    clientIp = clientIp.replace('::ffff:', '');

    let settings = {};
    try {
        settings = getSettingsWithCache() || {};
    } catch (e) { }

    let ispName = settings.company_header || 'MediaTech Digital';
    let displayIp = clientIp;
    let city = 'Indonesia';

    // If local/private IP, attempt public IP lookup
    if (clientIp === '127.0.0.1' || clientIp.startsWith('192.168.') || clientIp.startsWith('10.') || clientIp.startsWith('172.16.')) {
        try {
            const axios = require('axios');
            const response = await axios.get('https://ipapi.co/json/', { timeout: 2500 });
            if (response.data && response.data.ip) {
                displayIp = response.data.ip;
                ispName = response.data.org || response.data.asn || ispName;
                city = `${response.data.city || ''}, ${response.data.country_name || 'Indonesia'}`;
            }
        } catch (e) {
            // fallback to default
        }
    }

    const serverName = settings.company_header || process.env.APP_NAME || 'MediaTech High-Speed Server';
    const serverLocation = settings.company_address || 'Surabaya, Indonesia';

    res.json({
        ip: displayIp,
        clientIp: displayIp,
        isp: ispName,
        server: {
            name: serverName,
            location: serverLocation,
            hostname: os.hostname()
        }
    });
});

/**
 * GET /api/speedtest/ping
 * Fast endpoint for measuring latency & jitter
 */
router.get('/ping', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.status(200).send('pong');
});

/**
 * GET /api/speedtest/download
 * High-throughput binary stream download endpoint
 * Query params: size (in MB, default: 10MB, max: 100MB)
 */
router.get('/download', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="speedtest.dat"');
    res.setHeader('Access-Control-Allow-Origin', '*');

    // Requested size in MB, default to 25MB if unspecified
    let requestedMb = parseInt(req.query.size) || 25;
    if (requestedMb < 1) requestedMb = 1;
    if (requestedMb > 100) requestedMb = 100;

    const totalBytes = requestedMb * CHUNK_SIZE;
    res.setHeader('Content-Length', totalBytes);

    let written = 0;
    const writeChunk = () => {
        let canWrite = true;
        while (written < totalBytes && canWrite) {
            const remaining = totalBytes - written;
            const chunkSize = Math.min(CHUNK_SIZE, remaining);
            const chunk = (chunkSize === CHUNK_SIZE) ? RANDOM_BUFFER : RANDOM_BUFFER.subarray(0, chunkSize);
            written += chunkSize;
            canWrite = res.write(chunk);
        }

        if (written < totalBytes) {
            res.once('drain', writeChunk);
        } else {
            res.end();
        }
    };

    writeChunk();
});

/**
 * POST /api/speedtest/upload
 * Zero-overhead upload test endpoint (discards data stream as it arrives)
 */
router.post('/upload', (routerReq, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Access-Control-Allow-Origin', '*');

    let totalBytesReceived = 0;
    const startTime = Date.now();

    routerReq.on('data', (chunk) => {
        totalBytesReceived += chunk.length;
    });

    routerReq.on('end', () => {
        const durationMs = Date.now() - startTime;
        res.status(200).json({
            status: 'ok',
            bytesReceived: totalBytesReceived,
            durationMs: durationMs
        });
    });

    routerReq.on('error', (err) => {
        console.error('Speedtest upload stream error:', err);
        res.status(500).json({ error: 'Upload streaming error' });
    });
});

/**
 * POST /api/speedtest/telemetry
 * Optional telemetry endpoint to save results
 */
router.post('/telemetry', (req, res) => {
    const { ping, jitter, download, upload, ip, server } = req.body;
    console.log(`⚡ Speedtest Result: Ping: ${ping}ms | Jitter: ${jitter}ms | DL: ${download} Mbps | UL: ${upload} Mbps (IP: ${ip})`);
    res.json({ success: true });
});

module.exports = router;
