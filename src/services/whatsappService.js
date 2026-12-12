const crypto = require('crypto');
const axios = require('axios');
const pool = require('../config/database');
const ServiceError = require('../utils/ServiceError');
const { encrypt, decrypt } = require('../utils/tokenCrypto');
const logService = require('./logService');

const MAX_ACTIVE_PHONES = 2; // RN002 - mesmo limite do clientPhoneService
const SYNC_TYPES = ['smb_app_state_sync', 'history'];

const graphUrl = () =>
	`https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION || 'v25.0'}`;

/** Mensagem de erro mais útil devolvida pela Graph API. */
function metaMessage(err) {
	const e = err.response?.data?.error;
	return e?.error_user_msg || e?.message || err.message;
}

function requireEnv(name) {
	const value = process.env[name];
	if (!value) throw new ServiceError(`${name} não configurado no servidor`, 500);
	return value;
}

/** HMAC-SHA256 (chave = App Secret, mensagem = token) exigido pela Meta. */
function appSecretProof(token) {
	return crypto.createHmac('sha256', requireEnv('META_APP_SECRET')).update(token).digest('hex');
}

const digits = (value) => String(value ?? '').replace(/\D/g, '');

// ---------------------------------------------------------------------------
// Chamadas à Graph API
// ---------------------------------------------------------------------------

/**
 * Busca o business token do cliente (portfólio que fez o cadastro).
 * Usa o token do system user do nosso portfólio + appsecret_proof, fetch_only=true.
 */
async function fetchBusinessToken(ownerBusinessId) {
	const systemToken = requireEnv('WHATSAPP_SYSTEM_TOKEN');
	const body = new URLSearchParams({
		appsecret_proof: appSecretProof(systemToken),
		fetch_only: 'true',
	});

	try {
		const { data } = await axios.post(
			`${graphUrl()}/${ownerBusinessId}/system_user_access_tokens`,
			body.toString(),
			{
				headers: {
					Authorization: `Bearer ${systemToken}`,
					'Content-Type': 'application/x-www-form-urlencoded',
				},
			}
		);
		if (!data?.access_token) throw new Error('Resposta sem access_token');
		return data.access_token;
	} catch (err) {
		throw new ServiceError(`Falha ao obter o token do cliente: ${metaMessage(err)}`, 502);
	}
}

/** Lista os números do WABA e complementa cada um com is_on_biz_app. */
async function fetchPhoneNumbers(wabaId, token) {
	let list;
	try {
		const { data } = await axios.get(`${graphUrl()}/${wabaId}/phone_numbers`, {
			headers: { Authorization: `Bearer ${token}` },
			params: { fields: 'id,display_phone_number,verified_name,platform_type,code_verification_status' },
		});
		list = data?.data ?? [];
	} catch (err) {
		throw new ServiceError(`Falha ao listar números do WABA: ${metaMessage(err)}`, 502);
	}

	// is_on_biz_app só é confiável na consulta do próprio número; falha aqui não aborta o onboarding.
	for (const phone of list) {
		try {
			const { data } = await axios.get(`${graphUrl()}/${phone.id}`, {
				headers: { Authorization: `Bearer ${token}` },
				params: { fields: 'is_on_biz_app,platform_type' },
			});
			phone.is_on_biz_app = data?.is_on_biz_app ?? null;
			phone.platform_type = data?.platform_type ?? phone.platform_type;
		} catch (err) {
			phone.is_on_biz_app = null;
		}
	}
	return list;
}

/** Inscreve o nosso app nos webhooks do WABA do cliente. */
async function subscribeApp(wabaId, token) {
	try {
		await axios.post(`${graphUrl()}/${wabaId}/subscribed_apps`, null, {
			headers: { Authorization: `Bearer ${token}` },
		});
	} catch (err) {
		throw new ServiceError(`Falha ao inscrever o app no WABA: ${metaMessage(err)}`, 502);
	}
}

// ---------------------------------------------------------------------------
// Persistência
// ---------------------------------------------------------------------------

