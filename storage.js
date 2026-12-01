const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

/**
 * Persistent storage abstraction supporting:
 * 1. Upstash Redis / Vercel KV REST API (when KV_REST_API_* or UPSTASH_REDIS_REST_* env vars are set)
 * 2. Local JSON file storage with atomic writes (fallback for Node/Render/Railway/local)
 */

const kvUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const kvToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const useKV = Boolean(kvUrl && kvToken);

function mergeById(existing = [], incoming = [], idKey = 'id') {
    const map = new Map();
    for (const item of existing) {
        if (item && item[idKey]) {
            map.set(item[idKey], item);
        }
    }
    for (const item of incoming) {
        if (item && item[idKey]) {
            const prev = map.get(item[idKey]);
            if (!prev) {
                map.set(item[idKey], item);
            } else if (item.isRead && !prev.isRead) {
                map.set(item[idKey], { ...prev, isRead: true });
            }
        }
    }
    return Array.from(map.values()).sort((a, b) => {
        return new Date(b.timestamp || 0) - new Date(a.timestamp || 0);
    });
}

class KVStore {
    constructor(url, token) {
        this.url = url.replace(/\/+$/, '');
        this.token = token;
    }

    async command(...args) {
        const res = await fetch(this.url, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${this.token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(args)
        });
        if (!res.ok) {
            const text = await res.text();
            throw new Error(`KV command failed (${res.status}): ${text}`);
        }
        const data = await res.json();
        if (data.error) {
            throw new Error(`KV error: ${data.error}`);
        }
        return data.result;
    }

    async getJSON(key, fallback = null) {
        const raw = await this.command('GET', key);
        if (raw === null || raw === undefined) return fallback;
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
    }

    async setJSON(key, value) {
        await this.command('SET', key, JSON.stringify(value));
    }

    async createInbox(inboxId, inboxData) {
        await Promise.all([
            this.setJSON(`inbox:${inboxId}`, inboxData),
            this.setJSON(`messages:${inboxId}`, []),
            this.setJSON(`messageLogs:${inboxId}`, []),
            this.setJSON(`clickLogs:${inboxId}`, [])
        ]);
    }

    async getInbox(inboxId) {
        return this.getJSON(`inbox:${inboxId}`, null);
    }

    async hasInbox(inboxId) {
        const exists = await this.command('EXISTS', `inbox:${inboxId}`);
        return exists === 1;
    }

    async ensureInbox(inboxId, createdAt = new Date().toISOString()) {
        const existing = await this.getInbox(inboxId);
        if (existing) return existing;
        const inboxData = { id: inboxId, createdAt, messageCount: 0 };
        await this.createInbox(inboxId, inboxData);
        return inboxData;
    }

    async restoreInbox(inboxId, { createdAt, messages = [], messageLogs = [], clickLogs = [] } = {}) {
        const [existingInbox, existingMsgs, existingLogs, existingClicks] = await Promise.all([
            this.getInbox(inboxId),
            this.getMessages(inboxId),
            this.getMessageLogs(inboxId),
            this.getClickLogs(inboxId)
        ]);

        const mergedMsgs = mergeById(existingMsgs, messages, 'id');
        const mergedLogs = mergeById(existingLogs, messageLogs, 'messageId');
        const mergedClicks = mergeById(existingClicks, clickLogs, 'clickId');

        const inbox = existingInbox || {
            id: inboxId,
            createdAt: createdAt || new Date().toISOString(),
            messageCount: 0
        };
        inbox.messageCount = mergedMsgs.length;

        await Promise.all([
            this.setJSON(`inbox:${inboxId}`, inbox),
            this.setJSON(`messages:${inboxId}`, mergedMsgs),
            this.setJSON(`messageLogs:${inboxId}`, mergedLogs),
            this.setJSON(`clickLogs:${inboxId}`, mergedClicks)
        ]);

        return { inbox, messages: mergedMsgs, messageLogs: mergedLogs };
    }

    async getMessages(inboxId) {
        return this.getJSON(`messages:${inboxId}`, []);
    }

