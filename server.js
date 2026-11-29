const express = require('express');
const { randomUUID: uuidv4 } = require('crypto');
const QRCode = require('qrcode');
const path = require('path');
const url = require('url');

const app = express();
const PORT = process.env.PORT || 3000;

// In-memory storage (use a database in production)
const inboxes = new Map();
const messages = new Map();
const messageLogs = new Map(); // Track how messages were sent
const clickLogs = new Map();   // Track link clicks (separate from messages)

// IP Geolocation cache (avoid repeated API calls for same IP)
const geoCache = new Map();
const GEO_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours

// Helper: Get geolocation for IP (uses ipapi.co free tier - 1000 req/day)
async function getGeoLocation(ip) {
    // Skip local/private IPs
    if (!ip || ip === '::1' || ip === '127.0.0.1' || ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('172.')) {
        return { city: 'Local', region: 'Local', country: 'Local', countryCode: 'LOC', isp: 'Local Network' };
    }

    // Check cache
    const cached = geoCache.get(ip);
    if (cached && Date.now() - cached.timestamp < GEO_CACHE_TTL) {
        return cached.data;
    }

    try {
        // Use ipapi.co (free, no API key needed for basic usage)
        const response = await fetch(`https://ipapi.co/${ip}/json/`, {
            headers: { 'User-Agent': 'ngl-clone/1.0' },
            timeout: 3000
        });

        if (response.ok) {
            const data = await response.json();
            const geo = {
                city: data.city || 'Unknown',
                region: data.region || 'Unknown',
                country: data.country_name || 'Unknown',
                countryCode: data.country_code || 'XX',
                isp: data.org || 'Unknown',
                lat: data.latitude,
                lon: data.longitude,
                timezone: data.timezone
            };

            // Cache it
            geoCache.set(ip, { data: geo, timestamp: Date.now() });
            return geo;
        }
    } catch (err) {
        console.log('Geo lookup failed for', ip, err.message);
    }

    // Fallback
    const fallback = { city: 'Unknown', region: 'Unknown', country: 'Unknown', countryCode: 'XX', isp: 'Unknown' };
    geoCache.set(ip, { data: fallback, timestamp: Date.now() });
    return fallback;
}

// Helper: Parse UTM parameters
function parseUTMParams(req) {
    const parsed = url.parse(req.url, true);
    const utm = {};
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'ref', 'source'].forEach(key => {
        if (parsed.query[key]) utm[key] = parsed.query[key];
    });
    return Object.keys(utm).length > 0 ? utm : null;
}

// Helper: Detect Instagram referrer
function detectInstagramReferrer(referrer) {
    if (!referrer) return null;
    const ref = referrer.toLowerCase();
    if (ref.includes('l.instagram.com') || ref.includes('instagram.com')) {
        return {
            platform: 'instagram',
            type: ref.includes('l.instagram.com') ? 'bio_link_wrapper' : 'direct',
            originalReferrer: referrer
        };
    }
    if (ref.includes('t.co')) return { platform: 'twitter', type: 't_co_wrapper', originalReferrer: referrer };
    if (ref.includes('facebook.com') || ref.includes('fb.com')) return { platform: 'facebook', type: 'direct', originalReferrer: referrer };
    if (ref.includes('tiktok.com')) return { platform: 'tiktok', type: 'direct', originalReferrer: referrer };
    if (ref.includes('linkedin.com')) return { platform: 'linkedin', type: 'direct', originalReferrer: referrer };
    return null;
}

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Create a new inbox
app.post('/api/inbox', (req, res) => {
    const inboxId = uuidv4().slice(0, 8);
    const createdAt = new Date().toISOString();

    inboxes.set(inboxId, { id: inboxId, createdAt, messageCount: 0 });
    messages.set(inboxId, []);
    messageLogs.set(inboxId, []);

    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const inboxUrl = `${baseUrl}/inbox/${inboxId}`;
    const sendUrl = `${baseUrl}/send/${inboxId}`;

    res.json({
        inboxId,
        inboxUrl,
        sendUrl,
        createdAt
    });
});