async function getAccountById(id) {
	const [rows] = await pool.query('SELECT * FROM whatsapp_accounts WHERE id = ?', [id]);
	if (!rows.length) throw new ServiceError('Conta WhatsApp não encontrada', 404);
	return rows[0];
}

async function recordFailure(wabaId, ownerBusinessId, err) {
	const message = String(err.message ?? err).slice(0, 500);
	try {
		await pool.query(
			`INSERT INTO whatsapp_accounts (waba_id, owner_business_id, status, last_error)
			 VALUES (?, ?, 'error', ?)
			 ON DUPLICATE KEY UPDATE
			   status = IF(status = 'active', status, 'error'),
			   last_error = VALUES(last_error)`,
			[wabaId, ownerBusinessId ?? null, message]
		);
		await logService.create({
			level: 'error',
			category: 'whatsapp_onboarding',
			source: 'backend',
			message: 'Falha no onboarding da conta WhatsApp',
			details: { waba_id: wabaId, owner_business_id: ownerBusinessId ?? null, error: message },
		});
	} catch (logErr) {
		// não mascara o erro original
	}
}

/**
 * Cria/atualiza o cadastro do número em client_phones para o cliente.
 * Retorna { id, warning? }.
 */
async function upsertClientPhone(conn, clientId, phone, wabaId) {
	const number = digits(phone.display_phone_number);

	const [existing] = await conn.query(
		`SELECT id FROM client_phones
		 WHERE client_id = ? AND (phone_number_id = ? OR (phone_number = ? AND ? <> ''))
		 LIMIT 1`,
		[clientId, phone.phone_number_id, number, number]
	);

	if (existing.length) {
		await conn.query(
			'UPDATE client_phones SET phone_number_id = ?, waba_id = ?, phone_number = COALESCE(NULLIF(?, \'\'), phone_number) WHERE id = ?',
			[phone.phone_number_id, wabaId, number, existing[0].id]
		);
		return { id: existing[0].id };
	}

	const [[{ total: activeCount }]] = await conn.query(
		'SELECT COUNT(*) AS total FROM client_phones WHERE client_id = ? AND active = 1',
		[clientId]
	);
	const [[{ total: primaryCount }]] = await conn.query(
		'SELECT COUNT(*) AS total FROM client_phones WHERE client_id = ? AND active = 1 AND is_primary = 1',
		[clientId]
	);

	const active = Number(activeCount) < MAX_ACTIVE_PHONES ? 1 : 0;
	const isPrimary = active && Number(primaryCount) === 0 ? 1 : 0;

	const [result] = await conn.query(
		`INSERT INTO client_phones (client_id, phone_number, phone_number_id, waba_id, label, role, is_primary, active)
		 VALUES (?, ?, ?, ?, ?, 'human', ?, ?)`,
		[
			clientId,
			number,
			phone.phone_number_id,
			wabaId,
			(phone.verified_name ?? 'WhatsApp').slice(0, 50),
			isPrimary,
			active,
		]
	);

	const warning = active
		? null
		: `Número ${number} cadastrado como inativo: o cliente já tem ${MAX_ACTIVE_PHONES} telefones ativos.`;
	return { id: result.insertId, warning };
}

/** Vincula todos os números da conta ao cliente (dentro da transação do caller). */
async function syncClientPhones(conn, account, clientId) {
	const [phones] = await conn.query(
		'SELECT * FROM whatsapp_phone_numbers WHERE account_id = ?',
		[account.id]
	);
	const warnings = [];
	for (const phone of phones) {
		const { id, warning } = await upsertClientPhone(conn, clientId, phone, account.waba_id);
		await conn.query('UPDATE whatsapp_phone_numbers SET client_phone_id = ? WHERE id = ?', [id, phone.id]);
		if (warning) warnings.push(warning);
	}
	return warnings;
}

// ---------------------------------------------------------------------------
// Onboarding
// ---------------------------------------------------------------------------

