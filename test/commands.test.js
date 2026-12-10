const test = require('node:test');
const assert = require('node:assert/strict');

const {parseCommand, routeCommand, lastCheckAt, checkRefusal, createCommandHandler, HELP} = require('../commands');

const MIN = 60 * 1000;
const now = new Date('2026-12-05T14:00:00Z');
const alex = {id: 'alex', chatId: '-100123'};

test('parses the four commands, their arguments and the @bot suffix', () => {
    assert.deepEqual(parseCommand('/pause'), {name: 'pause', args: []});
    assert.deepEqual(parseCommand('/pause 3h'), {name: 'pause', args: ['3h']});
    assert.deepEqual(parseCommand('  /PAUSE@visa_bot   2026-12-20 '), {name: 'pause', args: ['2026-12-20']});
    assert.deepEqual(parseCommand('/resume'), {name: 'resume', args: []});
    assert.deepEqual(parseCommand('/status'), {name: 'status', args: []});
    assert.deepEqual(parseCommand('/check@visa_bot'), {name: 'check', args: []});
    assert.deepEqual(parseCommand('/pause alex 3h'), {name: 'pause', args: ['alex', '3h']}, 'ready for an Account id');
});

test('unknown commands and plain text get the help reply', () => {
    for (const text of ['hello', '/start', '/stop', 'pause', '', '/', '/pause@']) {
        assert.equal(parseCommand(text).name, 'help', text);
    }
});

test('only an Account chat is authorised', () => {
    assert.deepEqual(routeCommand('999', [], [alex]), {unauthorized: true});
    assert.deepEqual(routeCommand(-100123, ['3h'], [alex]), {account: alex, args: ['3h']}, 'numeric chat ids match');
    assert.deepEqual(routeCommand('1', [], [{id: 'x', chatId: ''}]), {unauthorized: true}, 'an empty chat id matches nothing');
    assert.deepEqual(routeCommand('', [], [{id: 'x', chatId: ''}]), {unauthorized: true});
});

test('routing: one Account takes every command; a named Account is stripped from the arguments', () => {
    assert.deepEqual(routeCommand('-100123', ['alex', '3h'], [alex]), {account: alex, args: ['3h']});
    const anna = {id: 'anna', chatId: '-100123'};
    assert.deepEqual(routeCommand('-100123', ['anna'], [alex, anna]), {account: anna, args: []});
    assert.match(routeCommand('-100123', ['3h'], [alex, anna]).error, /Several Accounts use this chat.*alex, anna/);
});

test('the last Check counts Checks and Dry runs, not bookkeeping entries', () => {
    const at = minutes => new Date(now.getTime() - minutes * MIN).toISOString();
    assert.equal(lastCheckAt([]), null);
    assert.deepEqual(lastCheckAt([{timestamp: at(30), status: 'no-slots'}, {timestamp: at(5), status: 'login-cleared'}]), new Date(at(30)));
    assert.deepEqual(lastCheckAt([{timestamp: at(30), status: 'error'}, {timestamp: at(8), status: 'dry-run'}]), new Date(at(8)));
});

test('/check is refused during a Login stop, while a Check runs, and within 10 minutes of the last Check', () => {
    const free = {running: false, loginStop: {stopped: false}, lastCheck: null, now};
    assert.equal(checkRefusal(free), null);
    assert.match(checkRefusal({...free, loginStop: {stopped: true, since: '2026-12-05T10:00:00.000Z'}}), /Login stop since 2026-12-05T10:00:00.000Z/);
    assert.match(checkRefusal({...free, running: true}), /a Check is running now/);
    assert.equal(checkRefusal({...free, lastCheck: new Date(now.getTime() - 9 * MIN)}),
        'Not run: the last Check was 9 min ago. Try again in 1 min.');
    assert.match(checkRefusal({...free, lastCheck: new Date(now.getTime() - 30 * 1000)}), /0 min ago\. Try again in 10 min/);
    assert.equal(checkRefusal({...free, lastCheck: new Date(now.getTime() - 10 * MIN)}), null, 'exactly 10 minutes is enough');
});

function handler(overrides = {}) {
    const calls = {replies: [], logs: [], actions: []};
    const action = name => async (account, input) => { calls.actions.push({name, account: account.id, ...input}); return `${name} done`; };
    const handle = createCommandHandler({
        accounts: () => [alex],
        actions: {pause: action('pause'), resume: action('resume'), status: action('status'), check: action('check'), ...overrides},
        reply: async (chatId, text) => calls.replies.push({chatId, text}),
        log: line => calls.logs.push(line),
        now: () => now,
    });
    return {handle, calls};
}

const message = (text, chatId = -100123, from = {id: 7, username: 'alex_k'}) => ({chat: {id: chatId}, from, text});

test('other chats get no reply and are logged once per chat id', async () => {
    const {handle, calls} = handler();
    await handle(message('/pause', 555));
    await handle(message('/status', 555));
    await handle(message('/check', 556));
    assert.deepEqual(calls.replies, []);
    assert.deepEqual(calls.actions, []);
    assert.deepEqual(calls.logs, [
        "Ignoring Telegram messages from chat 555: not an Account's chat",
        "Ignoring Telegram messages from chat 556: not an Account's chat",
    ]);
});

test('a command from the Account chat runs its action with the sender and replies to that chat', async () => {
    const {handle, calls} = handler();
    await handle(message('/pause 3h'));
    assert.deepEqual(calls.actions, [{name: 'pause', account: 'alex', args: ['3h'], by: '@alex_k', now}]);
    assert.deepEqual(calls.replies, [{chatId: -100123, text: 'pause done'}]);
    await handle(message('/status', -100123, {id: 7, first_name: 'Alex'}));
    assert.equal(calls.actions[1].by, 'Alex');
});

test('unknown text gets the help reply; messages without text are ignored', async () => {
    const {handle, calls} = handler();
    await handle(message('what is going on?'));
    await handle({chat: {id: -100123}, photo: []});
    assert.deepEqual(calls.replies, [{chatId: -100123, text: HELP}]);
    assert.deepEqual(calls.actions, []);
});

test('a bad /pause argument replies with the problem and the help; other action errors are reported', async () => {
    const {handle, calls} = handler({
        pause: async () => { const {parsePauseArg} = require('../pause'); return parsePauseArg('soon'); },
        status: async () => { throw new Error('disk full'); },
    });
    await handle(message('/pause soon'));
    assert.match(calls.replies[0].text, /^Cannot read "soon".*\n\nCommands:/s);
    await handle(message('/status'));
    assert.equal(calls.replies[1].text, '/status failed: disk full');
});
