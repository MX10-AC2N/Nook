// @vitest-environment node
// Tests F2 (robustesse handler WS message_edited) et F3 (sender_key_version).
//
// F2 : un message_edited WS ne doit jamais écraser l'affichage par un placeholder
// « 🔒 Message chiffré » ni passer encrypted=false sur échec de déchiffrement.
// Il conserve l'affichage/le ciphertext et retente l'enveloppe nouvelle (recovery
// sans reload si la clé redevient dispo). La branche « crypto non prêt » conserve
// le vrai ciphertext (jamais un placeholder textuel).
// F3 : buildEncryptedBody doit inclure sender_key_version (rotation DT-05).
//
// Les modules sont réimports par test (vi.resetModules) pour isoler l'état
// module-level (_messagesReloaded, pending edits, retry timers) entre cas.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

const h = vi.hoisted(() => {
  const cryptoStore = {
    ready: true,
    currentKeyVersion: 1,
    error: null as string | null,
    userId: 'user-1',
  };
  return { cryptoStore, decryptMessage: vi.fn(), encryptMessage: vi.fn() };
});

vi.mock('$lib/cryptoStore.svelte', () => ({
  cryptoStore: h.cryptoStore,
  decryptMessage: h.decryptMessage,
  encryptMessage: h.encryptMessage,
  hasKeys: () => true,
}));

vi.mock('$lib/webrtc-calls.svelte.ts', () => ({ callManager: {} }));

type ChatStore = typeof import('./chatStore.svelte');
let store: ChatStore;

function makeMsg(overrides: Partial<import('./chatStore.svelte').ChatMessage> = {}): import('./chatStore.svelte').ChatMessage {
  return {
    id: 'm1',
    conversation_id: 'c1',
    sender_id: 'u1',
    sender_name: 'Alice',
    sender_avatar_style: null,
    sender_avatar_seed: null,
    sender_public_key: 'pk-alice',
    sender_key_version: 1,
    content: 'old plaintext',
    message_type: 'text',
    file_id: null,
    encrypted: false,
    nonce: 'old-nonce',
    group_key_version: null,
    timestamp: 1000,
    created_at: 1000,
    edited_at: null,
    reply_to_id: null,
    reply_to: null,
    ...overrides,
  };
}

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response;
}

/** Enveloppe serveur canonique d'une édition V2 (nouveau ciphertext/nonce/version). */
function msgEnvelope(overrides: Partial<import('./chatStore.svelte').ChatMessage> = {}): import('./chatStore.svelte').ChatMessage {
  return makeMsg({
    content: 'new ciphertext',
    nonce: 'new-nonce',
    encrypted: true,
    group_key_version: 2,
    sender_key_version: 2,
    edited_at: 123,
    ...overrides,
  });
}

function editEvent(msgId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'message_edited',
    message_id: msgId,
    conversation_id: 'c1',
    content: 'new ciphertext',
    encrypted: true,
    nonce: 'new-nonce',
    group_key_version: 2,
    sender_key_version: 2,
    edited_at: 123,
    ...overrides,
  };
}

const flush = (ms = 50) => new Promise(r => setTimeout(r, ms));

/** Rechargement initial (messagesStore = list), puis on injecte le message de test. */
async function reloadWith(list: import('./chatStore.svelte').ChatMessage[]) {
  vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
    const u = String(url);
    if (u.includes('/api/conversations/c1/messages?')) return jsonResponse(list);
    if (u.includes('/api/conversations/c1/messages/')) return jsonResponse(msgEnvelope());
    return jsonResponse({}, false);
  }));
  await store._decryptAllIfReady(); // _messagesReloaded: false -> true
}

beforeEach(async () => {
  vi.resetModules();
  store = await import('./chatStore.svelte');
  h.cryptoStore.ready = true;
  h.cryptoStore.currentKeyVersion = 1;
  h.decryptMessage.mockReset();
  vi.stubGlobal('window', { location: { origin: 'http://localhost', search: '?conv=c1' } });
  vi.stubGlobal('fetch', vi.fn(async () => jsonResponse([], true)));
});

