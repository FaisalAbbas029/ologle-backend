import crypto from 'crypto';
import { describe, expect, it } from 'vitest';

import { createIceServerConfig } from './src/services/iceServers.js';

describe('ICE server configuration', () => {
  it('returns exactly 3 verified STUN servers and reports when TURN is not configured', () => {
    const config = createIceServerConfig({}, 1_700_000_000_000);

    expect(config.relayAvailable).toBe(false);
    expect(config.expiresAt).toBeNull();
    expect(config.iceServers[0].urls).toEqual([
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:stun.cloudflare.com:3478',
    ]);
  });

  it('generates short-lived TURN REST credentials without exposing the shared secret', () => {
    const secret = 'backend-only-test-secret';
    const config = createIceServerConfig({
      TURN_URLS: 'turn:turn.example.test:3478?transport=udp,turns:turn.example.test:5349?transport=tcp',
      TURN_SHARED_SECRET: secret,
      TURN_CREDENTIAL_TTL_SECONDS: '600',
    }, 1_700_000_000_000);
    const turnServer = config.iceServers[1];
    const username = turnServer.username as string;
    const expectedCredential = crypto.createHmac('sha1', secret).update(username).digest('base64');

    expect(config.relayAvailable).toBe(true);
    expect(config.expiresAt).toBe(1_700_000_600);
    expect(turnServer.urls).toEqual([
      'turn:turn.example.test:3478?transport=udp',
      'turns:turn.example.test:5349?transport=tcp',
    ]);
    expect(turnServer.credential).toBe(expectedCredential);
    expect(username.startsWith('1700000600:')).toBe(true);
    expect(JSON.stringify(config)).not.toContain(secret);
  });

  it('rejects partial or malformed TURN configuration without exposing credentials in error messages', () => {
    expect(() => createIceServerConfig({ TURN_SHARED_SECRET: 'secret-value-xyz' }))
      .toThrow('TURN_URLS and TURN_SHARED_SECRET must both be configured.');
    expect(() => createIceServerConfig({
      TURN_URLS: 'https://not-a-turn-server.example',
      TURN_SHARED_SECRET: 'secret-value-xyz',
    })).toThrow('TURN_URLS must contain only valid turn: or turns: URLs.');
    expect(() => createIceServerConfig({
      TURN_URLS: 'turn:global.relay.metered.ca:80',
      TURN_USERNAME: 'only-username',
    })).toThrow('Both TURN_USERNAME and TURN_CREDENTIAL must be configured together.');
    expect(() => createIceServerConfig({
      TURN_URLS: 'turn:global.relay.metered.ca:80',
    })).toThrow('TURN_URLS and TURN_SHARED_SECRET (or TURN_USERNAME and TURN_CREDENTIAL) must both be configured.');
  });

  it('supports Metered.ca Global TURN static credentials with full UDP, TCP, and TLS (turns:443) transport expansion', () => {
    const config = createIceServerConfig({
      TURN_URLS: 'turn:global.relay.metered.ca:80,turn:global.relay.metered.ca:443,turns:global.relay.metered.ca:443',
      TURN_USERNAME: 'metered-turn-user',
      TURN_CREDENTIAL: 'metered-turn-credential',
    });

    expect(config.relayAvailable).toBe(true);
    expect(config.turnConfigDetected).toBe(true);
    expect(config.relayVerifiedByClient).toBe(false);
    expect(config.expiresAt).toBeNull();
    expect(config.iceServers[1]).toEqual({
      urls: [
        'turn:global.relay.metered.ca:80?transport=udp',
        'turn:global.relay.metered.ca:80?transport=tcp',
        'turn:global.relay.metered.ca:443?transport=udp',
        'turn:global.relay.metered.ca:443?transport=tcp',
        'turns:global.relay.metered.ca:443?transport=tcp',
      ],
      username: 'metered-turn-user',
      credential: 'metered-turn-credential',
    });
  });

  it('prioritizes TURN_USERNAME and TURN_CREDENTIAL over TURN_SHARED_SECRET when both are present', () => {
    const config = createIceServerConfig({
      TURN_URLS: 'turn:global.relay.metered.ca:80,turns:global.relay.metered.ca:443',
      TURN_USERNAME: 'explicit-static-user',
      TURN_CREDENTIAL: 'explicit-static-pass',
      TURN_SHARED_SECRET: 'leftover-shared-secret',
    });

    expect(config.relayAvailable).toBe(true);
    expect(config.turnConfigDetected).toBe(true);
    expect(config.relayVerifiedByClient).toBe(false);
    expect(config.expiresAt).toBeNull();
    expect(config.iceServers[1].username).toBe('explicit-static-user');
    expect(config.iceServers[1].credential).toBe('explicit-static-pass');
  });
});
