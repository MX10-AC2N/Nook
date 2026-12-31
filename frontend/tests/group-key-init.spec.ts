import { test, expect, type Page } from '@playwright/test';

/**
 * t_85553447 — envoi de groupe E2EE bloqué sur default_global (my-key 404).
 *
 * Scénario couvert :
 *   1. Le premier envoi d'un ADMIN dans default_global initialise la clé de
 *      groupe (ensureGroupKey) et la distribue à tous les membres ; un MEMBRE
 *      peut ensuite envoyer et recevoir (déchiffrement groupe).
 *   2. La CRÉATION d'un nouveau groupe distribue immédiatement la clé de groupe
 *      (hook createConversation) et l'envoi fonctionne dans ce groupe.
 *   3. Regression DM 1:1 (format par destinataire, inchangé).
 *
 * Prérequis : instance avec E2E_SETUP=1 (utilisateurs admin / e2e_ci /
 * hermes-bot) et E2EE déverrouillé (login UI, pas API-only).
 */
const ADMIN_FINAL = 'AdminCI2026!2026';
const E2E_PASS = 'E2eTest123!';
const BOT_PASS = 'Hermes2026!';

// Le rate limiter auth (défaut 5/min/IP côté backend) renvoie 429 quand la
// suite enchaîne les logins (changement de mdp admin, bot, membre). On attend
// le cooldown et on réessaie le même identifiant : cela ne masque pas un échec
// d'identifiants (401/403 → false) ni un défaut E2EE (les assertions suivantes
// échouent normalement).
const LOGIN_429_MAX_ATTEMPTS = 3;
const LOGIN_429_WAIT_MS = 8000;

async function submitLoginForm(page: Page, username: string, password: string): Promise<boolean> {
  for (let attempt = 0; attempt < LOGIN_429_MAX_ATTEMPTS; attempt++) {
    await page.fill('#username', username);
    await page.fill('#password', password);
    const respPromise = page.waitForResponse(
      (r) => r.url().includes('/auth/login') && r.request().method() === 'POST',
      { timeout: 15000 }
    );
    await page.click('button[type="submit"]');
    const resp = await respPromise;
    if (resp.status() === 429) {
      if (attempt < LOGIN_429_MAX_ATTEMPTS - 1) {
        await page.waitForTimeout(LOGIN_429_WAIT_MS);
        continue;
      }
      return false;
    }
    return resp.ok();
  }
  return false;
}

async function loginMember(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login');
  await page.waitForSelector('#username', { state: 'visible', timeout: 20000 });
  if (!(await submitLoginForm(page, username, password))) {
    throw new Error(`Login ${username} échoué (429 persistant ou identifiants incorrects)`);
  }
  await page.waitForURL('**/chat', { timeout: 20000 });
  await page.locator('.message-input').first().waitFor({ state: 'visible', timeout: 20000 });
}

async function loginAdmin(page: Page): Promise<void> {
  await page.goto('/login');
  await page.waitForSelector('#username', { state: 'visible', timeout: 20000 });

  // Envoie un login et attend la RÉPONSE serveur (pas un délai fixe :
  // unlockCrypto/Argon2 peut dépasser 1,5 s). Retourne true si le login OK.
  const submit = async (u: string, p: string): Promise<boolean> => {
    if (!(await submitLoginForm(page, u, p))) return false;
    await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 15000 });
    return true;
  };

  // Changement forcé : le flux régénère les clés E2EE avec le nouveau mot de
  // passe, puis se déconnecte → /login. On se reconnecte avec ADMIN_FINAL.
  const changeToFinal = async () => {
    await page.waitForURL('**/change-password', { timeout: 15000 });
    await page.fill('#new-password', ADMIN_FINAL);
    await page.fill('#confirm-password', ADMIN_FINAL);
    await page.click('button[type="submit"].btn-primary');
    // Le page se déconnecte et retourne sur /login après 2 s.
    await page.waitForURL('**/login', { timeout: 20000 });
    if (!(await submit('admin', ADMIN_FINAL))) {
      throw new Error('Login admin après changement de mot de passe échoué');
    }
  };

  // 1) Mot de passe final déjà actif (run suivant) : connexion directe.
  if (await submit('admin', ADMIN_FINAL)) {
    if (page.url().includes('/change-password')) return changeToFinal();
  } else if (await submit('admin', 'changeme2026')) {
    // 2) Base fraîche CI : mot de passe initial standard, puis changement.
    if (page.url().includes('/change-password')) return changeToFinal();
  } else if (await submit('admin', 'AdminCI2026!')) {
    // 3) Environnement local : mot de passe initial ADMIN_INITIAL_PASSWORD.
    if (page.url().includes('/change-password')) return changeToFinal();
  }

  await page.waitForURL('**/chat', { timeout: 20000 });
  await page.goto('/chat?conv=default_global');
  await page.locator('.message-input').first().waitFor({ state: 'visible', timeout: 20000 });
}

