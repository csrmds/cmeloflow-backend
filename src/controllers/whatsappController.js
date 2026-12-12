const whatsappService = require('../services/whatsappService');
const response = require('../utils/response');

const isAdmin = (req) => req.user?.user_role === 'admin';

// POST /whatsapp/webhooks/account-update  (n8n via x-api-key)
// Corpo: payload da Meta encaminhado como veio (entry[].changes[]) ou só o "value" do account_update.
exports.accountUpdate = async (req, res) => {
	try {
		const result = await whatsappService.handleAccountUpdate(req.body);
		return response.success(res, result, 'Evento account_update processado', 200);
	} catch (err) {
		return response.handleError(res, err, 'Erro ao processar account_update');
	}
};

// POST /whatsapp/accounts/onboard  (x-api-key) body: { waba_id, owner_business_id }
// Importa manualmente um WABA (ex.: cadastro feito antes do webhook estar encaminhando).
exports.onboard = async (req, res) => {
	try {
		const result = await whatsappService.onboardWaba(req.body);
		return response.success(res, result, 'Conta WhatsApp importada', 200);
	} catch (err) {
		return response.handleError(res, err, 'Erro ao importar conta WhatsApp');
	}
};

// GET /whatsapp/accounts  (JWT admin)
exports.list = async (req, res) => {
	if (!isAdmin(req)) return response.error(res, 'Acesso negado', 401);

	try {
		const rows = await whatsappService.listAccounts();
		return response.success(res, rows, '', 200);
	} catch (err) {
		return response.handleError(res, err, 'Erro ao listar contas WhatsApp');
	}
};

// POST /whatsapp/accounts/:id/link  (JWT admin) body: { client_id }
exports.link = async (req, res) => {
	if (!isAdmin(req)) return response.error(res, 'Acesso negado', 401);

	try {
		const result = await whatsappService.linkAccount(req.params.id, req.body.client_id);
		return response.success(res, result, 'Conta vinculada ao cliente', 200);
	} catch (err) {
		return response.handleError(res, err, 'Erro ao vincular conta WhatsApp');
	}
};

// POST /whatsapp/accounts/:id/refresh  (JWT admin)
exports.refresh = async (req, res) => {
	if (!isAdmin(req)) return response.error(res, 'Acesso negado', 401);

	try {
		const result = await whatsappService.refreshAccount(req.params.id);
		return response.success(res, result, 'Conta atualizada', 200);
	} catch (err) {
		return response.handleError(res, err, 'Erro ao atualizar conta WhatsApp');
	}
};

// POST /whatsapp/accounts/:id/sync-app-data  (JWT admin) body: { sync_type, phone_number_id? }
exports.syncAppData = async (req, res) => {
	if (!isAdmin(req)) return response.error(res, 'Acesso negado', 401);

	try {
		const result = await whatsappService.requestAppDataSync(req.params.id, req.body);
		return response.success(res, result, 'Sincronização solicitada', 200);
	} catch (err) {
		return response.handleError(res, err, 'Erro ao solicitar sincronização');
	}
};
