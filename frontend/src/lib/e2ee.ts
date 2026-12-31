// src/lib/e2ee.ts
//
// Gestion des clés de groupe (Group Key) pour conversations de groupe.
//
// Architecture E2EE Nook — deux niveaux :
//   1. Niveau groupe  (ce module) : clé symétrique partagée par tous les membres
//      Distribuée via crypto_box_seal (chiffrement asynchrone X25519).
//      Utilisée pour qualifier les messages (sender_key_version, ré-encryption).
//   2. Niveau message (crypto.ts) : clé de session éphémère par message,
//      chiffrée pour chaque destinataire via crypto_box_easy.
//
// Ce module remplace l'ancien prototype qui utilisait des imports directs sodium,
// idb-keyval et crypto_aead_xchacha20poly1305.
//
// API publique maintenue pour compatibilité :
//   e2ee.getGroupKey(convId)     → Uint8Array | undefined
//   e2ee.loadGroupKey(convId)    → Promise<Uint8Array>
//   e2ee.ensureGroupKey(convId)  → Promise<Uint8Array>  (lazy init + distribution)
//   e2ee.currentVersion(convId)  → number
//   e2ee.distributeGroupKey(convId, memberPubkeys)
//   e2ee.addMemberToConversation(convId, newPubkeyB64, newUserId)
//   e2ee.rotateGroupKey(convId, remainingMembers)
// ─────────────────────────────────────────────────────────────────────────────

import { apiFetch } from './api';
import { fetchMemberPubkeys } from './crypto';

// Lazy-loaded sodium via shared helper
import { waitForSodium, getSodiumInstance } from './sodium.svelte.js';

// Type Sodium — le type réel est fourni par @types/libsodium-wrappers
// qui exporte chaque fonction individuellement. Pour nos appels asynchrones
// on utilise un type approximatif.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SodiumType = any;

