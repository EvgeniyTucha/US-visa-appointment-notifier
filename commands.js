// Telegram commands: parsing, authorisation
// and routing by chat, the /check guards, and the handler that ties them to the
// bot's actions. The actions themselves (pause, resume, status, check) live in
// index.js; everything here is pure apart from the injected reply and log.
const {NOT_CHECKS} = require('./failures');
const {PauseArgError} = require('./pause');
const {RuleArgError} = require('./date-rules');

const COMMANDS = ['pause', 'resume', 'status', 'check', 'exclude', 'include', 'excluded', 'rules', 'before', 'mindays'];
// The least time between the last Check (scheduled or Dry run) and a /check.
const CHECK_GAP_MS = 10 * 60 * 1000;

const HELP = [
    'Commands:',
    '/pause - stop Checks until /resume',
    '/pause 3h (or 90m, 2d, 2026-12-20) - stop Checks until then',
    '/resume - start Checks again',
    '/status - stats, paused or running, next Check, Login stop',
    '/check - run a Dry run now (never reschedules)',
    '',
    'Date rules (apply from the next Check):',
    '/rules - show the Date rules',
    '/excluded - list the Excluded dates',
    '/exclude 2027-01-10 (or 2027-01-10..2027-01-20, comma lists) - never book these dates',
    '/include 2027-01-12 (same forms) - allow excluded dates again',
    '/before 2027-06-01 (or none) - only dates before this one',
    '/mindays 2 - only dates at least this many days from today (0-60)',
].join('\n');

// "/pause@my_bot 3h" -> {name: 'pause', args: ['3h']}. Text that is not a known
// command gives name 'help' (unknown text gets the help reply).
function parseCommand(text) {
    const words = String(text || '').trim().split(/\s+/).filter(Boolean);
    const match = words.length ? /^\/([a-z_]+)(?:@\w+)?$/i.exec(words[0]) : null;
    const name = match ? match[1].toLowerCase() : null;
    return {name: COMMANDS.includes(name) ? name : 'help', args: words.slice(1)};
}

// Routing by chat (one poller per token). accounts: [{id, chatId}]. A command
// may name its Account first ("/pause alex 3h"); it must when several Accounts
// share the chat. Returns {account, args}, {unauthorized: true} or {error}.
function routeCommand(chatId, args, accounts) {
    const inChat = accounts.filter(account => account.chatId !== undefined && account.chatId !== null &&
        String(account.chatId).trim() !== '' && String(account.chatId).trim() === String(chatId));
    if (inChat.length === 0) return {unauthorized: true};
    const named = args.length ? inChat.find(account => account.id === args[0]) : undefined;
    if (named) return {account: named, args: args.slice(1)};
    if (inChat.length === 1) return {account: inChat[0], args};
    return {error: `Several Accounts use this chat; name one first, e.g. /status ${inChat[0].id}. Accounts: ${inChat.map(a => a.id).join(', ')}.`};
}

// Time of the last Check, Dry runs included, from the attempt log; null if none.
function lastCheckAt(records) {
    for (let i = records.length - 1; i >= 0; i--) {
        const record = records[i];
        if (!NOT_CHECKS.has(record.status) || record.status === 'dry-run') return new Date(record.timestamp);
    }
    return null;
}

// Why a /check is refused, or null when it may run. loginStop: {stopped, since}.
function checkRefusal({running, loginStop, lastCheck, now}) {
    if (loginStop && loginStop.stopped) {
        return `Not run: Login stop${loginStop.since ? ` since ${loginStop.since}` : ''}. Fix config.env to clear it.`;
    }
    if (running) return 'Not run: a Check is running now. Try again when it has finished.';
    if (lastCheck) {
        const waitMs = lastCheck.getTime() + CHECK_GAP_MS - now.getTime();
        if (waitMs > 0) {
            const ago = Math.max(0, Math.floor((now.getTime() - lastCheck.getTime()) / 60000));
            return `Not run: the last Check was ${ago} min ago. Try again in ${Math.ceil(waitMs / 60000)} min.`;
        }
    }
    return null;
}

function sender(from) {
    if (!from) return null;
    if (from.username) return `@${from.username}`;
    return [from.first_name, from.last_name].filter(Boolean).join(' ') || (from.id !== undefined ? `user ${from.id}` : null);
}

/**
 * accounts(): [{id, chatId}], read on every message so config.env edits apply.
 * actions: {pause, resume, status, check, and the Date rule commands}(account, {args, by, now}) -> reply text.
 * reply(chatId, text), log(text).
 */
function createCommandHandler({accounts, actions, reply, log = () => {}, now = () => new Date()}) {
    const ignoredChats = new Set();

    return async function handle(message) {
        if (!message || !message.chat || typeof message.text !== 'string') return;
        const chatId = message.chat.id;
        const {name, args} = parseCommand(message.text);
        const route = routeCommand(chatId, args, accounts());
        if (route.unauthorized) {
            // No reply: the bot does not reveal itself to other chats.
            if (!ignoredChats.has(String(chatId))) {
                ignoredChats.add(String(chatId));
                log(`Ignoring Telegram messages from chat ${chatId}: not an Account's chat`);
            }
            return;
        }
        if (route.error) return reply(chatId, route.error);
        if (name === 'help') return reply(chatId, HELP);
        log(`Telegram command /${name}${route.args.length ? ' ' + route.args.join(' ') : ''} for Account ${route.account.id}`);
        let text;
        try {
            text = await actions[name](route.account, {args: route.args, by: sender(message.from), now: now()});
        } catch (err) {
            if (err instanceof PauseArgError) {
                text = `${err.message}\n\n${HELP}`;
            } else if (err instanceof RuleArgError) {
                text = err.message;
            } else {
                log(`Command /${name} failed: ${err.stack || err.message}`);
                text = `/${name} failed: ${err.message}`;
            }
        }
        if (text) await reply(chatId, text);
    };
}

module.exports = {parseCommand, routeCommand, lastCheckAt, checkRefusal, createCommandHandler, CHECK_GAP_MS, HELP, COMMANDS};
