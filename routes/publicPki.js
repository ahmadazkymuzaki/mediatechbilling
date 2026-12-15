/**
 * Public Read-Only PKI Endpoints (AIA CA Certificates, X.509v2 CRLs, and RFC 6960 OCSP Responder)
 *
 * Mounted at `/public/pki`:
 *  - GET  /public/pki/root-ca.cer     -> DER of Local Root CA (`application/pkix-cert`)
 *  - GET  /public/pki/issuing-ca.cer  -> DER of Local Issuing CA (`application/pkix-cert`)
 *  - GET  /public/pki/root-ca.crl     -> Signed X.509v2 DER CRL of Root CA (`application/pkix-crl`)
 *  - GET  /public/pki/issuing-ca.crl  -> Signed X.509v2 DER CRL of Issuing CA (`application/pkix-crl`)
 *  - POST /public/pki/ocsp/:tier      -> RFC 6960 DER OCSP Responder (`application/ocsp-response`)
 *  - GET  /public/pki/ocsp/:tier/:b64 -> RFC 6960 Annex A.1.1 HTTP GET OCSP Responder
 *
 * Strictly read-only, size-bounded (8 KB max OCSP request), zero outbound network calls (zero SSRF),
 * and exposes only public X.509 certificates, CRLs, and OCSP status responses.
 */
const express = require('express');
const router = express.Router();
const dsigService = require('../services/digitalSignature/digitalSignatureService');
const localPki = require('../services/digitalSignature/localPkiManager');

router.get('/root-ca.cer', async (req, res) => {
    try {
        await dsigService.ensureReady();
        const h = localPki.loadLocalPkiHierarchy();
        if (!h) return res.status(404).send('Local PKI not initialized');
        res.setHeader('Content-Type', 'application/pkix-cert');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        return res.send(h.root.der);
    } catch (_) {
        return res.status(500).end();
    }
});

router.get('/issuing-ca.cer', async (req, res) => {
    try {
        await dsigService.ensureReady();
        const h = localPki.loadLocalPkiHierarchy();
        if (!h) return res.status(404).send('Local PKI not initialized');
        res.setHeader('Content-Type', 'application/pkix-cert');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        return res.send(h.issuing.der);
    } catch (_) {
        return res.status(500).end();
    }
});

router.get('/root-ca.crl', async (req, res) => {
    try {
        await dsigService.ensureReady();
        const crlDer = localPki.getPublicCrlDer('root', []);
        if (!crlDer) return res.status(404).send('CRL not available');
        res.setHeader('Content-Type', 'application/pkix-crl');
        res.setHeader('Cache-Control', 'public, max-age=900');
        return res.send(crlDer);
    } catch (_) {
        return res.status(500).end();
    }
});

router.get('/issuing-ca.crl', async (req, res) => {
    try {
        await dsigService.ensureReady();
        const revokedItems = await dsigService.getRevokedLocalCertificateSerials();
        const crlDer = localPki.getPublicCrlDer('issuing', revokedItems);
        if (!crlDer) return res.status(404).send('CRL not available');
        res.setHeader('Content-Type', 'application/pkix-crl');
        res.setHeader('Cache-Control', 'public, max-age=900');
        return res.send(crlDer);
    } catch (_) {
        return res.status(500).end();
    }
});

const ocspRawParser = express.raw({
    type: ['application/ocsp-request', 'application/octet-stream', '*/*'],
    limit: '8kb'
});

router.post('/ocsp/:tier', ocspRawParser, async (req, res) => {
    const tier = req.params.tier === 'root' ? 'root' : (req.params.tier === 'issuing' ? 'issuing' : null);
    if (!tier) return res.status(404).end();
    try {
        await dsigService.ensureReady();
        const { knownSerials, revokedMap } = await dsigService.getLocalOcspSerialSets();
        const reqBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const respDer = localPki.handlePublicOcspRequest(tier, reqBuf, {
            knownSerials,
            revokedSerials: revokedMap
        });
        res.setHeader('Content-Type', 'application/ocsp-response');
        res.setHeader('Cache-Control', 'no-store');
        return res.send(respDer);
    } catch (_) {
        return res.status(500).end();
    }
});

router.get('/ocsp/:tier/*encoded', async (req, res) => {
    const tier = req.params.tier === 'root' ? 'root' : (req.params.tier === 'issuing' ? 'issuing' : null);
    if (!tier) return res.status(404).end();
    try {
        await dsigService.ensureReady();
        const rawParam = Array.isArray(req.params.encoded) ? req.params.encoded.join('/') : String(req.params.encoded || '');
        const encoded = decodeURIComponent(rawParam.trim());
        if (!encoded || encoded.length > 12000) return res.status(400).end();
        const reqBuf = Buffer.from(encoded, 'base64');
        const { knownSerials, revokedMap } = await dsigService.getLocalOcspSerialSets();
        const respDer = localPki.handlePublicOcspRequest(tier, reqBuf, {
            knownSerials,
            revokedSerials: revokedMap
        });
        res.setHeader('Content-Type', 'application/ocsp-response');
        res.setHeader('Cache-Control', 'public, max-age=300');
        return res.send(respDer);
    } catch (_) {
        return res.status(400).end();
    }
});

module.exports = router;
