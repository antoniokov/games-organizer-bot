import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';

export const SYNC_SECRET = 's'.repeat(64);
export const WEBHOOK_SECRET = 'w'.repeat(64);

const FIBERY_HOST = 'test.fibery.io';
const TELEGRAM_HOST = 'api.telegram.org';

// Overrides anything exported in the shell, so a test can never reach a real bot or workspace
Object.assign(process.env, {
    BOT_TOKEN: '123456:TEST',
    FIBERY_HOST,
    FIBERY_UI_TOKEN: 'ui-token',
    FIBERY_SYNC_TOKEN: 'sync-token',
    FIBERY_APP: 'Organizer',
    SYNC_SECRET,
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
});

const initialState = () => ({
    calls: [],
    logs: [],
    games: [],
    player: 'create',
    registration: 'create',
    existingId: 'existing-id',
    conflictQueryFinds: true,
    fiberyDown: false,
    editResult: 'ok',
    telegramDown: false,
});

export const fake = {
    ...initialState(),

    reset() {
        Object.assign(this, initialState());
    },

    fiberyCommands() {
        return this.calls.filter(c => c.host === FIBERY_HOST).flatMap(c => c.body);
    },

    telegramCalls(...methods) {
        return this.calls.filter(c => c.host === TELEGRAM_HOST && methods.includes(c.method));
    },

    warnings() {
        return this.logs.filter(l => l.level === 'warn').map(l => l.text);
    },

    verify() {
        const stray = this.calls.filter(c => c.host !== FIBERY_HOST && c.host !== TELEGRAM_HOST);
        assert.deepEqual(stray.map(c => c.host), [], 'calls to hosts that are not faked');
        for (const { body } of this.telegramCalls('sendMessage', 'editMessageText')) {
            assertValidTelegramHtml(body.text);
        }
    },
};

const runFiberyCommand = ({ command, args }) => {
    switch (command) {
        case 'fibery.entity.batch/create-or-update': {
            const mode = args.type.endsWith('/Player') ? fake.player : fake.registration;
            if (mode === 'unique-violation') {
                return { success: false, result: { message: 'Unique constraint violated' } };
            }
            if (mode === 'skip') {
                return { success: true, result: [{ action: 'skip-create', duplicate: { 'fibery/id': fake.existingId } }] };
            }
            return { success: true, result: [{ action: 'create', created: { 'fibery/id': args.entities[0]['fibery/id'] } }] };
        }
        case 'fibery.entity/query':
            if (args.query['q/from'].endsWith('/Game')) {
                return { success: true, result: fake.games };
            }
            return { success: true, result: fake.conflictQueryFinds ? [{ id: fake.existingId }] : [] };
        case 'fibery.entity/update':
            return { success: true, result: { 'fibery/id': args.entity['fibery/id'] } };
        default:
            return { success: false, result: { message: `The fake Fibery doesn't handle ${command}` } };
    }
};

