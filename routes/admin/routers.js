const express = require('express');
const router = express.Router();
const routerController = require('../../controllers/routerController');
const { adminAuth } = require('../adminAuth');

/**
 * Router Management Routes
 */

// GET: List all routers
router.get('/', adminAuth, (req, res) => routerController.getRouters(req, res));

// POST: Add a new router
router.post('/add', adminAuth, (req, res) => routerController.addRouter(req, res));

// POST: Edit an existing router
router.post('/edit/:id', adminAuth, (req, res) => routerController.editRouter(req, res));

// POST: Delete a router
router.post('/delete/:id', adminAuth, (req, res) => routerController.deleteRouter(req, res));

// POST: Test connection to a router (AJAX)
router.post('/test-connection', adminAuth, (req, res) => routerController.testConnection(req, res));

// GET: Check router status (AJAX)
router.get('/:id/status', adminAuth, (req, res) => routerController.checkRouterStatus(req, res));

// POST: Save global router settings (user_auth_mode)
router.post('/settings', adminAuth, (req, res) => routerController.saveSettings(req, res));

module.exports = router;
