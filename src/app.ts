import express, { Express } from 'express';
import { Server as HttpServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { ologleEngine } from './signaling/serverCore.js';
import { createIceServerConfig } from './services/iceServers.js';
import { distributedState } from './services/distributedState.js';
import { sanitizeText } from './validation/index.js';
import {
  transcribeAudioWithGemini,
  translateTextWithGemini,
  autoDetectAndTranslateWithGemini,
  generateIcebreakerWithGemini,
  generateAIPracticeReply,
} from './services/geminiService.js';

const allowedOrigins = new Set([
  'https://ologle-five.vercel.app',
  'https://ologle.network',
  'https://www.ologle.network',
  ...(process.env.ALLOWED_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean),
]);

export function isOriginAllowed(origin: string | undefined): boolean {
  if (!origin) return true; // non-browser requests (curl, server-to-server, health monitors)
  if (allowedOrigins.has(origin)) return true;

  // Allow Vercel production and preview deployments
  if (/^https:\/\/[a-zA-Z0-9._-]+\.vercel\.app$/.test(origin)) return true;

  // Allow local development origins
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;

  // Allow hosting self-ping origins
  if (/^https:\/\/[a-zA-Z0-9-]+\.onrender\.com$/.test(origin)) return true;

  return false;
}

// In-memory LRU Response Cache for Gemini endpoints
interface CacheEntry<T> {
  data: T;
  expiry: number;
}
const apiCache = new Map<string, CacheEntry<any>>();
const CACHE_MAX_SIZE = 500;
const CACHE_TTL_MS = 15 * 60 * 1000;

function getCached<T>(key: string): T | null {
  const entry = apiCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiry) {
    apiCache.delete(key);
    return null;
  }
  return entry.data as T;
}

function setCached<T>(key: string, data: T, ttlMs = CACHE_TTL_MS): void {
  if (apiCache.size >= CACHE_MAX_SIZE) {
    const firstKey = apiCache.keys().next().value;
    if (firstKey) apiCache.delete(firstKey);
  }
  apiCache.set(key, { data, expiry: Date.now() + ttlMs });
}

export function sendProblemDetails(
  res: express.Response,
  status: number,
  title: string,
  detail: string,
  typePath: string = 'general-error'
): void {
  res.status(status).setHeader('Content-Type', 'application/problem+json').json({
    type: `https://ologle.vercel.app/errors/${typePath}`,
    title,
    status,
    detail,
  });
}

