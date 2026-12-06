
const {
    default: makeWASocket,
    DisconnectReason,
    fetchLatestWaWebVersion,
    generateWAMessageFromContent,
    normalizeMessageContent,
    makeCacheableSignalKeyStore,
    initAuthCreds,
    BufferJSON,
    proto
} = require('@whiskeysockets/baileys');

const { MongoClient } = require('mongodb');
const { randomBytes } = require('node:crypto');
const express = require('express');
const logger = require('pino')({ level: 'silent' });

// ================= SETTINGS =================

const MONGODB_URI = (process.env.MONGODB_URI || '').trim();

const EMERGENCY_CONTACT = '01984698728';

const FACEBOOK_URL = 'https://facebook.com/raj150k';

const INSTAGRAM_URL =
    'https://www.instagram.com/raj.150k?avpt=MTVxMmZ4NWdpb3h1OQ==';

let PHONE = (process.env.PHONE || EMERGENCY_CONTACT).replace(/\D/g, '');

if (/^01\d{9}$/.test(PHONE)) {
    PHONE = '88' + PHONE;
}

const IDLE_MS = 5 * 60_000;
const REPLY_WINDOW_MS = 30 * 60_000;
const MAX_REPLIES = 1;
const DELETE_AFTER_MS = 5 * 60_000;

// ================= STATE =================

let sock = null;
let connected = false;
let lastActive = 0;

let authCollection = null;
let retryTimer = null;
let pairingTimer = null;

let cachedVersion = null;
let versionChecked = false;

const replyLimits = new Map();
const botMessageIds = new Set();

const isOffline = () => Date.now() - lastActive >= IDLE_MS;

// ================= ERROR HANDLER =================

function errorText(error) {
    return String(error?.message || error || 'Unknown error')
        .replace(/mongodb(?:\+srv)?:\/\/[^\r\n]*/gi, '[MongoDB URI hidden]');
}

// ================= VERSION RESOLVER =================

async function getWhatsAppVersion() {

    if (versionChecked) {
        return cachedVersion;
    }

    versionChecked = true;

    console.log('Checking WhatsApp Live Version...');

    try {
        const result = await fetchLatestWaWebVersion({
            signal: AbortSignal.timeout(8000)
        });

        if (
            result?.isLatest === true &&
            Array.isArray(result.version) &&
            result.version.length === 3
        ) {
            cachedVersion = result.version;

            console.log(
                'Live WhatsApp Version:',
                cachedVersion.join('.')
            );

            return cachedVersion;
        }

        console.warn(
            'Live version unavailable:',
            errorText(result?.error || 'Version not confirmed')
        );

    } catch (error) {
        console.warn(
            'Live version request failed:',
            errorText(error)
        );
    }

    // Use the bundled version supplied by Baileys.
    // Do not repeatedly request the live endpoint.

    console.warn(
        'Using Baileys bundled WhatsApp version.'
    );

    cachedVersion = null;

    return null;
}

// ================= RENDER STATUS =================

const app = express();

app.get('/', (_, res) => {

    const connection = connected
        ? 'Connected ✅'
        : 'Not connected ❌';

    const mode = !connected
        ? 'Waiting for WhatsApp'
        : isOffline()
            ? 'OFFLINE 💤 (auto-reply ON)'
            : 'ONLINE 🟢 (auto-reply OFF)';

    res.set('Cache-Control', 'no-store')
        .type('text/plain')
        .send(
            `Ghost Hunter alive ✅\nWhatsApp: ${connection}\nMode: ${mode}\n`
        );
});

const port = Number(process.env.PORT) || 3000;

app.listen(port, '0.0.0.0', () => {
    console.log(`Server started on port ${port}`);
});

// ================= MONGODB AUTH =================