/**
 * Executa o pós-cadastro de um WABA: token do cliente, números, inscrição de
 * webhooks e gravação no banco. Idempotente (pode ser repetido com segurança).
 * @param {{ waba_id: string, owner_business_id?: string }} data
 */
async function onboardWaba(data) {
	const wabaId = String(data?.waba_id ?? '').trim();
	let ownerBusinessId = String(data?.owner_business_id ?? '').trim() || null;
	if (!wabaId) throw new ServiceError('waba_id é obrigatório', 400);

	if (!ownerBusinessId) {
		const [known] = await pool.query(
			'SELECT owner_business_id FROM whatsapp_accounts WHERE waba_id = ?',
			[wabaId]
		);
		ownerBusinessId = known[0]?.owner_business_id ?? null;
	}
	if (!ownerBusinessId) throw new ServiceError('owner_business_id é obrigatório para uma conta nova', 400);

	let token;
	let phones;
	try {
		token = await fetchBusinessToken(ownerBusinessId);
		phones = await fetchPhoneNumbers(wabaId, token);
		await subscribeApp(wabaId, token);
	} catch (err) {
		await recordFailure(wabaId, ownerBusinessId, err);
		throw err;
	}

	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();

		await conn.query(
			`INSERT INTO whatsapp_accounts (waba_id, owner_business_id, access_token, status, last_error, onboarded_at)
			 VALUES (?, ?, ?, 'pending_link', NULL, NOW())
			 ON DUPLICATE KEY UPDATE
			   owner_business_id = VALUES(owner_business_id),
			   access_token = VALUES(access_token),
			   status = IF(client_id IS NULL, 'pending_link', 'active'),
			   last_error = NULL,
			   onboarded_at = COALESCE(onboarded_at, NOW())`,
			[wabaId, ownerBusinessId, encrypt(token)]
		);
		const [accRows] = await conn.query('SELECT * FROM whatsapp_accounts WHERE waba_id = ?', [wabaId]);
		const account = accRows[0];

		for (const p of phones) {
			await conn.query(
				`INSERT INTO whatsapp_phone_numbers
				   (account_id, phone_number_id, display_phone_number, verified_name, platform_type, is_on_biz_app, code_verification_status)
				 VALUES (?, ?, ?, ?, ?, ?, ?)
				 ON DUPLICATE KEY UPDATE
				   account_id = VALUES(account_id),
				   display_phone_number = VALUES(display_phone_number),
				   verified_name = VALUES(verified_name),
				   platform_type = VALUES(platform_type),
				   is_on_biz_app = VALUES(is_on_biz_app),
				   code_verification_status = VALUES(code_verification_status)`,
				[
					account.id,
					p.id,
					p.display_phone_number ?? null,
					p.verified_name ?? null,
					p.platform_type ?? null,
					p.is_on_biz_app == null ? null : p.is_on_biz_app ? 1 : 0,
					p.code_verification_status ?? null,
				]
			);
		}

		let warnings = [];
		if (account.client_id) warnings = await syncClientPhones(conn, account, account.client_id);

		await conn.commit();

		return {
			account_id: account.id,
			waba_id: wabaId,
			client_id: account.client_id,
			status: account.status,
			phones: phones.map((p) => ({
				phone_number_id: p.id,
				display_phone_number: p.display_phone_number,
				platform_type: p.platform_type,
				is_on_biz_app: p.is_on_biz_app ?? null,
			})),
			warnings,
		};
	} catch (err) {
		await conn.rollback();
		await recordFailure(wabaId, ownerBusinessId, err);
		throw err;
	} finally {
		conn.release();
	}
}

/** PARTNER_REMOVED: o cliente desconectou o app WhatsApp Business / revogou o acesso. */
async function markDisconnected(wabaId) {
	const [result] = await pool.query(
		`UPDATE whatsapp_accounts SET status = 'disconnected', access_token = NULL WHERE waba_id = ?`,
		[wabaId]
	);
	return { waba_id: wabaId, updated: result.affectedRows > 0 };
}