async function ensureSodium(): Promise<SodiumType> {
  const existing = getSodiumInstance();
  if (existing) return existing;
  return await waitForSodium();
}

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface KeyPair {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

interface GroupKeyEntry {
  key: Uint8Array;
  version: number;
}

interface MyKeyResponse {
  // Le backend (backend/src/e2ee.rs::MyKeyResponse) sérialise en snake_case.
  encrypted_key: string;
  keyVersion: number;
  userKeyVersion?: number;
}

interface GroupKeyMetadata {
  conversation_id: string;
  version: number;
  creator_id: string;
  created_at: number;
  recipient_count: number;
  delivered_count: number;
  pending_count: number;
}

/** Statut HTTP d'une erreur levée par apiFetch (attaché dans api.ts). */
function apiErrorStatus(err: unknown): number | undefined {
  if (err instanceof Error) {
    const status = (err as Error & { status?: number }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Classe E2EE — clés de groupe
// ─────────────────────────────────────────────────────────────────────────────

export class E2EE {
  private myKeys: KeyPair | null = null;
  private groupKeys = new Map<string, GroupKeyEntry>(); // convoId → { key, version }
  private myUserId: string | null = null;

  // ── Initialisation ────────────────────────────────────────────────────────
  async init(userId: string): Promise<void> {
    await ensureSodium();
    this.myUserId = userId;
    // On ne stocke pas nos clés ici — elles sont gérées par cryptoStore/crypto.ts
    // via IndexedDB. Si cryptoStore est ready, on peut les emprunter.
    console.info('[e2ee] Initialisé pour', userId);
  }

  /** Injecte la paire de clés depuis cryptoStore (appelé après unlockCrypto) */
  setKeyPair(kp: KeyPair): void {
    this.myKeys = kp;
  }

  /** Vérifie si les clés sont chargées */
  hasKeys(): boolean {
    return this.myKeys !== null;
  }

  // ── API publique pour file-transfer.svelte.ts ────────────────────────────
  // Ces méthodes sont utilisées par le module de transfert de fichiers.

  /** Retourne la clé de groupe en cache pour une conversation */
  getGroupKey(convoId: string): Uint8Array | undefined {
    return this.groupKeys.get(convoId)?.key;
  }

  /** Charge la clé de groupe depuis le serveur (si pas en cache) */
  async loadGroupKey(convoId: string): Promise<Uint8Array> {
    const cached = this.groupKeys.get(convoId);
    if (cached) return cached.key;

    const na = await ensureSodium();
    const data = await apiFetch<{ encrypted_key: string; keyVersion: number }>(
      `/conversations/${convoId}/my-key`
    );

    if (!this.myKeys) throw new Error('[e2ee] loadGroupKey: clés non chargées');

    const sealed = na.from_base64(data.encrypted_key, na.base64_variants.ORIGINAL);
    const groupKey = na.crypto_box_seal_open(
      sealed,
      this.myKeys.publicKey,
      this.myKeys.privateKey
    );

    this.groupKeys.set(convoId, { key: groupKey, version: data.keyVersion });
    return groupKey;
  }

  /**
   * Garantit qu'une clé de groupe est disponible pour convoId, en
   * initialisant/distribuant la clé si elle est absente (lazy init).
   *
   * - Clé déjà distribuée : chargement depuis /my-key + déchiffrement local
   *   (mise en cache, idempotent).
   * - Clé absente pour l'utilisateur : on lit la version active serveur
   *   (group-key-metadata, 404 si aucune), on génère une clé, on la scelle
   *   pour chaque membre actif (/auth/public-keys) et on poste
   *   /conversations/{id}/keys.
   *
   * Contrôle d'accès serveur respecté : sur default_global seul un admin
   * peut distribuer/avancer la clé (require_creator côté backend). Un
   * non-admin reçoit une erreur explicite demandant l'initialisation admin —
   * aucun contournement du contrôle.
   *
   * Appelée par encryptMessage() pour default_global à l'envoi/édition
   * (premier envoi d'un admin = initialisation + distribution). C'est le
   * point d'enroulement de la fonction distributeGroupKey précédemment
   * morte : elle reste l'API de distribution, ensureGroupKey l'utilise
   * via le même endpoint /keys.
   */
  async ensureGroupKey(convoId: string): Promise<Uint8Array> {
    const cached = this.groupKeys.get(convoId);
    if (cached) return cached.key;

    const na = await ensureSodium();
    if (!this.myKeys) {
      throw new Error('[e2ee] Clés personnelles non chargées — déverrouillez E2EE d\'abord.');
    }

    // 1) La clé est déjà distribuée : on la récupère et on la déchiffre.
    //    Une clé absente (404) ET une clé non déchiffrable avec la clé privée
    //    courante (nouveau navigateur / clé de compte remplacée) déclenchent
    //    tous deux la reprise plus bas. Seules les vraies erreurs réseau /
    //    serveur sur /my-key (autre statut que 404) sont rethrowées : on ne
    //    masque pas une panne serveur par une initialisation.
    let existingKey: Uint8Array | null = null;
    let existingVersion = 0;
    let loadError: unknown = null;
    try {
      const data = await apiFetch<MyKeyResponse>(`/conversations/${convoId}/my-key`);
      const sealed = na.from_base64(data.encrypted_key, na.base64_variants.ORIGINAL);
      existingKey = na.crypto_box_seal_open(
        sealed,
        this.myKeys.publicKey,
        this.myKeys.privateKey
      );
      existingVersion = data.keyVersion;
    } catch (err) {
      loadError = err;
    }

    if (existingKey) {
      this.groupKeys.set(convoId, { key: existingKey, version: existingVersion });
      return existingKey;
    }

    if (
      loadError &&
      apiErrorStatus(loadError) !== undefined &&
      apiErrorStatus(loadError) !== 404
    ) {
      throw loadError;
    }

    // 2) Aucune clé utilisable pour cet utilisateur. Si la conversation n'a
    //    aucune clé de groupe (404 metadata), on démarre à la version 1 ; sinon
    //    on continue après la version active pour ne pas écraser une clé existante.
    //    Si la clé existait mais n'était pas déchiffrable (clé courante
    //    incohérente), on republie une nouvelle version : le serveur applique
    //    les droits (403 sur default_global pour un non-admin → envoi bloqué
    //    avec un message explicite, aucun contournement).
    let version = 1;
    try {
      const meta = await apiFetch<GroupKeyMetadata>(
        `/conversations/${convoId}/group-key-metadata`
      );
      version = meta.version + 1;
    } catch (err) {
      if (apiErrorStatus(err) !== 404) throw err;
    }

    const pubkeys = await fetchMemberPubkeys(convoId);
    const groupKey = na.randombytes_buf(32);
    const distributions: Record<string, string> = {};

    for (const [uid, pubB64] of Object.entries(pubkeys)) {
      try {
        const pub = na.from_base64(pubB64, na.base64_variants.ORIGINAL);
        distributions[uid] = na.to_base64(
          na.crypto_box_seal(groupKey, pub),
          na.base64_variants.ORIGINAL
        );
      } catch (e) {
        throw new Error(
          `[e2ee] Échec de distribution de la clé pour ${uid} — clé publique invalide : ${e instanceof Error ? e.message : String(e)}`
        );
      }
    }

    if (Object.keys(distributions).length === 0) {
      throw new Error('[e2ee] Aucun membre actif avec une clé publique : distribution impossible.');
    }

    try {
      await apiFetch(`/conversations/${convoId}/keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ distributions, keyVersion: version }),
      });
    } catch (err) {
      if (apiErrorStatus(err) === 403 && convoId === 'default_global') {
        throw new Error(
          "[e2ee] Clé de groupe du Groupe Global absente : un administrateur doit " +
            "initialiser le groupe avant que les membres puissent écrire. Envoi bloqué."
        );
      }
      throw err;
    }

    this.groupKeys.set(convoId, { key: groupKey, version });
    return groupKey;
  }

  /** Version actuelle de la clé de groupe pour une conversation */
  currentVersion(convoId: string): number {
    return this.groupKeys.get(convoId)?.version ?? 1;
  }

  // ── Distribution initiale ────────────────────────────────────────────────
  /**
   * Distribue une nouvelle clé de groupe à tous les membres.
   * Appelée par le créateur/admin au démarrage d'une conversation de groupe.
   */
  async distributeGroupKey(
    convoId: string,
    memberPubkeys: Record<string, string> // userId → base64 pubKey
  ): Promise<Uint8Array> {
    const na = await ensureSodium();
    const groupKey = na.randombytes_buf(32);

    const version = (this.groupKeys.get(convoId)?.version ?? 0) + 1;
    const distributions: Record<string, string> = {};

    for (const [uid, pubB64] of Object.entries(memberPubkeys)) {
      try {
        const pub = na.from_base64(pubB64, na.base64_variants.ORIGINAL);
        const sealed = na.crypto_box_seal(groupKey, pub);
        distributions[uid] = na.to_base64(sealed, na.base64_variants.ORIGINAL);
      } catch (e) {
        // BUG-006 FIX: retourner erreur explicite si membre sans clé invalide
        throw new Error(`[e2ee] Échec distribution clé pour ${uid} — clé publique invalide ou manquante : ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    await apiFetch(`/conversations/${convoId}/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ distributions, keyVersion: version }),
    });

    this.groupKeys.set(convoId, { key: groupKey, version });
    return groupKey;
  }

  // ── Ajout d'un membre ────────────────────────────────────────────────────
  /**
   * Ajoute un nouveau membre à une conversation en lui partageant la clé de groupe.
   */
  async addMemberToConversation(
    convoId: string,
    newMemberPubkeyB64: string,
    newMemberUserId: string
  ): Promise<void> {
    const na = await ensureSodium();
    const groupKey = this.groupKeys.get(convoId)?.key ?? await this.loadGroupKey(convoId);

    const pub = na.from_base64(newMemberPubkeyB64, na.base64_variants.ORIGINAL);
    const sealed = na.crypto_box_seal(groupKey, pub);

    await apiFetch(`/conversations/${convoId}/add-member-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: newMemberUserId,
        encryptedKey: na.to_base64(sealed, na.base64_variants.ORIGINAL),
        keyVersion: this.currentVersion(convoId),
      }),
    });

    console.info('[e2ee] Membre ajouté:', newMemberUserId, 'version:', this.currentVersion(convoId));
  }

  // ── Rotation de la clé de groupe ─────────────────────────────────────────
  /**
   * Rotation de la clé de groupe pour une conversation.
   * Génère une nouvelle clé et la distribue aux membres restants.
   * Utile quand un membre quitte ou que la clé est compromise.
   */
  async rotateGroupKey(
    convoId: string,
    remainingMembers: Record<string, string> // userId → base64 pubKey
  ): Promise<Uint8Array> {
    const na = await ensureSodium();
    const newGroupKey = na.randombytes_buf(32);

    const version = (this.groupKeys.get(convoId)?.version ?? 0) + 1;
    const distributions: Record<string, string> = {};

    for (const [uid, pubB64] of Object.entries(remainingMembers)) {
      try {
        const pub = na.from_base64(pubB64, na.base64_variants.ORIGINAL);
        const sealed = na.crypto_box_seal(newGroupKey, pub);
        distributions[uid] = na.to_base64(sealed, na.base64_variants.ORIGINAL);
      } catch (e) {
        console.warn('[e2ee] Échec rotation pour', uid, e);
      }
    }

    await apiFetch(`/conversations/${convoId}/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ distributions, keyVersion: version }),
    });

    this.groupKeys.set(convoId, { key: newGroupKey, version });
    console.info('[e2ee] Rotation clé de groupe pour', convoId, 'version:', version);
    return newGroupKey;
  }

  // ── Utilitaires ──────────────────────────────────────────────────────────

  /** Efface les clés de groupe (logout) */
  clear(): void {
    this.myKeys = null;
    this.groupKeys.clear();
    this.myUserId = null;
  }
}

// ── Singleton exporté ─────────────────────────────────────────────────────────
// Compatibilité : utilisé par file-transfer.svelte.ts
const e2ee = new E2EE();
export { e2ee };