async function useMongoAuthState(collection) {

    const encode = value =>
        JSON.stringify(value, BufferJSON.replacer);

    const decode = value =>
        JSON.parse(value, BufferJSON.reviver);

    const saved = await collection.findOne({
        _id: 'creds'
    });

    const creds = saved
        ? decode(saved.value)
        : initAuthCreds();

    let pending = Promise.resolve();

    function queue(work) {
        const job = pending.then(work);
        pending = job.catch(() => {});
        return job;
    }

    return {

        state: {
            creds,

            keys: {

                async get(type, ids) {

                    if (!ids.length) return {};

                    await pending;

                    const docs = await collection.find({
                        _id: {
                            $in: ids.map(id => `${type}-${id}`)
                        }
                    }).toArray();

                    const values = new Map(
                        docs.map(doc => [doc._id, doc.value])
                    );

                    return Object.fromEntries(
                        ids.map(id => {

                            const stored = values.get(
                                `${type}-${id}`
                            );

                            let value = stored == null
                                ? null
                                : decode(stored);

                            if (
                                type === 'app-state-sync-key' &&
                                value
                            ) {
                                value =
                                    proto.Message.AppStateSyncKeyData.fromObject(value);
                            }

                            return [id, value];
                        })
                    );
                },

                set(updates) {

                    return queue(async () => {

                        const operations = [];

                        for (
                            const [type, entries]
                            of Object.entries(updates)
                        ) {

                            for (
                                const [id, value]
                                of Object.entries(entries)
                            ) {

                                const _id = `${type}-${id}`;

                                if (value == null) {

                                    operations.push({
                                        deleteOne: {
                                            filter: { _id }
                                        }
                                    });

                                } else {

                                    operations.push({
                                        replaceOne: {
                                            filter: { _id },

                                            replacement: {
                                                _id,
                                                value: encode(value)
                                            },

                                            upsert: true
                                        }
                                    });
                                }
                            }
                        }

                        if (operations.length) {
                            await collection.bulkWrite(operations);
                        }
                    });
                }
            }
        },

        saveCreds: () => queue(() =>
            collection.replaceOne(
                { _id: 'creds' },
                {
                    _id: 'creds',
                    value: encode(creds)
                },
                { upsert: true }
            )
        ),

        flush: () => pending,

        clear: () => queue(() =>
            collection.deleteMany({})
        )
    };
}

async function getAuth() {

    if (authCollection) {
        return useMongoAuthState(authCollection);
    }

    const client = new MongoClient(MONGODB_URI, {
        serverSelectionTimeoutMS: 15000
    });

    try {

        await client.connect();

        const collection = client
            .db('ghostbot')
            .collection('session');

        const auth = await useMongoAuthState(collection);

        authCollection = collection;

        console.log('MongoDB connected ✅');

        return auth;

    } catch (error) {

        await client.close().catch(() => {});

        throw error;
    }
}

// ================= MESSAGE HELPERS =================

function rememberBotMessage(id) {

    if (!id || botMessageIds.has(id)) return;

    botMessageIds.add(id);

    setTimeout(() => {
        botMessageIds.delete(id);
    }, IDLE_MS + 60000).unref();
}

async function sendBotMessage(s, jid, content) {

    const messageId =
        '3EB0' +
        randomBytes(9).toString('hex').toUpperCase();

    rememberBotMessage(messageId);

    const sent = await s.sendMessage(
        jid,
        content,
        { messageId }
    );

    rememberBotMessage(sent?.key?.id);

    return sent;
}

async function setUnavailable(s) {

    if (sock !== s || !connected || !isOffline()) {
        return;
    }

    try {
        await s.sendPresenceUpdate('unavailable');
    } catch {}
}

function isUserMessage(message) {

    const content = normalizeMessageContent(message);

    if (
        !content ||
        content.protocolMessage ||
        content.reactionMessage
    ) {
        return false;
    }

    return [
        'conversation',
        'extendedTextMessage',
        'imageMessage',
        'videoMessage',
        'audioMessage',
        'documentMessage',
        'stickerMessage',
        'contactMessage',
        'contactsArrayMessage',
        'locationMessage',
        'liveLocationMessage',
        'pollCreationMessage',
        'pollCreationMessageV2',
        'pollCreationMessageV3'
    ].some(type => Boolean(content[type]));
}

