<script lang="ts">
  import { goto } from '$app/navigation';
  import { authStore } from '$lib/authStore.svelte.js';
  import { login } from '$lib/auth.js';
  import Icon from '$lib/components/Icon.svelte';
  import PasswordInput from '$lib/components/PasswordInput.svelte';
  import { unlockCrypto, cryptoStore } from '$lib/cryptoStore.svelte.ts';

  let username = $state('');
  let password = $state('');
  let error    = $state('');
  let loading  = $state(false);

  async function handleLogin() {
    if (!username || !password) {
      error = 'Veuillez remplir tous les champs';
      return;
    }

    loading = true;
    error   = '';

    try {
      const user = await login(username, password);

      // Cookie HttpOnly posé par le backend dans la réponse HTTP
      authStore.login(user);

      if (user.needs_password_change) {
        // Premier login admin ou utilisateur avec changement forcé :
        // pas de clés pending à transporter — change-password génèrera les clés
        // via unlockCrypto (génération initiale dans cryptoStore).
        goto('/change-password');
        return;
      }

      // ── Activation E2EE transparente ─────────────────────────────────────
      // unlockCrypto cherche les clés dans IndexedDB.
      // Si absentes → génération initiale automatique (nouveau compte approuvé).
      // Si présentes → déchiffrement avec le mot de passe.
      // En cas d'échec réseau ou de clés corrompues → on laisse passer vers /chat
      // (le store restera !ready : l'envoi sera BLOQUÉ avec un avertissement,
      // pas de fallback en clair).
      const e2eeOk = await unlockCrypto(user.id, password);
      if (!e2eeOk) {
        // Non bloquant : l'utilisateur peut quand même utiliser le chat
        console.warn('[login] E2EE non activé :', cryptoStore.error);
      }

      // Persister le mot de passe en localStorage pour le déverrouillage E2EE au reload
      // Utilise localStorage (pas sessionStorage) pour survivre à la fermeture du navigateur
      // sur mobile. Le mot de passe est utilisé pour déchiffrer la clé privée stockée
      // dans IndexedDB.
      // LIMITES CONNUES (suivi séparé) : le mot de passe reste en clair dans
      // localStorage/sessionStorage — un XSS pourrait le voler et déchiffrer la clé
      // privée. On ne le supprime pas ici pour ne pas casser le reload sans
      // réauthentification ; un vrai correctif exigerait un prompt au reload.
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('nook_crypto_key', password);
      }
      // Double écriture en sessionStorage comme cache rapide (optionnel)
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem('nook_crypto_key', password);
      }

      goto('/chat');

    } catch (err: any) {
      console.error('Erreur de connexion :', err);
      error = err?.message ?? 'Erreur de connexion au serveur.';
    } finally {
      loading = false;
    }
  }

  // Redirection si déjà authentifié
  $effect(() => {
    if (authStore.isAuthenticated) {
      if (authStore.needsPasswordChange) {
        goto('/change-password');
      } else {
        goto('/chat');
      }
    }
  });

</script>

<svelte:head>
  <title>~ Nook ~ Connexion ~</title>
</svelte:head>

