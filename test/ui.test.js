import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fake, gameWith, SYNC_SECRET, tap, telegramUpdate, WEBHOOK_SECRET } from './helpers.js';

beforeEach(() => fake.reset());
afterEach(() => fake.verify());

// ui.js caches Players by Telegram user id for as long as the module lives, so each test taps as a user of its own
let lastUserId = 0;
const newUser = () => ++lastUserId;

const registrationCreates = () => fake.fiberyCommands()
    .filter(c => c.command === 'fibery.entity.batch/create-or-update' && c.args.type === 'Organizer/Registration');

describe('webhook secret', () => {
    const rejected = [
        ['no secret header', {}],
        ['a wrong secret', { 'X-Telegram-Bot-Api-Secret-Token': 'x'.repeat(64) }],
        ['a secret of a different length', { 'X-Telegram-Bot-Api-Secret-Token': 'w' }],
        ['the sync secret', { 'X-Telegram-Bot-Api-Secret-Token': SYNC_SECRET }],
    ];
    for (const [label, headers] of rejected) {
        test(`rejects ${label} with a 401, a warning and no calls to Fibery or Telegram`, async () => {
            fake.games = gameWith();
            const { status, answer } = await tap('SIGN_UP', { userId: newUser(), headers });
            assert.equal(status, 401);
            assert.equal(answer, undefined);
            assert.equal(fake.calls.length, 0);
            assert.match(fake.warnings().join('\n'), /Rejected POST \/bot/);
        });
    }

    test('accepts the header name in any case', async () => {
        fake.games = gameWith();
        const { status, answer } = await tap('SIGN_UP', {
            userId: newUser(),
            headers: { 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET },
        });
        assert.equal(status, 200);
        assert.equal(answer, `You've signed up 👌`);
    });

    test('acknowledges updates the bot has no handler for', async () => {
        const { status } = await telegramUpdate({ message: { message_id: 1, date: 0, chat: { id: 1, type: 'private' }, text: 'hi' } });
        assert.equal(status, 200);
        assert.equal(fake.calls.length, 0);
    });
});

describe('sign-up', () => {
    test('creates the Player and a Registration keyed on the callback query id', async () => {
        fake.games = gameWith();
        const { answer } = await tap('SIGN_UP', { userId: newUser(), callbackId: 'callback-a' });
        assert.equal(answer, `You've signed up 👌`);

        const [registration] = registrationCreates();
        assert.equal(registration.args['conflict-field'], 'Organizer/Telegram Callback Query ID');
        assert.equal(registration.args['conflict-action'], 'skip-create');
        const entity = registration.args.entities[0];
        assert.equal(entity['Organizer/Telegram Callback Query ID'], 'callback-a');
        assert.deepEqual(entity['Organizer/Game'], { 'fibery/id': 'game-1' });
    });

    test('reuses the cached Player on the same user\'s next tap', async () => {
        const userId = newUser();
        fake.games = gameWith();
        await tap('SIGN_UP', { userId });
        fake.calls = [];

        await tap('OPT_OUT', { userId });
        const playerUpserts = fake.fiberyCommands().filter(c => c.args?.type === 'Organizer/Player');
        assert.equal(playerUpserts.length, 0);
    });

    test('says "already signed up" and writes nothing when the Player has an active Registration', async () => {
        fake.player = 'skip';
        fake.existingId = 'player-1';
        fake.games = gameWith([{ id: 'registration-1', playerId: 'player-1' }]);
        const { answer } = await tap('SIGN_UP', { userId: newUser() });
        assert.equal(answer, `You are already signed up 🤷`);
        assert.equal(registrationCreates().length, 0);
    });

    test('treats a Telegram redelivery of the same tap as success', async () => {
        fake.games = gameWith();
        fake.registration = 'skip';
        const { answer } = await tap('SIGN_UP', { userId: newUser() });
        assert.equal(answer, `You've signed up 👌`);
    });

    test('recovers when the unique constraint rejects a concurrent Player create', async () => {
        fake.games = gameWith();
        fake.player = 'unique-violation';
        fake.existingId = 'player-2';
        const { answer } = await tap('SIGN_UP', { userId: newUser() });
        assert.equal(answer, `You've signed up 👌`);
        assert.deepEqual(registrationCreates()[0].args.entities[0]['Organizer/Player'], { 'fibery/id': 'player-2' });
    });

    test('reports the error when the unique constraint rejects and no Player exists', async () => {
        fake.games = gameWith();
        fake.player = 'unique-violation';
        fake.conflictQueryFinds = false;
        const { answer } = await tap('SIGN_UP', { userId: newUser() });
        assert.match(answer, /^Something went wrong 😬\n.*Unique constraint violated/s);
        assert.equal(registrationCreates().length, 0);
    });

    test('reports the error when the message has no Game in Fibery', async () => {
        fake.games = [];
        const { answer } = await tap('SIGN_UP', { userId: newUser() });
        assert.match(answer, /^Something went wrong 😬\n.*Game not found in Fibery/s);
    });

    test('answers 200 when Fibery is down, so Telegram does not redeliver the tap', async () => {
        fake.fiberyDown = true;
        const { status, answer } = await tap('SIGN_UP', { userId: newUser() });
        assert.equal(status, 200);
        assert.match(answer, /^Something went wrong 😬/);
    });
});

describe('opt-out', () => {
    test('closes every active Registration of the tapping Player and no one else\'s', async () => {
        fake.player = 'skip';
        fake.existingId = 'player-3';
        fake.games = gameWith([
            { id: 'registration-a', playerId: 'player-3' },
            { id: 'registration-b', playerId: 'player-3' },
            { id: 'registration-other', playerId: 'someone-else' },
        ]);
        const { answer } = await tap('OPT_OUT', { userId: newUser() });
        assert.equal(answer, `You've opted out 👌`);

        const updates = fake.fiberyCommands().filter(c => c.command === 'fibery.entity/update');
        assert.deepEqual(updates.map(u => u.args.entity['fibery/id']), ['registration-a', 'registration-b']);
        for (const update of updates) {
            assert.ok(!Number.isNaN(Date.parse(update.args.entity['Organizer/Opted out at'])));
        }
    });

    test('says "no active registrations" and writes nothing when there is nothing to close', async () => {
        fake.games = gameWith([{ id: 'registration-other', playerId: 'someone-else' }]);
        const { answer } = await tap('OPT_OUT', { userId: newUser() });
        assert.equal(answer, `You don't have any active registrations 🤷`);
        assert.equal(fake.fiberyCommands().filter(c => c.command === 'fibery.entity/update').length, 0);
    });
});