/** Normaliza o corpo recebido (payload completo da Meta, só o "value", ou array) em eventos. */
function extractAccountUpdateEvents(body) {
	const items = Array.isArray(body) ? body : [body];
	const events = [];

	for (const item of items) {
		if (item?.entry) {
			for (const entry of item.entry) {
				for (const change of entry.changes ?? []) {
					if (change.field === 'account_update') {
						events.push({ ...change.value, _entry_id: entry.id });
					}
				}
			}
		} else if (item?.event) {
			events.push(item);
		}
	}
	return events;
}

/**
 * Processa o webhook account_update encaminhado pelo n8n.
 * PARTNER_ADDED -> onboarding; PARTNER_REMOVED -> marca como desconectada.
 */
async function handleAccountUpdate(body) {
	const events = extractAccountUpdateEvents(body);
	if (!events.length) return { processed: 0, results: [] };

	const results = [];
	let failures = 0;

	for (const ev of events) {
		const wabaId = ev.waba_info?.waba_id ?? ev._entry_id ?? null;
		try {
			if (ev.event === 'PARTNER_ADDED') {
				const out = await onboardWaba({
					waba_id: wabaId,
					owner_business_id: ev.waba_info?.owner_business_id,
				});
				results.push({ event: ev.event, ok: true, ...out });
			} else if (ev.event === 'PARTNER_REMOVED') {
				const out = await markDisconnected(wabaId);
				results.push({ event: ev.event, ok: true, ...out });
			} else {
				results.push({ event: ev.event ?? null, ok: true, ignored: true });
			}
		} catch (err) {
			failures += 1;
			results.push({ event: ev.event ?? null, waba_id: wabaId, ok: false, error: err.message });
		}
	}

	if (failures) {
		throw new ServiceError(
			`Falha em ${failures} de ${events.length} evento(s): ${results.filter((r) => !r.ok).map((r) => r.error).join(' | ')}`,
			502
		);
	}
	return { processed: events.length, results };
}

// ---------------------------------------------------------------------------
// Painel admin
// ---------------------------------------------------------------------------

/** Lista as contas com seus números (pendentes de vínculo primeiro). Nunca devolve o token. */
async function listAccounts() {
	const [accounts] = await pool.query(
		`SELECT a.id, a.client_id, c.name AS client_name, a.waba_id, a.owner_business_id, a.status,
		        a.last_error, a.onboarded_at, a.linked_at, a.created_at, a.updated_at
		 FROM whatsapp_accounts a
		 LEFT JOIN clients c ON c.id = a.client_id
		 ORDER BY (a.status = 'pending_link') DESC, a.id DESC`
	);
	if (!accounts.length) return [];

	const [phones] = await pool.query(
		`SELECT id, account_id, phone_number_id, display_phone_number, verified_name, platform_type,
		        is_on_biz_app, code_verification_status, client_phone_id
		 FROM whatsapp_phone_numbers WHERE account_id IN (?)`,
		[accounts.map((a) => a.id)]
	);

	return accounts.map((a) => ({ ...a, phones: phones.filter((p) => p.account_id === a.id) }));
}

/** Vincula a conta a um cliente e cadastra os números em client_phones. */
async function linkAccount(accountId, clientId) {
	if (!clientId) throw new ServiceError('client_id é obrigatório', 400);

	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();

		const [accRows] = await conn.query('SELECT * FROM whatsapp_accounts WHERE id = ? FOR UPDATE', [accountId]);
		if (!accRows.length) throw new ServiceError('Conta WhatsApp não encontrada', 404);
		const account = accRows[0];

		const [clients] = await conn.query('SELECT id FROM clients WHERE id = ?', [clientId]);
		if (!clients.length) throw new ServiceError('Cliente não encontrado', 404);

		if (account.client_id && Number(account.client_id) !== Number(clientId)) {
			throw new ServiceError('Conta já vinculada a outro cliente', 409);
		}
		if (account.status === 'disconnected' || account.status === 'error') {
			throw new ServiceError(`Conta com status ${account.status}: rode o refresh antes de vincular`, 422);
		}

		await conn.query(
			`UPDATE whatsapp_accounts SET client_id = ?, status = 'active', linked_at = COALESCE(linked_at, NOW()) WHERE id = ?`,
			[clientId, account.id]
		);
		const warnings = await syncClientPhones(conn, account, clientId);

		await conn.commit();
		return { account_id: account.id, client_id: Number(clientId), status: 'active', warnings };
	} catch (err) {
		await conn.rollback();
		throw err;
	} finally {
		conn.release();
	}
}