function extractNumber(key) {

    for (const candidate of [
        key.remoteJid,
        key.remoteJidAlt,
        key.senderPn,
        key.participantPn
    ]) {

        if (typeof candidate !== 'string') continue;

        const match = candidate.match(
            /^([1-9]\d{7,14})(?::\d+)?@s\.whatsapp\.net$/
        );

        if (match) return match[1];
    }

    return '';
}

// ================= AUTO REPLY =================

async function sendReplyWithButtons(s, jid, name, number) {

    const numberLine = number
        ? `🌐 Number : +${number}\n\n`
        : '';

    const text = `Hey ${name} 🌸

${numberLine}Welcome to RA J Personal Assistant With Ghost Hunter 🤖

📩 Your message has been received successfully.

Boss is currently offline or busy 💤
But don't worry — your message has been forwarded successfully ✅

💬 As soon as Boss comes online, you'll get a reply.

⏳ Please wait patiently...

😎 My Boss : RA J
⚡ Assistant : Ghost Hunter
📞 Emergency Contact : ${EMERGENCY_CONTACT}

⚠️ NOTICE: This message will be automatically deleted after 5 minutes. ⏳
✨ Thank you for messaging ✨`;

    let sent;

    try {

        const buttons = [
            ['📘 Facebook', FACEBOOK_URL],
            ['📸 Instagram', INSTAGRAM_URL]
        ].map(([label, url]) => ({

            name: 'cta_url',

            buttonParamsJson: JSON.stringify({
                display_text: label,
                url,
                merchant_url: url
            })
        }));

        sent = generateWAMessageFromContent(jid, {

            viewOnceMessage: {

                message: {

                    messageContextInfo: {
                        deviceListMetadata: {},
                        deviceListMetadataVersion: 2
                    },

                    interactiveMessage:
                        proto.Message.InteractiveMessage.fromObject({

                            header: {
                                title: '',
                                hasMediaAttachment: false
                            },

                            body: { text },

                            footer: {
                                text: '👇 Tap a button below 👇'
                            },

                            nativeFlowMessage: {
                                buttons
                            }
                        })
                }
            }

        }, {
            userJid: s.user.id
        });

        rememberBotMessage(sent.key.id);

        await s.relayMessage(
            jid,
            sent.message,
            {
                messageId: sent.key.id,

                additionalNodes: [{
                    tag: 'biz',
                    attrs: {},

                    content: [{
                        tag: 'interactive',
                        attrs: {
                            type: 'native_flow',
                            v: '1'
                        },

                        content: [{
                            tag: 'native_flow',
                            attrs: {
                                v: '9',
                                name: 'mixed'
                            }
                        }]
                    }]
                }]
            }
        );

    } catch (error) {

        console.warn(
            'Button send failed:',
            errorText(error)
        );

        sent = await sendBotMessage(s, jid, {
            text:
                text +
                `\n\n━━━━━━━━━━━━━━\n📘 Facebook : ${FACEBOOK_URL}\n📸 Instagram : ${INSTAGRAM_URL}\n📞 Emergency : ${EMERGENCY_CONTACT}`
        });
    }

    await setUnavailable(s);

    return sent;
}

// ================= DELETE REPLY =================

async function deleteBotReply(jid, key) {

    const s = sock;

    if (!s || !connected || !key?.id) return;

    try {

        await sendBotMessage(s, jid, {
            delete: key
        });

        await setUnavailable(s);

    } catch (error) {

        console.warn(
            'Delete failed:',
            errorText(error)
        );
    }
}

// ================= INCOMING MESSAGES =================