// Get inbox info
app.get('/api/inbox/:inboxId', (req, res) => {
    const { inboxId } = req.params;
    const inbox = inboxes.get(inboxId);

    if (!inbox) {
        return res.status(404).json({ error: 'Inbox not found' });
    }

    const msgs = messages.get(inboxId) || [];
    const logs = messageLogs.get(inboxId) || [];

    res.json({
        ...inbox,
        messages: msgs,
        messageLogs: logs
    });
});

// Send anonymous message
app.post('/api/send/:inboxId', async (req, res) => {
    const { inboxId } = req.params;
    const { content, senderInfo = {}, utmParams, referrerInfo } = req.body;

    if (!content || content.trim().length === 0) {
        return res.status(400).json({ error: 'Message content required' });
    }

    if (!inboxes.has(inboxId)) {
        return res.status(404).json({ error: 'Inbox not found' });
    }

    const messageId = uuidv4();
    const timestamp = new Date().toISOString();

    // Get IP (check X-Forwarded-For for testing/proxy scenarios)
    const ip = req.get('X-Forwarded-For')?.split(',')[0]?.trim() || req.ip || req.connection.remoteAddress;

    // Create message object
    const message = {
        id: messageId,
        content: content.trim(),
        timestamp,
        isRead: false
    };

    // Detect Instagram/social referrer from headers
    const referrerHeader = req.get('Referrer') || req.get('Referer') || 'Direct';
    const detectedReferrer = detectInstagramReferrer(referrerHeader);

    // Get geolocation
    const geo = await getGeoLocation(ip);

    // Validate optional browser GPS coordinates
    let validGps = null;
    if (senderInfo && senderInfo.gps && typeof senderInfo.gps === 'object') {
        const lat = Number(senderInfo.gps.lat);
        const lon = Number(senderInfo.gps.lon);
        const accuracy = Number(senderInfo.gps.accuracy);
        if (Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
            validGps = {
                lat,
                lon,
                accuracy: Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null
            };
        }
    }

    // Create delivery log (how the message was sent)
    const deliveryLog = {
        messageId,
        timestamp,
        method: senderInfo.method || 'web',
        userAgent: req.get('User-Agent') || 'Unknown',
        ip,
        geo,
        gps: validGps,
        referrer: referrerHeader,
        detectedPlatform: detectedReferrer,
        utmParams: utmParams || parseUTMParams(req),
        referrerInfo: referrerInfo || {},
        metadata: {
            contentLength: content.length,
            hasLinks: /https?:\/\//.test(content),
            hasMentions: /@\w+/.test(content)
        }
    };

    // Store message and log
    const inboxMessages = messages.get(inboxId) || [];
    inboxMessages.unshift(message); // Newest first
    messages.set(inboxId, inboxMessages);

    const inboxLogs = messageLogs.get(inboxId) || [];
    inboxLogs.unshift(deliveryLog);
    messageLogs.set(inboxId, inboxLogs);

    // Update inbox message count
    const inbox = inboxes.get(inboxId);
    inbox.messageCount = inboxMessages.length;
    inboxes.set(inboxId, inbox);

    res.json({
        success: true,
        messageId,
        timestamp,
        deliveryLog
    });
});

// Get QR code for sharing
app.get('/api/qr/:inboxId', async (req, res) => {
    const { inboxId } = req.params;
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const sendUrl = `${baseUrl}/send/${inboxId}`;

    try {
        const qrDataUrl = await QRCode.toDataURL(sendUrl, {
            width: 256,
            margin: 2,
            color: {
                dark: '#1a1a2e',
                light: '#ffffff'
            }
        });
        res.json({ qrCode: qrDataUrl, url: sendUrl });
    } catch (err) {
        res.status(500).json({ error: 'Failed to generate QR code' });
    }
});