/** Refaz token, números e inscrição de webhooks de uma conta já conhecida. */
async function refreshAccount(accountId) {
	const account = await getAccountById(accountId);
	return onboardWaba({ waba_id: account.waba_id, owner_business_id: account.owner_business_id });
}

/**
 * Dispara a sincronização de contatos ou histórico do app WhatsApp Business
 * (só vale nas 24h seguintes ao onboarding; cada tipo pode ser pedido uma vez).
 * @param {number|string} accountId
 * @param {{ sync_type: 'smb_app_state_sync'|'history', phone_number_id?: string }} data
 */
async function requestAppDataSync(accountId, data) {
	const syncType = data?.sync_type;
	if (!SYNC_TYPES.includes(syncType)) {
		throw new ServiceError(`sync_type inválido. Use: ${SYNC_TYPES.join(' | ')}`, 400);
	}

	const account = await getAccountById(accountId);
	if (!account.access_token) throw new ServiceError('Conta sem token (desconectada)', 422);

	let phoneNumberId = data.phone_number_id;
	if (!phoneNumberId) {
		const [rows] = await pool.query(
			`SELECT phone_number_id FROM whatsapp_phone_numbers
			 WHERE account_id = ? ORDER BY is_on_biz_app DESC, id ASC LIMIT 1`,
			[account.id]
		);
		phoneNumberId = rows[0]?.phone_number_id;
	}
	if (!phoneNumberId) throw new ServiceError('Conta sem números cadastrados', 422);

	try {
		const { data: res } = await axios.post(
			`${graphUrl()}/${phoneNumberId}/smb_app_data`,
			{ messaging_product: 'whatsapp', sync_type: syncType },
			{ headers: { Authorization: `Bearer ${decrypt(account.access_token)}` } }
		);
		return { phone_number_id: phoneNumberId, sync_type: syncType, response: res };
	} catch (err) {
		throw new ServiceError(`Falha ao solicitar sincronização: ${metaMessage(err)}`, 502);
	}
}

// ---------------------------------------------------------------------------
// Resolução de token (para chatService / templateService)
// ---------------------------------------------------------------------------

/**
 * Token da Cloud API para um número. Usa o business token do cliente quando a
 * conta foi onboardada; senão cai no WHATSAPP_CLOUD_TOKEN global (contas antigas).
 * @param {{ phoneNumberId?: string, wabaId?: string }} ref
 */
async function getAccessToken({ phoneNumberId, wabaId } = {}) {
	let rows = [];
	if (phoneNumberId) {
		[rows] = await pool.query(
			`SELECT a.access_token FROM whatsapp_accounts a
			 JOIN whatsapp_phone_numbers p ON p.account_id = a.id
			 WHERE p.phone_number_id = ? AND a.status = 'active' AND a.access_token IS NOT NULL LIMIT 1`,
			[phoneNumberId]
		);
	} else if (wabaId) {
		[rows] = await pool.query(
			`SELECT access_token FROM whatsapp_accounts
			 WHERE waba_id = ? AND status = 'active' AND access_token IS NOT NULL LIMIT 1`,
			[wabaId]
		);
	}
	if (rows.length) return decrypt(rows[0].access_token);
	return process.env.WHATSAPP_CLOUD_TOKEN;
}

module.exports = {
	onboardWaba,
	handleAccountUpdate,
	markDisconnected,
	listAccounts,
	linkAccount,
	refreshAccount,
	requestAppDataSync,
	getAccessToken,
	ServiceError,
};
