import { defineConfig } from '@playwright/test';

/**
 * Spec E2E groupe — environnement dédié (t_1812f2cd / t_85553447).
 *
 * Couvre `frontend/tests/group-key-init.spec.ts` :
 *   - initialisation/distribution de la clé de groupe default_global par un admin ;
 *   - envoi/réception d'un membre (déchiffrement groupe) ;
 *   - création d'un nouveau groupe : clé distribuée à la création ;
 *   - regression DM 1:1 ;
 *   - regression setKeyPair : envoi membre persistant au reload.
 *
 * Prérequis (important, le spec n'est pas dans playwright.ci.config.ts) :
 *   1. backend démarré avec E2E_SETUP=1 (crée admin / e2e_ci / hermes-bot) ;
 *   2. mot de passe admin initial accepté par le spec :
 *      ADMIN_INITIAL_PASSWORD=*** (le spec essaie aussi AdminCI2026!2026 et
 *      changeme2026, puis change vers AdminCI2026!2026) ;
 *   3. build frontend serví par le backend (STATIC_FILES_DIR) ;
 *   4. base de données propre recommandée (le spec est automatisable mais
 *      suppose un admin/participants de base ; un DB vierge évite tout état
 *      hérité de clés de groupe) ;
 *   5. workers=1 : l'état partagé (clés de groupe, conversations) est global.
 *
 * Usage local :
 *   cd frontend
 *   NOOK_BASE_URL=http://127.0.0.1:6400 \
 *     npx playwright test --config=playwright.group-key.config.ts
 *
 * CI (job dédié) : mêmes prérequis, avec le build frontend et le backend
 * E2E_SETUP=1 du job ; ne pas l'intégrer à la suite principale (port 6300,
 * état partagé, durée).
 */
export default defineConfig({
  testDir: './tests',
  timeout: 90000,
  expect: { timeout: 15000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,

  use: {
    baseURL: process.env.NOOK_BASE_URL || 'http://127.0.0.1:6400',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    ...(process.env.CHROMIUM_EXECUTABLE_PATH
      ? { launchOptions: { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } }
      : {}),
  },

  reporter: [
    ['list'],
    ['json', { outputFile: '/tmp/playwright-group-key-results.json' }],
  ],

  projects: [
    {
      name: 'group-key-init',
      testMatch: '**/group-key-init.spec.ts',
    },
  ],
});