async function handleMessages(
    s,
    { messages = [], type }
) {

    for (const msg of messages) {

        if (sock !== s || !connected) return;

        if (!msg.key || !isUserMessage(msg.message)) {
            continue;
        }

        const key = msg.key;

        if (key.fromMe) {

            if (botMessageIds.has(key.id)) continue;

            const now = Date.now();

            const sentAt =
                Number(msg.messageTimestamp?.toString() || 0) * 1000;

            if (
                sentAt >= now - IDLE_MS &&
                sentAt <= now + 10000
            ) {

                lastActive = Math.max(
                    lastActive,
                    Math.min(sentAt, now)
                );
            }

            continue;
        }

        const jid = key.remoteJid;

        if (
            type !== 'notify' ||
            typeof jid !== 'string'
        ) {
            continue;
        }

        if (
            !/@(?:s\.whatsapp\.net|lid)$/.test(jid) ||
            !isOffline()
        ) {
            continue;
        }

        const now = Date.now();

        let limit = replyLimits.get(jid);

        if (
            !limit ||
            now - limit.since >= REPLY_WINDOW_MS
        ) {

            limit = {
                since: now,
                count: 0
            };

            replyLimits.set(jid, limit);
        }

        if (limit.count >= MAX_REPLIES) continue;

        limit.count++;

        try {

            const sent = await sendReplyWithButtons(
                s,
                jid,
                msg.pushName || 'Friend',
                extractNumber(key)
            );

            console.log(
                `Replied to private chat [${limit.count}/${MAX_REPLIES}]`
            );

            if (sent?.key?.id) {

                setTimeout(
                    () => void deleteBotReply(jid, sent.key),
                    DELETE_AFTER_MS
                ).unref();
            }

        } catch (error) {

            limit.count--;

            console.error(
                'Reply failed:',
                errorText(error)
            );
        }
    }
}

// ================= RECONNECT =================

function retryIn(ms) {

    if (retryTimer) return;

    retryTimer = setTimeout(() => {

        retryTimer = null;

        void start();

    }, ms);
}

// ================= WHATSAPP CONNECTION =================

