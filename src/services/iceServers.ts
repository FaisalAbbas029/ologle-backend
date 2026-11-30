import crypto from 'crypto';

const STUN_URLS = [
  'stun:stun.cloudflare.com:3478',
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun2.l.google.com:19302',
  'stun:stun3.l.google.com:19302',
  'stun:stun.services.mozilla.com',
];

export interface IceServerConfig {
  iceServers: RTCIceServer[];
  relayAvailable: boolean;
  turnConfigDetected?: boolean;
  relayVerifiedByClient?: boolean;
  expiresAt: number | null;
}

/**
 * Expands a list of raw TURN URLs to include both UDP and TCP transport variants
 * if no transport is explicitly specified in the query parameters, and deduplicates them.
 */
function expandTurnTransports(rawUrls: string[]): string[] {
  const result = new Set<string>();
  for (const raw of rawUrls) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.includes('?transport=')) {
      result.add(trimmed);
    } else if (/^turns:/i.test(trimmed)) {
      const separator = trimmed.includes('?') ? '&' : '?';
      result.add(`${trimmed}${separator}transport=tcp`);
    } else {
      // Add both UDP and TCP transports for maximum NAT traversal
      const separator = trimmed.includes('?') ? '&' : '?';
      result.add(`${trimmed}${separator}transport=udp`);
      result.add(`${trimmed}${separator}transport=tcp`);
    }
  }
  return Array.from(result);
}

export function createIceServerConfig(
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now()
): IceServerConfig {
  const rawTurnUrls = (
    env.TURN_URLS ||
    env.TURN_URL ||
    env.METERED_URLS ||
    env.METERED_TURN_URLS ||
    env.COTURN_URLS ||
    env.VITE_TURN_URLS ||
    ''
  )
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean);

  const sharedSecret = (
    env.TURN_SHARED_SECRET ||
    env.COTURN_SHARED_SECRET ||
    env.COTURN_STATIC_AUTH_SECRET ||
    env.TURN_SECRET ||
    env.METERED_SECRET_KEY
  )?.trim();

  const staticUsername = (
    env.TURN_USERNAME ||
    env.TURN_USER ||
    env.METERED_TURN_USERNAME ||
    env.METERED_USERNAME ||
    env.VITE_TURN_USERNAME
  )?.trim();
  const staticCredential = (
    env.TURN_CREDENTIAL ||
    env.TURN_PASSWORD ||
    env.TURN_PASS ||
    env.METERED_TURN_PASSWORD ||
    env.METERED_TURN_CREDENTIAL ||
    env.METERED_PASSWORD ||
    env.VITE_TURN_CREDENTIAL
  )?.trim();

  // If neither TURN URLs nor credentials provided, fallback to STUN
  if (rawTurnUrls.length === 0 && !sharedSecret && !staticUsername && !staticCredential) {
    return {
      iceServers: [{ urls: STUN_URLS }],
      relayAvailable: false,
      turnConfigDetected: false,
      relayVerifiedByClient: false,
      expiresAt: null,
    };
  }

  // If a shared secret is provided without TURN URLs
  if (sharedSecret && rawTurnUrls.length === 0) {
    throw new Error('TURN_URLS and TURN_SHARED_SECRET must both be configured.');
  }

  // If static username is set without credential (or vice versa)
  if ((staticUsername && !staticCredential) || (!staticUsername && staticCredential)) {
    throw new Error('Both TURN_USERNAME and TURN_CREDENTIAL must be configured together.');
  }

  if (staticUsername && staticCredential && rawTurnUrls.length === 0) {
    throw new Error('TURN_URLS must be configured when TURN_USERNAME/TURN_CREDENTIAL are set.');
  }

  // Validate that all URLs use turn: or turns: scheme
  if (rawTurnUrls.some((url) => !/^turns?:[^\s,]+$/i.test(url))) {
    throw new Error('TURN_URLS must contain only valid turn: or turns: URLs.');
  }

  const expandedUrls = expandTurnTransports(rawTurnUrls);

  // Strategy 1: Static username and password/credential (e.g. Metered.ca Global TURN)
  // Prioritized so managed TURN credentials (TURN_USERNAME + TURN_CREDENTIAL) are never
  // overridden if a REST API key is also present in the environment.
  if (staticUsername && staticCredential) {
    return {
      iceServers: [
        { urls: STUN_URLS },
        { urls: expandedUrls, username: staticUsername, credential: staticCredential },
      ],
      relayAvailable: true,
      turnConfigDetected: true,
      relayVerifiedByClient: false,
      expiresAt: null,
    };
  }

  // Strategy 2: Ephemeral HMAC-SHA1 credentials via shared secret (Coturn REST API spec)
  if (sharedSecret) {
    const ttlSeconds = Number(env.TURN_CREDENTIAL_TTL_SECONDS || 600);
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86400) {
      throw new Error('TURN_CREDENTIAL_TTL_SECONDS must be an integer from 60 to 86400.');
    }
    const expiresAt = Math.floor(nowMs / 1000) + ttlSeconds;
    const username = `${expiresAt}:${crypto.randomBytes(12).toString('hex')}`;
    const credential = crypto.createHmac('sha1', sharedSecret).update(username).digest('base64');

    return {
      iceServers: [
        { urls: STUN_URLS },
        { urls: expandedUrls, username, credential },
      ],
      relayAvailable: true,
      turnConfigDetected: true,
      relayVerifiedByClient: false,
      expiresAt,
    };
  }

  throw new Error('TURN_URLS and TURN_SHARED_SECRET (or TURN_USERNAME and TURN_CREDENTIAL) must both be configured.');
}

