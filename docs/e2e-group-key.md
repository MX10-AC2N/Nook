# Spec E2E groupe — exécution et diagnostic (t_1812f2cd)

Ce document décrit comment exécuter `frontend/tests/group-key-init.spec.ts`
(isolement, environnement dédié) et ce que couvre le diagnostic de
t_1812f2cd (rejeu après le fix de clé de groupe `d3e4898d` / `4563dbaa`).

Le spec est **volontairement hors de `playwright.ci.config.ts`** : il nécessite
un backend `E2E_SETUP=1` avec un admin dont le mot de passe initial est celui
attendu par le spec, une base propre et `workers=1` (état partagé : clés de
groupe, conversations). La suite principale (port 6300, stack Docker CI) ne
propose pas ces prérequis.

## Prérequis

1. **Backend en mode E2E**, sur un port libre (ex. `6400`) :

   ```bash
   cd backend
   PORT=6400 E2E_SETUP=1 \
     ADMIN_INITIAL_PASSWORD=*** \
     NOOK_ADMIN_USERNAME=admin \
     DATABASE_URL=sqlite:/tmp/nook-group-key/nook.db \
     STATIC_FILES_DIR=/opt/data/nook-repo/frontend/build \
     UPLOADS_DIR=/tmp/nook-group-key/uploads \
     GIFS_DIR=/tmp/nook-group-key/gifs \
     PUBLIC_SITE_URL=http://127.0.0.1:6400 \
     ./target/release/nook-backend
   ```

   Le spec accepte comme mot de passe admin initial :
   `AdminCI2026!2026`, `changeme2026` ou `AdminCI2026!`; dans les trois cas il
   se reconnecte/change vers `AdminCI2026!2026`. `ADMIN_INITIAL_PASSWORD=***`
   correspond au troisième essai.

3. **Build frontend** serví par le backend (`STATIC_FILES_DIR` → `frontend/build`),
   rebuild après tout changement client (`npm run build:ci` dans `frontend`).
4. **Base propre** (recommandé) : un fichier SQLite neuf par run. Le spec est
   conçu pour être rejoué, mais un DB vierge évite tout état hérité (clé de
   groupe déjà distribuée, clé publique ancienne d'un membre, mot de passe admin
   déjà changé).
5. **Rate limiter auth** : le backend applique `AUTH_RATE_LIMIT_PER_MIN`
   (défaut **5/min/IP**). Le spec enchaîne plusieurs logins (changement de mdp
   admin, bot, membre) et peut recevoir un **429** sur le 6e login. Le spec
   réessaie un 429 après 8 s (3 essais) ; le harness E2E doit tout de même
   lever la limite pour un run propre, ex. `AUTH_RATE_LIMIT_PER_MIN=1000`.
6. **Un seul worker** : `workers=1` dans la config dédiée (l'état est global).

## Exécution

```bash
cd frontend
NOOK_BASE_URL=http://127.0.0.1:6400 \
  npx playwright test --config=playwright.group-key.config.ts
```

`playwright.group-key.config.ts` est la config dédiée (workers=1, trace
`retain-on-failure`, screenshot sur échec, JSON dans
`/tmp/playwright-group-key-results.json`).

Si le navigateur par défaut de Playwright n'est pas installé dans l'environnement
local, pointer le binaire :

```bash
CHROMIUM_EXECUTABLE_PATH=/opt/data/.pw-browsers/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell \
  NOOK_BASE_URL=http://127.0.0.1:6400 \
  npx playwright test --config=playwright.group-key.config.ts
```

Cas d'échec : `test-results/` contient le screenshot et la trace
(`npx playwright show-trace <trace.zip>`), ainsi que le JSON du reporter.

## Ce que le spec vérifie

| Test | Contenu |
|---|---|
| `default_global : l'admin initialise la clé, un membre envoie et reçoit` | L'admin envoie le premier message → `ensureGroupKey` crée/republique la clé (v1) et la distribue ; le membre (clé publique enregistrée avant) envoie et reçoit les deux sens ; `group-key-metadata` >= v1 et >= 2 destinataires. |
| `création d'un nouveau groupe : clé distribuée à la création, envoi OK` | Création UI d'un groupe à 2 membres avec la clé admin déjà enregistrée ; métadonnées >= 3 destinataires ; envoi admin + réponse membre. |
| `regression DM 1:1 : envoi/réception toujours OK` | DM créé via l'UI (un participant), échange admin ↔ membre. |
| `regression setKeyPair : e2e_ci envoie dans default_global, persistant au reload` | Login UI du membre (unlock E2EE), envoi dans `default_group`, déchiffrement côté admin, reload + rechargé/déchiffré, aucune requête `/api/api`. |

Le spec vérifie la clé publique du membre **depuis sa propre page** (pas de reload
qui pourrait régénérer la paire) et connecte le membre **avant** la création du
groupe/DM (durcissement `4563dbaa`).

## Diagnostic t_1812f2cd — résultat du rejeu

Rejeu dans un environnement E2E propre (backend `E2E_SETUP=1`, DB neuve par
run, build frontend inclut `4563dbaa`, `workers=1`, port 6400) :

- Rejeu initial (spec + build courants, DB vierge) : **4/4 tests passent**
  (`default_global key v1, recipients=2`, nouveau groupe `key v1, recipients=3`,
  échange membre/admin dans les deux sens, reload OK).
- Rejeu répété **3 itérations sur DB neuves avec la spec avant le retry 429** :
  run1 4/4, run2 **1 échec au login `e2e_ci` (HTTP 429)**, run3 4/4 →
  **10/12**. L'échec n'était pas une assertion E2EE mais le rate limiter auth
  du backend (`AUTH_RATE_LIMIT_PER_MIN` défaut **5/min/IP**, `main.rs`) qui
  renvoie 429 sur le 6e login rapide ; le helper de login ne gérait pas le 429
  et attendait 20 s avant de timeout.
- Après ajout du **retry 429** dans le spec (`submitLoginForm`, 3 essais / 8 s)
  et avec le même protocole (DB neuve par run) : **3/3 itérations vertes
  (12/12 tests)**, voir `stability-run{1,2,3}.log` et `artifacts-run{1,2,3}/`.

Conclusion : **pas de défaut client reproductible** (auto-unlock / réception
groupe) avec le spec + build courants. Les échecs observés en rejeu répété
étaient (i) le spec antérieur à `4563dbaa` (vérification de clé depuis la
page admin, membre connecté après la création du groupe/DM) et (ii) le rate
limiter auth 429, désormais retryé par le spec et à lever par le harness
(`AUTH_RATE_LIMIT_PER_MIN=1000`). Le spec courant inclut les durcissements
`4563dbaa`.

Risque résiduel connu : `sendAndExpect` attend 4 s fixe avant l'envoi pour laisser
finir le déverrouillage E2EE (Argon2 + libsodium). C'est une hypothèse de
timing côté test ; si un run échoue sur "message non visible" juste après le
login, vérifier d'abord la console (`[cryptoStore] unlockCrypto DONE` /
`layout] unlockCrypto result: true`) avant de conclure à un défaut client.

## CI

Pour un job CI dédié, réutiliser cette config avec les mêmes prérequis
(`E2E_SETUP=1`, `ADMIN_INITIAL_PASSWORD=***`, build frontend, DB neuve,
`workers=1`). Ne pas l'ajouter à la suite principale `playwright.ci.config.ts`
(port 6300 / stack Docker / durée / état partagé) sans décision dédiée.