const runTelegramMethod = (method, body) => {
    if (method === 'sendMessage') {
        return [200, { ok: true, result: { message_id: 4242, date: 0, chat: { id: body.chat_id }, text: body.text } }];
    }
    if (method === 'editMessageText') {
        if (fake.editResult === 'not-modified') {
            return [400, { ok: false, error_code: 400, description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same' }];
        }
        if (fake.editResult === 'chat-not-found') {
            return [400, { ok: false, error_code: 400, description: 'Bad Request: chat not found' }];
        }
        return [200, { ok: true, result: { message_id: body.message_id } }];
    }
    return [200, { ok: true, result: true }];
};

const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => raw += chunk);
    req.on('end', () => {
        const host = req.headers['x-test-original-host'];
        const body = raw ? JSON.parse(raw) : null;
        const method = req.url.split('/').pop();
        fake.calls.push({ host, path: req.url, method, body });

        const reply = (status, payload, contentType = 'application/json') => {
            res.writeHead(status, { 'content-type': contentType });
            res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
        };

        if (host === FIBERY_HOST) {
            return fake.fiberyDown
                ? reply(502, '<html>Bad Gateway</html>', 'text/html')
                : reply(200, body.map(runFiberyCommand));
        }
        if (host === TELEGRAM_HOST) {
            return fake.telegramDown ? req.socket.destroy() : reply(...runTelegramMethod(method, body));
        }
        reply(599, { error: `${host} is not faked` });
    });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
server.unref();

// Both clients call https.request (request for Fibery, node-fetch for Telegram), so redirecting it catches every outgoing call
https.request = (options, callback) => {
    if (typeof options !== 'object' || options instanceof URL) {
        throw new Error('The test fakes only handle https.request(options), which is what the HTTP clients use');
    }
    return http.request({
        host: '127.0.0.1',
        port: server.address().port,
        agent: false,
        method: options.method,
        path: options.path,
        headers: { ...options.headers, 'x-test-original-host': options.hostname || options.host },
    }, callback);
};

// Built-in fetch bypasses https.request, so a dependency switching to it must fail loudly rather than reach the real API
globalThis.fetch = async (url) => {
    throw new Error(`fetch() isn't routed to the test fakes: ${url}`);
};

for (const level of ['log', 'info', 'warn', 'error']) {
    console[level] = (...args) => fake.logs.push({ level, text: args.map(String).join(' ') });
}

const { handler: uiHandler } = await import('../ui.js');
const { handler: syncHandler } = await import('../sync.js');

const apiGatewayEvent = (path, body, headers) => {
    const allHeaders = { 'Content-Type': 'application/json', ...headers };
    return {
        resource: path,
        path,
        httpMethod: 'POST',
        headers: allHeaders,
        multiValueHeaders: Object.fromEntries(Object.entries(allHeaders).map(([name, value]) => [name, [value]])),
        queryStringParameters: null,
        multiValueQueryStringParameters: null,
        pathParameters: null,
        stageVariables: null,
        requestContext: { path: `/test${path}`, stage: 'test', httpMethod: 'POST', requestId: 'test-request', identity: { sourceIp: '127.0.0.1' } },
        body: JSON.stringify(body),
        isBase64Encoded: false,
    };
};
const lambdaContext = { awsRequestId: 'test-request', getRemainingTimeInMillis: () => 6000 };

let updateId = 0;

export const telegramUpdate = async (update, { headers = { 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET } } = {}) => {
    const response = await uiHandler(apiGatewayEvent('/bot', { update_id: ++updateId, ...update }, headers), lambdaContext);
    // Telegraf answers the first API call of an update in the webhook response itself
    const reply = response.body ? JSON.parse(response.body) : null;
    return {
        status: response.statusCode,
        answer: reply?.method === 'answerCallbackQuery' ? reply.text : undefined,
    };
};

export const tap = (action, { userId, chatId = -100, messageId = 7, callbackId = `callback-${updateId + 1}`, headers } = {}) =>
    telegramUpdate({
        callback_query: {
            id: callbackId,
            chat_instance: 'test',
            data: action,
            from: { id: userId, is_bot: false, first_name: 'Test', last_name: 'Player', username: 'test_player' },
            message: { message_id: messageId, date: 0, chat: { id: chatId, type: 'supergroup' }, text: 'Game' },
        },
    }, { headers });

export const syncGame = async (body, { headers = { 'X-Sync-Secret': SYNC_SECRET } } = {}) => {
    const response = await syncHandler(apiGatewayEvent('/sync-game', body, headers), lambdaContext);
    return { status: response.statusCode, body: response.body };
};

export const gameWith = (activeRegistrations = []) => [{ id: 'game-1', activeRegistrations }];

// Telegram's HTML mode: only the tags the bot writes, no stray < or >, and every & starts an entity Telegram knows
export const assertValidTelegramHtml = (text) => {
    const withoutTags = text.replace(/<\/?b>|<a href = "[^"<>]*">|<\/a>/g, '');
    assert.doesNotMatch(withoutTags, /[<>]/, `stray < or > in: ${text}`);
    assert.doesNotMatch(withoutTags, /&(?!(lt|gt|amp|quot|#\d+);)/, `bare & in: ${text}`);
    assert.doesNotMatch(text, /undefined|null/, `undefined or null leaked into: ${text}`);
};