async function sendAndExpect(page: Page, text: string): Promise<void> {
  // Attendre le déverrouillage E2EE (Argon2 + libsodium) : juste après le
  // login/ouverture, un envoi prématuré est bloqué "chiffrement indisponible".
  await page.waitForTimeout(4000);
  const input = page.locator('.message-input').first();
  await input.fill(text);
  await page.locator('.send-btn').click();
  await expect(page.locator('.message-content').filter({ hasText: text }).first()).toBeVisible({ timeout: 20000 });
}

// Attend (et si besoin re-login) que le membre ait sa clé publique enregistrée
// sur le serveur, pour que la distribution de clé de groupe le couvre.
async function ensurePublicKey(
  adminPage: Page,
  memberPage: Page,
  username: string,
  password: string,
  postPath = '/help'
): Promise<void> {
  // La vérification se fait depuis la page du membre (sa propre session) : le
  // admin ne voit pas forcément la clé au moment où elle est enregistrée, et
  // un reload peut régénérer la clé si le store IndexedDB n'est pas prêt.
  const has = async () => {
    const res = await apiCall(memberPage, 'GET', '/api/auth/public-keys?conversation_id=default_global');
    return (res.body ?? []).some((k: any) => k.username === username && k.public_key);
  };
  const waitReady = async (timeout = 30000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (await has()) return true;
      await memberPage.waitForTimeout(500);
    }
    return false;
  };
  if (await waitReady()) {
    await memberPage.goto(postPath);
    return;
  }
  // Si la page n'est pas authentifiée, se reconnecter (le login relance
  // unlockCrypto/registration). Sinon on n'intervient pas : un reload
  // pourrait régénérer une nouvelle paire de clés et désynchroniser le membre
  // de la clé de groupe déjà distribuée.
  const onLoginPage = new URL(memberPage.url()).pathname.startsWith('/login');
  if (onLoginPage) {
    await loginMember(memberPage, username, password);
    if (await waitReady()) {
      await memberPage.goto(postPath);
      return;
    }
  }
  throw new Error(`Clé publique de ${username} absente après re-login`);
}

// Appel API depuis le contexte navigateur (cookies HttpOnly inclus),
// pour éviter les problèmes de jar de cookies de APIRequestContext.
async function apiCall(
  page: Page,
  method: string,
  path: string,
  data?: unknown
): Promise<{ status: number; body: any }> {
  return page.evaluate(
    async ({ method, path, data }) => {
      const res = await fetch(path, {
        method,
        credentials: 'include',
        headers: data ? { 'Content-Type': 'application/json' } : undefined,
        body: data ? JSON.stringify(data) : undefined,
      });
      const text = await res.text();
      let body: any = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = text; }
      return { status: res.status, body };
    },
    { method, path, data }
  );
}