async function start() {

    try {

        const auth = await getAuth();

        const version = await getWhatsAppVersion();

        const socketOptions = {

            logger,

            auth: {
                creds: auth.state.creds,

                keys: makeCacheableSignalKeyStore(
                    auth.state.keys,
                    logger
                )
            },

            printQRInTerminal: false,
            emitOwnEvents: false,
            markOnlineOnConnect: false,

            browser: [
                'Ubuntu',
                'Chrome',
                '20.0.04'
            ]
        };

        // Only pass a confirmed live version.
        // Otherwise Baileys uses its bundled default.

        if (version) {
            socketOptions.version = version;
        }

        const s = makeWASocket(socketOptions);

        sock = s;

        let pairingRequested = false;
        let pairingInProgress = false;

        // ================= CREDS UPDATE =================

        s.ev.on('creds.update', update => {

            if (sock !== s) return;

            Object.assign(auth.state.creds, update);

            void auth.saveCreds().catch(error => {

                console.error(
                    'Session save error:',
                    errorText(error)
                );
            });
        });

        // ================= CONNECTION UPDATE =================

        s.ev.on('connection.update', async ({
            connection,
            qr,
            lastDisconnect
        }) => {

            if (sock !== s) return;

            // CONNECTION CLOSED

            if (connection === 'close') {

                connected = false;
                sock = null;

                if (pairingTimer) {
                    clearTimeout(pairingTimer);
                    pairingTimer = null;
                }

                await auth.flush();

                const status =
                    lastDisconnect?.error?.output?.statusCode;

                if (
                    status === DisconnectReason.connectionReplaced
                ) {

                    console.warn(
                        'Connection replaced — একই সেশন দিয়ে একটাই বট চালাও।'
                    );

                    return;
                }

                // Only clear genuinely invalid sessions.

                const invalidSessionStatuses = new Set([
                    DisconnectReason.loggedOut,
                    DisconnectReason.badSession,
                    DisconnectReason.multideviceMismatch
                ]);

                if (invalidSessionStatuses.has(status)) {

                    console.warn(
                        `Invalid session (${status}).`
                    );

                    try {

                        await auth.clear();
                        await auth.flush();

                        console.log(
                            'Old WhatsApp session cleared ✅'
                        );

                    } catch (error) {

                        console.error(
                            'Session reset error:',
                            errorText(error)
                        );
                    }

                    retryIn(15000);

                    return;
                }

                if (status === 405) {

                    console.warn(
                        'WhatsApp rejected connection (405).'
                    );

                    console.warn(
                        'Session preserved. Waiting before retry.'
                    );

                    retryIn(60000);

                    return;
                }

                if (status === 429) {

                    console.warn(
                        'Rate limited. Waiting before retry.'
                    );

                    retryIn(120000);

                    return;
                }

                console.log(
                    `Reconnecting... (${status ?? 'unknown'})`
                );

                retryIn(
                    status === DisconnectReason.restartRequired
                        ? 1000
                        : 15000
                );

                return;
            }

            // CONNECTION OPEN

            if (connection === 'open') {

                connected = true;

                if (pairingTimer) {
                    clearTimeout(pairingTimer);
                    pairingTimer = null;
                }

                console.log(
                    'Ghost Hunter Running... ✅'
                );

                await setUnavailable(s);

                return;
            }

            // ================= PAIRING CODE =================

            if (
                !auth.state.creds.registered &&
                !pairingRequested &&
                !pairingInProgress &&
                (qr || connection === 'connecting')
            ) {

                pairingInProgress = true;

                pairingTimer = setTimeout(async () => {

                    pairingTimer = null;

                    if (
                        sock !== s ||
                        connected ||
                        auth.state.creds.registered
                    ) {

                        pairingInProgress = false;

                        return;
                    }

                    try {

                        console.log(
                            'Requesting WhatsApp Pairing Code...'
                        );

                        const code =
                            await s.requestPairingCode(PHONE);

                        if (sock === s && !connected) {

                            console.log('\n==============================');

                            console.log(
                                'WHATSAPP PAIRING CODE:',
                                code
                            );

                            console.log(
                                '==============================\n'
                            );

                            pairingRequested = true;
                        }

                    } catch (error) {

                        console.error(
                            'Pairing error:',
                            errorText(error)
                        );

                    } finally {

                        pairingInProgress = false;
                    }

                }, 3000);

                pairingTimer.unref();
            }
        });

        // ================= MESSAGE LISTENER =================

        s.ev.on('messages.upsert', update => {

            void handleMessages(s, update).catch(error => {

                console.error(
                    'Message handler error:',
                    errorText(error)
                );
            });
        });

    } catch (error) {

        console.error(
            'Start error:',
            errorText(error)
        );

        retryIn(60000);
    }
}

// ================= CLEANUP =================

setInterval(() => {

    const now = Date.now();

    for (const [jid, limit] of replyLimits) {

        if (now - limit.since >= REPLY_WINDOW_MS) {
            replyLimits.delete(jid);
        }
    }

}, 60000).unref();

// ================= START BOT =================

if (
    !/^mongodb(?:\+srv)?:\/\//.test(MONGODB_URI) ||
    /<db_password>|<password>|PASSWORD_HERE/i.test(MONGODB_URI)
) {

    console.error(
        'Setup error: Render Environment-এ সঠিক MONGODB_URI বসাও।'
    );

} else if (!/^[1-9]\d{7,14}$/.test(PHONE)) {

    console.error(
        'Setup error: PHONE-এ কান্ট্রি কোডসহ WhatsApp নম্বর দাও, + ছাড়া।'
    );

} else {

    void start();
}