    async getMessageLogs(inboxId) {
        return this.getJSON(`messageLogs:${inboxId}`, []);
    }

    async getClickLogs(inboxId) {
        return this.getJSON(`clickLogs:${inboxId}`, []);
    }

    async addMessage(inboxId, message, deliveryLog) {
        const [inbox, msgs, logs] = await Promise.all([
            this.getInbox(inboxId),
            this.getMessages(inboxId),
            this.getMessageLogs(inboxId)
        ]);
        if (!inbox) return false;

        msgs.unshift(message);
        logs.unshift(deliveryLog);
        inbox.messageCount = msgs.length;

        await Promise.all([
            this.setJSON(`messages:${inboxId}`, msgs),
            this.setJSON(`messageLogs:${inboxId}`, logs),
            this.setJSON(`inbox:${inboxId}`, inbox)
        ]);
        return true;
    }

    async markMessageRead(inboxId, messageId) {
        const msgs = await this.getMessages(inboxId);
        const msg = msgs.find(m => m.id === messageId);
        if (!msg) return false;
        msg.isRead = true;
        await this.setJSON(`messages:${inboxId}`, msgs);
        return true;
    }

    async deleteMessage(inboxId, messageId) {
        const [inbox, msgs] = await Promise.all([
            this.getInbox(inboxId),
            this.getMessages(inboxId)
        ]);
        const filtered = msgs.filter(m => m.id !== messageId);
        if (filtered.length === msgs.length) return false;

        const ops = [this.setJSON(`messages:${inboxId}`, filtered)];
        if (inbox) {
            inbox.messageCount = filtered.length;
            ops.push(this.setJSON(`inbox:${inboxId}`, inbox));
        }
        await Promise.all(ops);
        return true;
    }

    async addClickLog(inboxId, clickLog) {
        const clicks = await this.getClickLogs(inboxId);
        clicks.unshift(clickLog);
        await this.setJSON(`clickLogs:${inboxId}`, clicks);
    }
}

class FileStore {
    constructor(filePath) {
        this.filePath = filePath;
        this.data = {
            inboxes: {},
            messages: {},
            messageLogs: {},
            clickLogs: {}
        };
        this.writeQueue = Promise.resolve();
        this.loaded = false;

        if (process.env.VERCEL) {
            console.warn(
                '[storage] Running on Vercel without KV_REST_API_URL / UPSTASH_REDIS_REST_URL. ' +
                'Falling back to /tmp file storage, which is ephemeral across serverless cold starts.'
            );
        }
    }

    ensureLoaded() {
        if (this.loaded) return;
        this.loaded = true;
        try {
            if (fs.existsSync(this.filePath)) {
                const raw = fs.readFileSync(this.filePath, 'utf8');
                if (raw.trim()) {
                    const parsed = JSON.parse(raw);
                    this.data = {
                        inboxes: parsed.inboxes || {},
                        messages: parsed.messages || {},
                        messageLogs: parsed.messageLogs || {},
                        clickLogs: parsed.clickLogs || {}
                    };
                }
            }
        } catch (err) {
            console.error('[storage] Failed to load data file, starting fresh:', err.message);
        }
    }

    persist() {
        const snapshot = JSON.stringify(this.data);
        this.writeQueue = this.writeQueue
            .then(async () => {
                const dir = path.dirname(this.filePath);
                await fsp.mkdir(dir, { recursive: true });
                const tmpPath = `${this.filePath}.tmp`;
                await fsp.writeFile(tmpPath, snapshot, 'utf8');
                await fsp.rename(tmpPath, this.filePath);
            })
            .catch(err => {
                console.error('[storage] Failed to persist data file:', err.message);
            });
        return this.writeQueue;
    }

    async createInbox(inboxId, inboxData) {
        this.ensureLoaded();
        this.data.inboxes[inboxId] = inboxData;
        this.data.messages[inboxId] = [];
        this.data.messageLogs[inboxId] = [];
        this.data.clickLogs[inboxId] = [];
        await this.persist();
    }