test.describe('E2EE groupe — init/distribution clé (t_85553447)', () => {
  test('default_global : l’admin initialise la clé, un membre envoie et reçoit', async ({ browser }) => {
    const adminCtx = await browser.newContext();
    const adminPage = await adminCtx.newPage();
    await loginAdmin(adminPage);

    // Le membre doit avoir une clé publique AVANT le premier envoi admin,
    // sinon la distribution de la clé de groupe ne le couvre pas.
    const memberCtx = await browser.newContext();
    const memberPage = await memberCtx.newPage();
    await loginMember(memberPage, 'e2e_ci', E2E_PASS);
    // On sort du chat : la clé publique du membre est bien enregistrée sur le
    // serveur, mais default_global n'est pas chargé avant l'init admin (sinon
    // l'UI peut cacher un état "clé absente" avant la distribution).
    await ensurePublicKey(adminPage, memberPage, 'e2e_ci', E2E_PASS, '/help');

    const adminMsg = `E2E init global ${Date.now()}`;
    await sendAndExpect(adminPage, adminMsg);

    // Le premier envoi admin a initialisé + distribué la clé (v1, >= 2 destinataires).
    const metaRes = await apiCall(adminPage, 'GET', '/api/conversations/default_global/group-key-metadata');
    expect(metaRes.status, `group-key-metadata HTTP ${metaRes.status}: ${JSON.stringify(metaRes.body)}`).toBe(200);
    const meta = metaRes.body;
    expect(meta.version).toBeGreaterThanOrEqual(1);
    expect(meta.recipient_count).toBeGreaterThanOrEqual(2);
    console.log(`[t_85553447] default_global key v${meta.version}, recipients=${meta.recipient_count}`);

    await memberPage.goto('/chat?conv=default_global');
    await memberPage.locator('.message-input').first().waitFor({ state: 'visible', timeout: 20000 });

    const memberMsg = `E2E member ${Date.now()}`;
    await sendAndExpect(memberPage, memberMsg);

    // Le membre déchiffre le message de l'admin avec la clé de groupe.
    await expect(memberPage.locator('.message-content').filter({ hasText: adminMsg }).first())
      .toBeVisible({ timeout: 20000 });
    // L'admin déchiffre le message du membre.
    await expect(adminPage.locator('.message-content').filter({ hasText: memberMsg }).first())
      .toBeVisible({ timeout: 20000 });

    await adminCtx.close();
    await memberCtx.close();
  });

  test('création d’un nouveau groupe : clé distribuée à la création, envoi OK', async ({ browser }) => {
    const adminCtx = await browser.newContext();
    const adminPage = await adminCtx.newPage();
    await loginAdmin(adminPage);

    // hermes-bot doit avoir une clé publique pour être distribué la clé de groupe.
    const botCtx = await browser.newContext();
    const botPage = await botCtx.newPage();
    await loginMember(botPage, 'hermes-bot', BOT_PASS);
    await ensurePublicKey(adminPage, botPage, 'hermes-bot', BOT_PASS, '/help');

    // e2e_ci doit être connecté (clé publique enregistrée) AVANT la création
    // du groupe, sinon la clé distribuée ne le couvre pas et son envoi échoue.
    const memberCtx = await browser.newContext();
    const memberPage = await memberCtx.newPage();
    await loginMember(memberPage, 'e2e_ci', E2E_PASS);
    await ensurePublicKey(adminPage, memberPage, 'e2e_ci', E2E_PASS, '/help');

    await adminPage.locator('.btn-new-conv').click();
    await adminPage.locator('.modal').waitFor({ state: 'visible', timeout: 10000 });
    await adminPage.locator('.user-item', { hasText: '@e2e_ci' }).click();
    await adminPage.locator('.user-item', { hasText: '@hermes-bot' }).click();
    await expect(adminPage.locator('.btn-create-conv')).toBeEnabled();
    await adminPage.locator('.btn-create-conv').click();
    await adminPage.locator('.modal').waitFor({ state: 'hidden', timeout: 15000 });

    // La nouvelle conversation s'ouvre (URL ?conv=<id>, != default_global).
    await expect
      .poll(() => new URL(adminPage.url()).searchParams.get('conv'), { timeout: 20000 })
      .not.toBe('default_global');
    const convId = new URL(adminPage.url()).searchParams.get('conv')!;
    expect(convId).toBeTruthy();

    // Distribution de la clé au moment de la création : 3 membres (admin + 2).
    const metaRes = await apiCall(adminPage, 'GET', `/api/conversations/${convId}/group-key-metadata`);
    expect(metaRes.status, `group-key-metadata HTTP ${metaRes.status}: ${JSON.stringify(metaRes.body)}`).toBe(200);
    const meta = metaRes.body;
    expect(meta.version).toBeGreaterThanOrEqual(1);
    expect(meta.recipient_count).toBeGreaterThanOrEqual(3);
    const keysRes = await apiCall(adminPage, 'GET', `/api/auth/public-keys?conversation_id=${encodeURIComponent(convId)}`);
    console.log(`[t_85553447] new group ${convId} key v${meta.version}, recipients=${meta.recipient_count}, pubkeys=${JSON.stringify((keysRes.body ?? []).map((k: any) => k.username))}`);

    const msg3 = `E2E new group ${Date.now()}`;
    await sendAndExpect(adminPage, msg3);

    // memberPage est déjà connecté (clé enregistrée avant la création).
    await memberPage.goto(`/chat?conv=${convId}`);
    await memberPage.locator('.message-input').first().waitFor({ state: 'visible', timeout: 20000 });

    const msg4 = `E2E new group reply ${Date.now()}`;
    await sendAndExpect(memberPage, msg4);

    await expect(memberPage.locator('.message-content').filter({ hasText: msg3 }).first())
      .toBeVisible({ timeout: 20000 });
    await expect(adminPage.locator('.message-content').filter({ hasText: msg4 }).first())
      .toBeVisible({ timeout: 20000 });

    await adminCtx.close();
    await memberCtx.close();
  });

  test('regression DM 1:1 : envoi/réception toujours OK', async ({ browser }) => {
    const adminCtx = await browser.newContext();
    const adminPage = await adminCtx.newPage();
    await loginAdmin(adminPage);

    // e2e_ci connecté AVANT la création du DM : sa clé publique courante
    // doit être couverte par la distribution (sinon son envoi échoue).
    const memberCtx = await browser.newContext();
    const memberPage = await memberCtx.newPage();
    await loginMember(memberPage, 'e2e_ci', E2E_PASS);
    await ensurePublicKey(adminPage, memberPage, 'e2e_ci', E2E_PASS, '/help');

    // DM admin <-> e2e_ci : créé via l'UI avec un seul participant
    // (le chemin API avec participant_ids crée parfois une conv solo).
    await adminPage.locator('.btn-new-conv').click();
    await adminPage.locator('.modal').waitFor({ state: 'visible', timeout: 10000 });
    await adminPage.locator('.user-item', { hasText: '@e2e_ci' }).click();
    await expect(adminPage.locator('.btn-create-conv')).toBeEnabled();
    await adminPage.locator('.btn-create-conv').click();
    await adminPage.locator('.modal').waitFor({ state: 'hidden', timeout: 15000 });
    const dmId = new URL(adminPage.url()).searchParams.get('conv');
    expect(dmId, 'id DM après création UI').toBeTruthy();
    const dm = { id: dmId! };

    const msg5 = `E2E dm ${Date.now()}`;
    await adminPage.goto(`/chat?conv=${dm.id}`);
    await adminPage.locator('.message-input').first().waitFor({ state: 'visible', timeout: 20000 });
    await sendAndExpect(adminPage, msg5);

    // memberPage est déjà connecté (clé enregistrée avant la création du DM).
    await memberPage.goto(`/chat?conv=${dm.id}`);
    await memberPage.locator('.message-input').first().waitFor({ state: 'visible', timeout: 20000 });
    await expect(memberPage.locator('.message-content').filter({ hasText: msg5 }).first())
      .toBeVisible({ timeout: 20000 });

    const msg6 = `E2E dm reply ${Date.now()}`;
    await sendAndExpect(memberPage, msg6);
    await expect(adminPage.locator('.message-content').filter({ hasText: msg6 }).first())
      .toBeVisible({ timeout: 20000 });

    await adminCtx.close();
    await memberCtx.close();
  });

  test('regression setKeyPair : e2e_ci envoie dans default_global, persistant au reload', async ({ browser }) => {
    // 1) Admin ET membre connectés AVANT l'init : la clé de groupe (v1, ou
    //    republished vN si la clé admin a changé) doit couvrir les clés
    //    courantes des deux, sinon un membre avec un nouveau navigateur
    //    serait orphelin et son envoi serait bloqué (403).
    const adminCtx = await browser.newContext();
    const adminPage = await adminCtx.newPage();
    await loginAdmin(adminPage);

    const memberCtx = await browser.newContext();
    const memberPage = await memberCtx.newPage();
    await loginMember(memberPage, 'e2e_ci', E2E_PASS);
    // Login UI = layout déverrouille E2EE avec le mot de passe compte ; le
    // login API-first laisserait E2EE verrouillé. La clé publique du membre
    // doit être sur le serveur AVANT la distribution de clé de groupe.
    await ensurePublicKey(adminPage, memberPage, 'e2e_ci', E2E_PASS, '/help');

    // Aucune requête ne doit porter le double préfixe /api/api (régression
    // 2c8f4728 : apiFetch préfixe déjà /api).
    const badRequests: string[] = [];
    memberPage.on('request', (req) => {
      if (req.url().includes('/api/api')) badRequests.push(req.url());
    });

    // 2) L'admin initialise/republie la clé de groupe : le premier envoi
    //    déclenche ensureGroupKey (création v1 ou republique si la clé admin
    //    a changé), en distribuant aux clés courantes (admin + e2e_ci).
    const initMsg = `E2E init ${Date.now()}`;
    await sendAndExpect(adminPage, initMsg);

    const metaRes = await apiCall(adminPage, 'GET', '/api/conversations/default_global/group-key-metadata');
    expect(metaRes.status, `group-key-metadata HTTP ${metaRes.status}`).toBe(200);
    expect(metaRes.body.version).toBeGreaterThanOrEqual(1);

    // 3) Envoi unique dans default_global depuis l'UI du membre.
    const msg = `E2E group reload ${Date.now()}`;
    await memberPage.goto('/chat?conv=default_global');
    await memberPage.locator('.message-input').first().waitFor({ state: 'visible', timeout: 20000 });
    await sendAndExpect(memberPage, msg);

    // Visible côté admin (déchiffrement groupe).
    await expect(adminPage.locator('.message-content').filter({ hasText: msg }).first())
      .toBeVisible({ timeout: 20000 });

    // 4) Reload : le message doit être rechargé et déchiffré depuis le serveur.
    await memberPage.reload();
    await memberPage.locator('.message-input').first().waitFor({ state: 'visible', timeout: 20000 });
    await expect(memberPage.locator('.message-content').filter({ hasText: msg }).first())
      .toBeVisible({ timeout: 20000 });

    expect(badRequests, `requêtes /api/api interdites : ${badRequests.join(', ')}`).toEqual([]);

    await adminCtx.close();
    await memberCtx.close();
  });
});