<div class="login-page">
  <div class="login-card">
    <div class="logo">
      <Icon name="logo" size={100} />
    </div>

    <p class="subtitle">Bienvenue dans votre espace familial sécurisé</p>

    {#if error}
      <div class="alert error" role="alert" aria-live="polite">
        <Icon name="error" size={24} class="alert-icon" />
        <span>{error}</span>
      </div>
    {/if}

    <form onsubmit={(e) => { e.preventDefault(); handleLogin(); }} class="login-form">
      <div class="input-group">
        <label for="username">
          <Icon name="user" size={20} />
          Identifiant
        </label>
        <input
          id="username"
          type="text"
          bind:value={username}
          placeholder="Votre identifiant unique"
          autocomplete="username"
          required
          disabled={loading}
        />
      </div>

      <div class="input-group">
        <label for="password">
          <Icon name="lock" size={20} />
          Mot de passe
        </label>
        <PasswordInput
          id="password"
          bind:value={password}
          placeholder="Votre mot de passe"
          autocomplete="current-password"
          required
          disabled={loading}
        />
      </div>

      <button type="submit" class="btn-primary" disabled={loading} data-testid="login-btn">
        {#if loading}
          <span class="spinner"></span>
          Connexion en cours...
        {:else}
          <Icon name="login" size={24} />
          Se connexionner
        {/if}
      </button>
    </form>

    <div class="actions">
      <a href="/register" class="action-link primary">
        <Icon name="add-user" size={20} />
        Créer un compte (attente approbation admin)
      </a>
      <a href="/help" class="action-link subtle">
        <Icon name="help" size={20} />
        Besoin d'aide ?
      </a>
    </div>
  </div>
</div>

<style>
  * { box-sizing: border-box; }

  .login-page {
    min-height: 100%;
    display: flex; align-items: center; justify-content: center;
    padding: 1rem;
    background: linear-gradient(135deg, var(--bg-secondary, #f0fdf4) 0%, var(--bg-secondary, #e0f2fe) 100%);
  }

  .login-card {
    background: var(--card-bg, white); padding: 2rem; border-radius: 16px;
    box-shadow: 0 4px 20px rgba(0,0,0,0.1);
    width: 100%; max-width: 400px; text-align: center;
  }

  .logo { margin-bottom: 1.5rem; }
  h1 { font-size: 2rem; margin: 0; color: var(--text-primary, #1e293b); }
  .subtitle { color: var(--text-secondary, #64748b); margin-bottom: 2rem; font-size: 1rem; }

  .alert {
    display: flex; align-items: center; gap: 0.75rem;
    padding: 1rem; border-radius: 0.75rem; margin-bottom: 1.5rem;
    text-align: left; font-size: 0.9rem;
  }
  .alert.error {
    background: rgba(239, 68, 68, 0.1);
    border: 1px solid rgba(239, 68, 68, 0.3);
    color: var(--danger, #dc2626);
  }

  .login-form { display: flex; flex-direction: column; gap: 1.25rem; margin-bottom: 2rem; }
  .input-group { text-align: left; }

  label {
    display: flex; align-items: center; gap: 0.5rem;
    margin-bottom: 0.5rem; font-weight: 600; color: var(--text-primary, #374151); font-size: 0.95rem;
  }

  input {
    width: 100%; padding: 0.75rem; border: 2px solid var(--input-border, #e0e0e0);
    border-radius: 8px; font-size: 1rem; transition: border-color 0.2s;
  }
  input:focus {
    border-color: var(--accent, #2d5a27);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent, #2d5a27) 20%, transparent);
    outline: none;
  }

  input:focus-visible {
    outline: 2px solid #4f9cf9;
    outline-offset: 2px;
  }
  input:disabled { opacity: 0.6; cursor: not-allowed; }

  .btn-primary {
    width: 100%; padding: 1rem; background: var(--accent, #2d5a27); color: var(--card-bg, white);
    border: none; border-radius: 0.75rem; font-size: 1.1rem; font-weight: 600;
    cursor: pointer; transition: all 0.2s;
    display: flex; align-items: center; justify-content: center; gap: 0.75rem;
  }
  .btn-primary:hover:not(:disabled) { background: var(--accent-hover, #3d7a37); transform: translateY(-1px); }
  .btn-primary:disabled { opacity: 0.7; cursor: not-allowed; }

  .spinner {
    width: 20px; height: 20px;
    border: 2px solid rgba(255,255,255,0.3); border-top-color: white;
    border-radius: 50%; animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  .actions { display: flex; flex-direction: column; gap: 1rem; }
  .action-link {
    font-size: 0.95rem; text-decoration: none; transition: opacity 0.2s;
    display: flex; align-items: center; gap: 0.5rem; justify-content: center;
  }
  .action-link:hover { opacity: 0.8; }
  .action-link.primary { color: var(--accent, #2d5a27); font-weight: 600; }
  .action-link.subtle { color: var(--text-secondary, #64748b); font-size: 0.85rem; }

  @media (max-width: 640px) {
    .login-card { padding: 1.5rem 1rem; }
    input { padding: 0.65rem; font-size: 16px; }
    .btn-primary { padding: 0.85rem; }
    .login-page { padding: 0.75rem; }
  }
</style>
