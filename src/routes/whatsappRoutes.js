const express = require('express');
const router = express.Router();
const internalAuth = require('../middleware/internalAuth');
const auth = require('../middleware/authMiddleware');
const controller = require('../controllers/whatsappController');

// n8n encaminha o webhook account_update da Meta (x-api-key)
router.post('/webhooks/account-update', internalAuth, controller.accountUpdate);
router.post('/accounts/onboard', internalAuth, controller.onboard);

// Painel admin (JWT, user_role = admin)
router.get('/accounts', auth, controller.list);
router.post('/accounts/:id/link', auth, controller.link);
router.post('/accounts/:id/refresh', auth, controller.refresh);
router.post('/accounts/:id/sync-app-data', auth, controller.syncAppData);

module.exports = router;