export function createOlogleApp(): Express {
  const app = express();

  // Security Headers Middleware
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '25mb' }));

  // CORS Middleware for all routes
  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin) {
      if (!isOriginAllowed(origin)) {
        return sendProblemDetails(
          res,
          403,
          'Forbidden',
          'Origin not allowed by CORS security policy.',
          'cors-forbidden'
        );
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      return res.status(204).end();
    }

    next();
  });

  // Rate Limiter Middleware (Sliding window per client IP: max 120 requests per minute)
  const rateLimits = new Map<string, { count: number; resetAt: number }>();
  const RATE_LIMIT_WINDOW_MS = 60 * 1000;
  const MAX_REQUESTS_PER_WINDOW = 120;

  app.use('/api', (req, res, next) => {
    const ip = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let bucket = rateLimits.get(ip);

    if (!bucket || now > bucket.resetAt) {
      bucket = { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS };
      rateLimits.set(ip, bucket);
    } else {
      bucket.count++;
    }

    res.setHeader('X-RateLimit-Limit', MAX_REQUESTS_PER_WINDOW.toString());
    res.setHeader('X-RateLimit-Remaining', Math.max(0, MAX_REQUESTS_PER_WINDOW - bucket.count).toString());
    res.setHeader('X-RateLimit-Reset', Math.ceil(bucket.resetAt / 1000).toString());

    if (bucket.count > MAX_REQUESTS_PER_WINDOW) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', retryAfterSec.toString());
      return sendProblemDetails(
        res,
        429,
        'Too Many Requests',
        'Rate limit exceeded. Please wait a moment before sending another request.',
        'rate-limit-exceeded'
      );
    }
    next();
  });

  // Health and Status Endpoints
  const handleHealth = async (_req: express.Request, res: express.Response) => {
    const isProd = process.env.NODE_ENV === 'production';
    const redisConfigured = distributedState.isConfigured();
    if (redisConfigured) {
      await distributedState.ensureConnected(3500);
    }
    const redisConnected = distributedState.isDistributed();
    const diag = distributedState.getDiagnostics();
    const status = (isProd && !redisConnected) ? 'degraded' : 'ok';

    res.json({
      status,
      service: 'ologle-signaling',
      uptime: process.uptime(),
      timestamp: Date.now(),
      activeSessions: ologleEngine.getActiveSessionsCount(),
      queuedUsers: ologleEngine.getQueuedUsersCount(),
      redis: {
        configured: redisConfigured,
        connected: redisConnected,
        mode: redisConnected ? 'distributed' : (isProd ? 'degraded_in_memory' : 'in_memory'),
        publisherStatus: diag.publisherStatus,
        subscriberStatus: diag.subscriberStatus,
        tlsEnabled: diag.tlsEnabled,
        hostMasked: diag.hostMasked,
        isUpstash: diag.isUpstash,
        error: diag.configError || diag.lastError,
      },
    });
  };

  app.get('/health', handleHealth);
  app.get('/api/health', handleHealth);

  app.get('/', (_req, res) => {
    res.json({
      service: 'ologle-signaling',
      status: 'healthy',
      description: 'OLOGLE High-Performance WebRTC Signaling & Real-Time Matchmaking Backend',
      endpoints: {
        health: '/health',
        iceServers: '/api/ice-servers',
        websocket: '/ws',
      },
      stats: {
        activeSessions: ologleEngine.getActiveSessionsCount(),
        queuedUsers: ologleEngine.getQueuedUsersCount(),
      },
    });
  });

  // ICE Servers & Credentials
  app.get('/api/ice-servers', (_req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json(createIceServerConfig());
    } catch (error: any) {
      console.error('ICE server configuration error:', error);
      sendProblemDetails(
        res,
        503,
        'Service Unavailable',
        'ICE server configuration is temporarily unavailable.',
        'ice-servers-unavailable'
      );
    }
  });

  // Production-Safe WebRTC Diagnostics Endpoint (Zero credentials, zero SDP, zero personal data)
  app.get('/api/webrtc-diagnostics', async (_req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const events = distributedState.isDistributed()
        ? await distributedState.getDiagnosticEvents(30)
        : [];

      const relayGatheredEvent = events.find(
        (ev) =>
          ev &&
          (ev.stage === 'ice.relay.gathered' ||
            (ev.stage === 'ice.candidate-pair.selected' &&
              (ev.localType === 'relay' || ev.remoteType === 'relay')))
      );
      const relayVerifiedByClient = Boolean(relayGatheredEvent);

      const detectedTurnEnvKeys = Object.keys(process.env).filter(
        (k) => /^(TURN|METERED|COTURN|ICE)/i.test(k) && Boolean(process.env[k]?.trim())
      );
      const customEnvKeys = Object.keys(process.env)
        .filter(
          (k) =>
            !/^(AWS_|LAMBDA_|NODE_|PATH$|HOME$|LANG$|TZ$|LD_|SHLVL$|PWD$|_$| npm_|VERCEL)/i.test(k)
        )
        .sort();
      const vercelMeta = {
        env: process.env.VERCEL_ENV || process.env.NODE_ENV || 'unknown',
        projectName: process.env.VERCEL_PROJECT_PRODUCTION_URL || null,
        url: process.env.VERCEL_URL || null,
        projectId: process.env.VERCEL_PROJECT_ID || null,
        gitCommitSha: process.env.VERCEL_GIT_COMMIT_SHA ? process.env.VERCEL_GIT_COMMIT_SHA.slice(0, 7) : null,
      };

      let iceStatus: {
        turnConfigDetected: boolean;
        relayAvailable: boolean;
        relayVerifiedByClient: boolean;
        turnUrlCount: number;
        detectedTurnEnvKeys?: string[];
        customEnvKeys?: string[];
        vercelMeta?: typeof vercelMeta;
        vercelEnv?: string;
        configError: string | null;
      } = {
        turnConfigDetected: false,
        relayAvailable: false,
        relayVerifiedByClient,
        turnUrlCount: 0,
        detectedTurnEnvKeys,
        customEnvKeys,
        vercelMeta,
        vercelEnv: vercelMeta.env,
        configError: null,
      };
      try {
        const cfg = createIceServerConfig();
        const turnEntries = cfg.iceServers.filter((s) =>
          (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => /^turns?:/i.test(String(u)))
        );
        const turnUrls = turnEntries.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
        iceStatus = {
          turnConfigDetected: Boolean(cfg.turnConfigDetected ?? cfg.relayAvailable),
          relayAvailable: cfg.relayAvailable,
          relayVerifiedByClient,
          turnUrlCount: turnUrls.length,
          detectedTurnEnvKeys,
          customEnvKeys,
          vercelMeta,
          vercelEnv: vercelMeta.env,
          configError: null,
        };
      } catch (e: any) {
        iceStatus.configError = e?.message || 'Invalid TURN configuration';
      }

      res.json({
        timestamp: Date.now(),
        iceStatus,
        activeSessions: ologleEngine.getActiveSessionsCount(),
        queuedUsers: ologleEngine.getQueuedUsersCount(),
        recentEvents: events,
      });
    } catch (err: any) {
      res.status(500).json({ error: 'Diagnostics temporarily unavailable' });
    }
  });

  // API: Icebreaker / Topic Suggestions
  app.post('/api/suggest-icebreaker', async (req, res) => {
    try {
      const { interests, professionA, professionB } = req.body || {};
      const safeProfA = sanitizeText(professionA, 100);
      const safeProfB = sanitizeText(professionB, 100);
      const safeInterests = Array.isArray(interests)
        ? interests.slice(0, 6).map((i) => sanitizeText(i, 50))
        : [];

      const cacheKey = `icebreak:${safeProfA}:${safeProfB}:${safeInterests.sort().join('|')}`;
      const cached = getCached<{ icebreakers: string[] }>(cacheKey);
      if (cached) {
        res.setHeader('X-Cache', 'HIT');
        return res.json(cached);
      }

      const result = await generateIcebreakerWithGemini(safeInterests, safeProfA, safeProfB);
      setCached(cacheKey, result);
      res.setHeader('X-Cache', 'MISS');
      res.json(result);
    } catch (err: any) {
      console.warn('Icebreaker API error:', err.message);
      res.status(500).json({ error: 'Failed to generate conversation icebreakers' });
    }
  });

  // API: AI Practice Partner
  app.post('/api/ai-practice/reply', async (req, res) => {
    try {
      const { partnerId, profession, interests, messages } = req.body || {};
      const safePartnerId = sanitizeText(partnerId, 80);
      const safeProf = sanitizeText(profession, 100);
      const safeInterests = Array.isArray(interests)
        ? interests.slice(0, 6).map((i) => sanitizeText(i, 50))
        : [];
      const safeMessages: Array<{ role: 'user' | 'assistant'; text: string }> = Array.isArray(messages)
        ? messages.slice(-10).map((m: any) => ({
            role: (m?.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
            text: sanitizeText(m?.text, 1000),
          }))
        : [];

      const reply = await generateAIPracticeReply({
        partnerId: safePartnerId,
        profession: safeProf,
        interests: safeInterests,
        messages: safeMessages,
      });

      res.json({ reply });
    } catch (err: any) {
      console.warn('AI practice endpoint error:', err.message);
      res.status(500).json({ error: err.message || 'AI practice reply failed.' });
    }
  });

  // API: Audio Transcription
  app.post('/api/transcribe-audio', async (req, res) => {
    try {
      const { audioBase64, mimeType, targetLanguage } = req.body;
      if (!audioBase64 || typeof audioBase64 !== 'string') {
        return res.status(400).json({ error: 'Valid audioBase64 string is required' });
      }
      const safeMime = sanitizeText(mimeType, 50) || 'audio/webm';
      const safeLang = sanitizeText(targetLanguage, 20) || 'en';

      const result = await transcribeAudioWithGemini(audioBase64, safeMime, safeLang);
      res.json(result);
    } catch {
      res.status(500).json({ error: 'Failed to transcribe audio' });
    }
  });

  // API: Real-time Caption Translation
  app.post('/api/translate', async (req, res) => {
    try {
      const { text, sourceLanguage, targetLanguage } = req.body;
      const safeText = sanitizeText(text, 2000);
      if (!safeText) {
        return res.status(400).json({ error: 'Valid text is required' });
      }
      const safeSrc = sanitizeText(sourceLanguage, 20) || 'auto';
      const safeTgt = sanitizeText(targetLanguage, 20) || 'en';

      const cacheKey = `trans:${safeSrc}:${safeTgt}:${safeText}`;
      const cached = getCached<{ translatedText: string }>(cacheKey);
      if (cached) {
        res.setHeader('X-Cache', 'HIT');
        return res.json(cached);
      }

      const translatedText = await translateTextWithGemini(safeText, safeSrc, safeTgt);
      const result = { translatedText };
      setCached(cacheKey, result);
      res.setHeader('X-Cache', 'MISS');
      res.json(result);
    } catch {
      res.status(500).json({ error: 'Failed to translate caption' });
    }
  });

  // API: Auto-detect and Translate Message
  app.post('/api/translate-autodetect', async (req, res) => {
    try {
      const { text, targetLanguage } = req.body;
      const safeText = sanitizeText(text, 2000);
      if (!safeText) {
        return res.status(400).json({ error: 'Valid text is required' });
      }
      const safeTgt = sanitizeText(targetLanguage, 20) || 'en';

      const cacheKey = `autodetect:${safeTgt}:${safeText}`;
      const cached = getCached(cacheKey);
      if (cached) {
        res.setHeader('X-Cache', 'HIT');
        return res.json(cached);
      }

      const result = await autoDetectAndTranslateWithGemini(safeText, safeTgt);
      setCached(cacheKey, result);
      res.setHeader('X-Cache', 'MISS');
      res.json(result);
    } catch {
      res.status(500).json({ error: 'Failed to translate message' });
    }
  });

  return app;
}