    async getInbox(inboxId) {
        this.ensureLoaded();
        return this.data.inboxes[inboxId] || null;
    }

    async hasInbox(inboxId) {
        this.ensureLoaded();
        return Object.prototype.hasOwnProperty.call(this.data.inboxes, inboxId);
    }

    async ensureInbox(inboxId, createdAt = new Date().toISOString()) {
        this.ensureLoaded();
        if (this.data.inboxes[inboxId]) {
            return this.data.inboxes[inboxId];
        }
        const inboxData = { id: inboxId, createdAt, messageCount: 0 };
        await this.createInbox(inboxId, inboxData);
        return inboxData;
    }

    async restoreInbox(inboxId, { createdAt, messages = [], messageLogs = [], clickLogs = [] } = {}) {
        this.ensureLoaded();
        const existingInbox = this.data.inboxes[inboxId];
        const mergedMsgs = mergeById(this.data.messages[inboxId] || [], messages, 'id');
        const mergedLogs = mergeById(this.data.messageLogs[inboxId] || [], messageLogs, 'messageId');
        const mergedClicks = mergeById(this.data.clickLogs[inboxId] || [], clickLogs, 'clickId');

        const inbox = existingInbox || {
            id: inboxId,
            createdAt: createdAt || new Date().toISOString(),
            messageCount: 0
        };
        inbox.messageCount = mergedMsgs.length;

        this.data.inboxes[inboxId] = inbox;
        this.data.messages[inboxId] = mergedMsgs;
        this.data.messageLogs[inboxId] = mergedLogs;
        this.data.clickLogs[inboxId] = mergedClicks;

        await this.persist();
        return { inbox, messages: mergedMsgs, messageLogs: mergedLogs };
    }

    async getMessages(inboxId) {
        this.ensureLoaded();
        return this.data.messages[inboxId] || [];
    }

    async getMessageLogs(inboxId) {
        this.ensureLoaded();
        return this.data.messageLogs[inboxId] || [];
    }

    async getClickLogs(inboxId) {
        this.ensureLoaded();
        return this.data.clickLogs[inboxId] || [];
    }

    async addMessage(inboxId, message, deliveryLog) {
        this.ensureLoaded();
        const inbox = this.data.inboxes[inboxId];
        if (!inbox) return false;

        if (!this.data.messages[inboxId]) this.data.messages[inboxId] = [];
        if (!this.data.messageLogs[inboxId]) this.data.messageLogs[inboxId] = [];

        this.data.messages[inboxId].unshift(message);
        this.data.messageLogs[inboxId].unshift(deliveryLog);
        inbox.messageCount = this.data.messages[inboxId].length;

        await this.persist();
        return true;
    }

    async markMessageRead(inboxId, messageId) {
        this.ensureLoaded();
        const msgs = this.data.messages[inboxId] || [];
        const msg = msgs.find(m => m.id === messageId);
        if (!msg) return false;
        msg.isRead = true;
        await this.persist();
        return true;
    }

    async deleteMessage(inboxId, messageId) {
        this.ensureLoaded();
        const msgs = this.data.messages[inboxId] || [];
        const filtered = msgs.filter(m => m.id !== messageId);
        if (filtered.length === msgs.length) return false;

        this.data.messages[inboxId] = filtered;
        const inbox = this.data.inboxes[inboxId];
        if (inbox) {
            inbox.messageCount = filtered.length;
        }
        await this.persist();
        return true;
    }

    async addClickLog(inboxId, clickLog) {
        this.ensureLoaded();
        if (!this.data.clickLogs[inboxId]) this.data.clickLogs[inboxId] = [];
        this.data.clickLogs[inboxId].unshift(clickLog);
        await this.persist();
    }
}

const defaultFilePath = process.env.DATA_FILE ||
    (process.env.VERCEL ? '/tmp/ngl-clone-data.json' : path.join(__dirname, 'data', 'db.json'));

const store = useKV ? new KVStore(kvUrl, kvToken) : new FileStore(defaultFilePath);

module.exports = store;