describe('F2 handler WS message_edited', () => {
  it('conserve le plaintext et récupère sans reload si le déchiffrement est transitoire', async () => {
    const oldMsg = makeMsg({ content: 'old plaintext', encrypted: false, nonce: 'old-nonce' });
    const canonical = msgEnvelope();

    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/api/conversations/c1/messages/m1')) return jsonResponse(canonical);
      if (u.includes('/api/conversations/c1/messages?')) return jsonResponse([oldMsg]);
      return jsonResponse({}, false);
    }));

    // Prime : rechargement initial (liste = message en clair)
    await store._decryptAllIfReady();

    // WS edit : déchiffrement transitoire en échec
    h.decryptMessage.mockRejectedValueOnce(new Error('key temporarily unavailable'));
    store._handleWsMessage(editEvent('m1'));
    await flush(50);

    let msg = get(store.messagesStore).find(m => m.id === 'm1')!;
    // Aucun placeholder, aucun passage encrypted=false, ancien nonce conservé
    expect(msg.content).toBe('old plaintext');
    expect(msg.encrypted).toBe(false);
    expect(msg.nonce).toBe('old-nonce');
    expect(msg.content).not.toContain('Message chiffré');

    // Clé devenue disponible : retry après 2 s, application sans reload
    h.decryptMessage.mockResolvedValue('new plaintext');
    await new Promise(r => setTimeout(r, 2100));
    await store._decryptAllIfReady();

    msg = get(store.messagesStore).find(m => m.id === 'm1')!;
    expect(msg.content).toBe('new plaintext');
    expect(msg.encrypted).toBe(false);
    expect(msg.nonce).toBe('new-nonce');
    expect(msg.group_key_version).toBe(2);
    expect(msg.sender_key_version).toBe(2);
    expect(msg.edited_at).toBe(123);
  });

  it("n'affiche jamais de placeholder et conserve le ciphertext en cas d'échec permanent", async () => {
    const encMsg = makeMsg({
      id: 'm2',
      content: 'old ciphertext',
      encrypted: true,
      nonce: 'old-nonce',
      group_key_version: 1,
      sender_key_version: 1,
    });
    const canonical = msgEnvelope({ id: 'm2' });

    h.decryptMessage.mockRejectedValue(new Error('permanent failure'));
    // Rechargement avec une liste vide, puis injection du message chiffré
    await reloadWith([]);
    store.messagesStore.set([encMsg]);

    store._handleWsMessage(editEvent('m2'));
    await flush(50);

    let msg = get(store.messagesStore).find(m => m.id === 'm2')!;
    // Le message affiché reste le ciphertext existant : jamais de placeholder,
    // jamais encrypted=false, jamais de nouveau ciphertext non déchiffré affiché comme clair.
    expect(msg.encrypted).toBe(true);
    expect(msg.content).toBe('old ciphertext');
    expect(msg.content).not.toContain('Message chiffré');

    // Plusieurs retries : invariant toujours respecté
    for (let i = 0; i < 3; i++) {
      await new Promise(r => setTimeout(r, 2100));
      await store._decryptAllIfReady();
      msg = get(store.messagesStore).find(m => m.id === 'm2')!;
      expect(msg.encrypted).toBe(true);
      expect(msg.content).toBe('old ciphertext');
      expect(msg.content).not.toContain('Message chiffré');
    }
  }, 15000);

  it('branche crypto non prêt : conserve le vrai ciphertext, jamais un placeholder', async () => {
    const encMsg = makeMsg({
      id: 'm3',
      content: 'old ciphertext',
      encrypted: true,
      nonce: 'old-nonce',
      group_key_version: 1,
      sender_key_version: 1,
    });

    h.decryptMessage.mockRejectedValue(new Error('should not decrypt while locked'));
    // Rechargement avec une liste vide, puis injection du message chiffré
    await reloadWith([]);
    store.messagesStore.set([encMsg]);

    // Crypto verrouillée : l'édition remplace l'enveloppe par le VRAI ciphertext
    h.cryptoStore.ready = false;
    h.decryptMessage.mockClear();
    store._handleWsMessage(editEvent('m3'));
    await flush(50);

    let msg = get(store.messagesStore).find(m => m.id === 'm3')!;
    expect(msg.encrypted).toBe(true);
    expect(msg.content).toBe('new ciphertext'); // vrai ciphertext, pas le placeholder
    expect(msg.nonce).toBe('new-nonce');
    expect(msg.group_key_version).toBe(2);
    expect(msg.content).not.toContain('Message chiffré');
    expect(h.decryptMessage).not.toHaveBeenCalled();

    // Déverrouillage : le message est déchiffré sans reload
    h.cryptoStore.ready = true;
    h.decryptMessage.mockResolvedValue('new plaintext');
    await store._decryptAllIfReady();

    msg = get(store.messagesStore).find(m => m.id === 'm3')!;
    expect(msg.content).toBe('new plaintext');
    expect(msg.encrypted).toBe(false);
    expect(msg.nonce).toBe('new-nonce');
  });
});

describe('F3 sender_key_version', () => {
  it('inclut la version courante de la clé expéditeur (legacy et V2)', () => {
    h.cryptoStore.currentKeyVersion = 7;

    const legacy = store.buildEncryptedBody({
      ciphertext: 'c',
      nonce: 'n',
      encryptedKeys: { u2: 'k' },
    } as any);
    expect(legacy.sender_key_version).toBe(7);
    expect(legacy.encrypted_keys).toEqual({ u2: 'k' });

    const v2 = store.buildEncryptedBody({
      ciphertext: 'c2',
      nonce: 'n2',
      group_key_version: 3,
    } as any);
    expect(v2.sender_key_version).toBe(7);
    expect(v2.group_key_version).toBe(3);
  });
});