// Track link clicks (call this when send page loads)
app.post('/api/track-click/:inboxId', async (req, res) => {
    const { inboxId } = req.params;
    const { utmParams, referrerInfo } = req.body;

    if (!inboxes.has(inboxId)) {
        return res.status(404).json({ error: 'Inbox not found' });
    }

    const clickId = uuidv4();
    const timestamp = new Date().toISOString();

    // Get IP (check X-Forwarded-For for testing/proxy scenarios)
    const ip = req.get('X-Forwarded-For')?.split(',')[0]?.trim() || req.ip || req.connection.remoteAddress;

    const referrerHeader = req.get('Referrer') || req.get('Referer') || 'Direct';
    const detectedReferrer = detectInstagramReferrer(referrerHeader);

    // Get geolocation
    const geo = await getGeoLocation(ip);

    const clickLog = {
        clickId,
        timestamp,
        ip,
        geo,
        userAgent: req.get('User-Agent') || 'Unknown',
        referrer: referrerHeader,
        detectedPlatform: detectedReferrer,
        utmParams: utmParams || parseUTMParams(req),
        referrerInfo: referrerInfo || {}
    };

    const inboxClicks = clickLogs.get(inboxId) || [];
    inboxClicks.unshift(clickLog);
    clickLogs.set(inboxId, inboxClicks);

    res.json({ success: true, clickId, geo });
});

// Get click analytics for inbox
app.get('/api/analytics/:inboxId', (req, res) => {
    const { inboxId } = req.params;

    if (!inboxes.has(inboxId)) {
        return res.status(404).json({ error: 'Inbox not found' });
    }

    const clicks = clickLogs.get(inboxId) || [];
    const logs = messageLogs.get(inboxId) || [];

    // Aggregate analytics
    const platformCounts = {};
    const utmSources = {};
    const countryCounts = {};
    const cityCounts = {};
    const hourlyClicks = {};
    const hourlyMessages = {};

    [...clicks, ...logs].forEach(item => {
        const hour = new Date(item.timestamp).getHours();
        if (item.clickId) {
            hourlyClicks[hour] = (hourlyClicks[hour] || 0) + 1;
        } else {
            hourlyMessages[hour] = (hourlyMessages[hour] || 0) + 1;
        }

        if (item.detectedPlatform?.platform) {
            platformCounts[item.detectedPlatform.platform] = (platformCounts[item.detectedPlatform.platform] || 0) + 1;
        }
        if (item.utmParams?.utm_source) {
            utmSources[item.utmParams.utm_source] = (utmSources[item.utmParams.utm_source] || 0) + 1;
        }
        // Geolocation aggregation
        if (item.geo?.country) {
            countryCounts[item.geo.country] = (countryCounts[item.geo.country] || 0) + 1;
        }
        if (item.geo?.city) {
            cityCounts[item.geo.city] = (cityCounts[item.geo.city] || 0) + 1;
        }
    });

    res.json({
        totalClicks: clicks.length,
        totalMessages: logs.length,
        conversionRate: clicks.length > 0 ? ((logs.length / clicks.length) * 100).toFixed(1) : 0,
        platformBreakdown: platformCounts,
        utmSources,
        countryBreakdown: countryCounts,
        cityBreakdown: cityCounts,
        hourlyClicks,
        hourlyMessages,
        recentClicks: clicks.slice(0, 20),
        recentMessages: logs.slice(0, 20)
    });
});

// Mark message as read
app.post('/api/inbox/:inboxId/read/:messageId', (req, res) => {
    const { inboxId, messageId } = req.params;
    const inboxMessages = messages.get(inboxId) || [];

    const message = inboxMessages.find(m => m.id === messageId);
    if (message) {
        message.isRead = true;
        messages.set(inboxId, inboxMessages);
        res.json({ success: true });
    } else {
        res.status(404).json({ error: 'Message not found' });
    }
});

// Delete message
app.delete('/api/inbox/:inboxId/message/:messageId', (req, res) => {
    const { inboxId, messageId } = req.params;
    const inboxMessages = messages.get(inboxId) || [];
    const filtered = inboxMessages.filter(m => m.id !== messageId);

    if (filtered.length !== inboxMessages.length) {
        messages.set(inboxId, filtered);
        const inbox = inboxes.get(inboxId);
        if (inbox) {
            inbox.messageCount = filtered.length;
            inboxes.set(inboxId, inbox);
        }
        res.json({ success: true });
    } else {
        res.status(404).json({ error: 'Message not found' });
    }
});

// Serve frontend pages
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/inbox/:inboxId', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'inbox.html'));
});

app.get('/send/:inboxId', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'send.html'));
});

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`Server running on http://localhost:${PORT}`);
    });
}

module.exports = app;