export function attachWebSocketServer(server: HttpServer, engine = ologleEngine): WebSocketServer {
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    perMessageDeflate: false,
    clientTracking: false,
    backlog: 512,
    maxPayload: 65536, // 64 KB strict frame payload limit (mitigates memory exhaustion DoS)
  });

  wss.on('connection', (ws: WebSocket, req) => {
    const origin = (req.headers.origin as string) || (req.headers['sec-websocket-origin'] as string);
    if (origin && !isOriginAllowed(origin)) {
      ws.close(1008, 'Origin not allowed');
      return;
    }

    if (req.socket) {
      req.socket.setTimeout?.(0);
      req.socket.setNoDelay?.(true);
      req.socket.setKeepAlive?.(true, 20000);
    }

    const forwarded = req.headers['x-forwarded-for'];
    const ip = typeof forwarded === 'string'
      ? forwarded.split(',')[0].trim()
      : req.socket.remoteAddress || '127.0.0.1';

    // Parse URL query parameter for idempotent session resumption (20s recovery window)
    let existingSessionId: string | undefined;
    try {
      const url = new URL(req.url || '', 'http://localhost');
      existingSessionId = url.searchParams.get('sessionId') || undefined;
    } catch {}

    const session = engine.registerSession(ws as any, existingSessionId, ip);

    // Heartbeat watchdog initialization
    (ws as any).isAlive = true;
    ws.on('pong', () => {
      (ws as any).isAlive = true;
      session.lastActivity = Date.now();
    });

    const onCleanup = () => {
      ws.removeAllListeners();
      if (session.ws === (ws as any)) {
        engine.handleDisconnect(session.sessionId);
      }
    };

    ws.on('message', (data) => {
      (ws as any).isAlive = true;
      engine.processMessage(session.sessionId, data.toString());
    });

    ws.on('close', onCleanup);
    ws.on('error', onCleanup);
  });

  return wss;
}

let defaultAppInstance: Express | null = null;
export default function defaultAppHandler(req: express.Request, res: express.Response) {
  if (!defaultAppInstance) {
    defaultAppInstance = createOlogleApp();
  }
  return defaultAppInstance(req, res);
}


