import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fake, SYNC_SECRET, syncGame, WEBHOOK_SECRET } from './helpers.js';

beforeEach(() => fake.reset());
afterEach(() => fake.verify());

const announce = (game, options) => syncGame({ telegram: { chatId: -100 }, game }, options);
const update = (game, options) => syncGame({ telegram: { chatId: -100, messageId: 4242 }, game }, options);
const sentText = () => fake.telegramCalls('sendMessage', 'editMessageText').at(-1).body.text;

describe('sync secret', () => {
    const rejected = [
        ['no secret header', {}],
        ['a wrong secret', { 'X-Sync-Secret': 'x'.repeat(64) }],
        ['a secret of a different length', { 'X-Sync-Secret': 's' }],
        ['an empty secret', { 'X-Sync-Secret': '' }],
        ['the webhook secret', { 'X-Sync-Secret': WEBHOOK_SECRET }],
    ];
    for (const [label, headers] of rejected) {
        test(`rejects ${label} with a 401, a warning and no calls to Fibery or Telegram`, async () => {
            const { status } = await announce({ id: 'game-1', type: 'Organizer/Game', name: 'Game' }, { headers });
            assert.equal(status, 401);
            assert.equal(fake.calls.length, 0);
            assert.match(fake.warnings().join('\n'), /Rejected POST \/sync-game/);
        });
    }

    test('accepts the header name in any case', async () => {
        const { status, body } = await syncGame({ telegram: { chatId: -100 } }, { headers: { 'x-sync-secret': SYNC_SECRET } });
        assert.equal(status, 400);
        assert.equal(body, 'Game object is missing');
    });
});

describe('validation', () => {
    test('answers 400 without a game', async () => {
        const { status, body } = await syncGame({ telegram: { chatId: -100 } });
        assert.equal(status, 400);
        assert.equal(body, 'Game object is missing');
    });

    test('answers 400 without telegram details', async () => {
        const { status, body } = await syncGame({ game: { name: 'Game' } });
        assert.equal(status, 400);
        assert.equal(body, 'Telegram object is missing');
    });
});

describe('announcing a new game', () => {
    test('sends the message and saves its id back to the Game', async () => {
        const { status } = await announce({ id: 'game-1', type: 'Organizer/Game', name: 'Board games' });
        assert.equal(status, 200);

        const [{ body: sent }] = fake.telegramCalls('sendMessage');
        assert.equal(sent.parse_mode, 'HTML');
        assert.deepEqual(sent.link_preview_options, { is_disabled: true });
        assert.deepEqual(sent.reply_markup.inline_keyboard[0].map(b => b.callback_data), ['SIGN_UP', 'OPT_OUT']);

        const [save] = fake.fiberyCommands();
        assert.equal(save.command, 'fibery.entity/update');
        assert.equal(save.args.type, 'Organizer/Game');
        assert.deepEqual(save.args.entity, { 'fibery/id': 'game-1', 'Organizer/Telegram Message ID': '4242' });
    });

    test('still sends the message but answers 400 when the Game type is missing', async () => {
        const { status, body } = await announce({ id: 'game-1', name: 'Board games' });
        assert.equal(status, 400);
        assert.match(body, /game Type is missing/);
        assert.equal(fake.telegramCalls('sendMessage').length, 1);
        assert.equal(fake.fiberyCommands().length, 0);
    });

    test('answers 500 and saves nothing when Telegram is unreachable', async () => {
        fake.telegramDown = true;
        const { status, body } = await announce({ id: 'game-1', type: 'Organizer/Game', name: 'Board games' });
        assert.equal(status, 500);
        assert.match(body, /Failed to send message to Telegram/);
        assert.equal(fake.fiberyCommands().length, 0);
    });

    test('answers 500 when saving the message id to Fibery fails', async () => {
        fake.fiberyDown = true;
        const { status, body } = await announce({ id: 'game-1', type: 'Organizer/Game', name: 'Board games' });
        assert.equal(status, 500);
        assert.match(body, /Failed to update the Game in Fibery/);
    });
});

describe('updating an announced game', () => {
    test('edits the existing message', async () => {
        const { status } = await update({ name: 'Board games' });
        assert.equal(status, 200);
        assert.equal(fake.telegramCalls('editMessageText')[0].body.message_id, 4242);
    });

    test('treats "message is not modified" as success', async () => {
        fake.editResult = 'not-modified';
        const { status } = await update({ name: 'Board games' });
        assert.equal(status, 200);
    });

    test('answers 500 when Telegram rejects the edit', async () => {
        fake.editResult = 'chat-not-found';
        const { status, body } = await update({ name: 'Board games' });
        assert.equal(status, 500);
        assert.match(body, /chat not found/);
    });
});

// fake.verify() also checks every message the tests send, so a field added without escaping fails everywhere
describe('message HTML', () => {
    test('escapes <, & and " in every field', async () => {
        await update({
            name: 'Tom & Jerry <night> "test"',
            address: 'Bar <Alpha> & Co',
            googleMapsLink: 'https://maps.example/?q=a&b="c"',
            limit: 8,
            participants: 'Ann & <Bob>',
            reserves: 'Cy <Z>',
        });
        const text = sentText();
        assert.ok(text.startsWith('<b>Tom &amp; Jerry &lt;night&gt; &quot;test&quot;</b>'), text);
        assert.ok(text.includes('<a href = "https://maps.example/?q=a&amp;b=&quot;c&quot;">Bar &lt;Alpha&gt; &amp; Co</a>'), text);
        assert.ok(text.includes('Ann &amp; &lt;Bob&gt;'), text);
        assert.ok(text.includes('Cy &lt;Z&gt;'), text);
    });

    test('drops missing fields cleanly', async () => {
        for (const game of [
            { name: 'A & B', address: '<Hall>' },
            { name: 'A & B', googleMapsLink: 'https://maps.example/?a=1&b=2' },
            { name: 'A & B' },
        ]) {
            await update(game);
        }
        await update({});
        assert.ok(sentText().startsWith('<b>Untitled</b>'), sentText());
    });
});
