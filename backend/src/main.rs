// main.rs – Axum 0.8 + rand 0.9 compatible
// CORS dynamique : origines lues depuis .env (ALLOWED_ORIGINS + PUBLIC_SITE_URL)
// Cookie adaptatif : SameSite=None;Secure (HTTPS/WAN) ou SameSite=Lax (HTTP/LAN)
// Session 36 — SEC-02: rate limiter keyed par IP (KeyedRateLimiter)
// Session 38 — SEC-02: quota configurable via RATE_LIMIT_PER_MIN (défaut 60)
//            — Suppression base_inject_middleware (inutile avec SvelteKit adapter-static)

use axum::{
    body::Body,
    extract::{ConnectInfo, DefaultBodyLimit},
    http::{
        header::CONTENT_TYPE,
        Request,
    },
    middleware::{from_fn, from_fn_with_state, Next},
    response::IntoResponse,
    routing::{get, post},
    Router,
};
use sqlx::{migrate, sqlite::SqliteConnectOptions, SqlitePool};
use std::{net::SocketAddr, path::PathBuf, str::FromStr, sync::Arc};
use tower_http::{
    compression::CompressionLayer,
    cors::CorsLayer,
    services::{ServeDir, ServeFile},
};
use chrono::Utc;
use rand::{rng, distr::Alphanumeric, RngExt};

mod admin;
mod avatar;
mod auth;
mod chess;
mod chess_engine;
mod config;
mod db;
mod e2ee;
mod invites;
mod my_middleware;
mod missed_calls;
mod polls;
mod reactions;
mod push;
mod prune;
mod upload;
mod emergency;
mod gifs_updater;
mod search;
mod presence;
mod webrtc;
mod sfu;
mod events;
mod ca;
mod analytics;
mod redis_rate_limiter;

use crate::config::Config;
use crate::prune::prune_old_data;
use sfu::SfuState;
use webrtc::{FileManager, WebRtcState};

// ---------------------------------------------------------------------
// SEC-02 : Rate limiter KEYED par IP (RATE_LIMIT_PER_MIN req / 60s par adresse)
// Remplace le NotKeyed global qui causait des faux-positifs en CI
// et ne protégeait pas correctement contre le brute-force par IP unique.
// DT-04 : l'état du limiter est partagé via Redis quand REDIS_URL est défini
// (multi-instance), sinon fallback mémoire (dev / single-instance).
// Voir src/redis_rate_limiter.rs.
// ---------------------------------------------------------------------

#[derive(Clone)]
pub struct SharedState {
    pub db: SqlitePool,
    pub webrtc_state: WebRtcState,
    pub file_manager: Arc<FileManager>,
    pub sfu_state: SfuState,
    pub config: Config,
    pub presence_state: presence::PresenceState,
}

// ---------------------------------------------------------------------
// DB + Initial admin
// ---------------------------------------------------------------------
async fn init_db(url: &str) -> Result<SqlitePool, sqlx::Error> {
    tracing::info!(database_url = %url, "Initialisation de la connexion SQLite");

    let opts = SqliteConnectOptions::from_str(url)?
        .create_if_missing(true)
        .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
        .synchronous(sqlx::sqlite::SqliteSynchronous::Normal);

    let pool = SqlitePool::connect_with(opts).await?;

    tracing::info!("✓ Connexion SQLite établie avec succès");
    
    // ── Fix events table schema if needed ──────────────────────────────
    // Migration 16 creates the table with start_time, but if the table
    // already exists with an old schema, we need to fix it before migrations
    fix_events_schema(&pool).await?;
    
    tracing::info!("Application des migrations de base de données...");
    migrate!("./migrations").run(&pool).await?;
    tracing::info!("✓ Migrations appliquées avec succès");

    Ok(pool)
}

// ── Fix events table: ensure start_time/end_time columns exist ───────
async fn fix_events_schema(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    // Check if events table exists
    let table_exists: (bool,) = sqlx::query_as(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='events')"
    )
    .fetch_one(pool)
    .await?;

    if !table_exists.0 {
        return Ok(()); // Table doesn't exist yet, migration 16 will create it
    }

    // Add missing columns if needed
    let missing_columns = [
        ("start_time", "INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))"),
        ("end_time", "INTEGER NOT NULL DEFAULT (strftime('%s', 'now') + 3600)"),
    ];

    for (col_name, col_def) in &missing_columns {
        let col_exists: (bool,) = sqlx::query_as(
            &format!("SELECT EXISTS(SELECT 1 FROM pragma_table_info('events') WHERE name='{}')", col_name)
        )
        .fetch_one(pool)
        .await?;

        if !col_exists.0 {
            tracing::warn!("Adding column '{}' to events table", col_name);
            let alter_sql = format!("ALTER TABLE events ADD COLUMN {} {}", col_name, col_def);
            sqlx::query(&alter_sql).execute(pool).await?;
        }
    }

    tracing::info!("✓ Events table schema verified");
    Ok(())
}

async fn check_initial_admin(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    tracing::debug!("Vérification de la présence d'un administrateur initial...");

    let count: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM users")
        .fetch_one(pool)
        .await?;

    tracing::info!(
        user_count = count.0,
        "Nombre d'utilisateurs dans la base de données"
    );

    let admin_id = "admin-initial-id-0000-0000-000000000001".to_string();

    if count.0 == 0 {
        tracing::warn!("⚠️  Aucun utilisateur trouvé - création de l'administrateur initial");

        // FIX C2: generer un mot de passe aleatoire au lieu d'un mot de passe statique
        // Si ADMIN_INITIAL_PASSWORD est defini (CI/testing), l'utiliser
        let random_password: String = std::env::var("ADMIN_INITIAL_PASSWORD")
            .unwrap_or_else(|_| {
                rng()
                    .sample_iter(&Alphanumeric)
                    .take(16)
                    .map(char::from)
                    .collect()
            });
        let password_hash = crate::auth::hash_password(&random_password);
        let now = Utc::now().timestamp();

        sqlx::query(
            r#"INSERT INTO users (id, username, email, password_hash, name, role, approved, needs_password_change, created_at)
               VALUES (?, ?, ?, ?, ?, 'admin', 1, 1, ?)"#,
        )
        .bind(&admin_id)
        .bind("admin")
        .bind("admin@nook.local")
        .bind(&password_hash)
        .bind("Administrateur Initial")
        .bind(now)
        .execute(pool)
        .await?;

        tracing::info!(
            username = "admin",
            email = "admin@nook.local",
            role = "admin",
            "✓ Administrateur initial créé avec succès"
        );
        eprintln!("[Init] ⚠️  Changez le mot de passe des la premiere connexion !");
    } else {
        tracing::debug!("Administrateur initial déjà existant");
    }

    // ============================================================
    // 🌐 Création de la conversation globale si inexistante
    // ============================================================
    let conv_count: (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM conversations WHERE id = 'default_global'")
            .fetch_one(pool)
            .await?;

    if conv_count.0 == 0 {
        let now = Utc::now().timestamp();
        sqlx::query(
            r#"INSERT INTO conversations (id, name, is_group, created_by, created_at, updated_at)
               VALUES ('default_global', 'Groupe Global', 1, 'admin-initial-id-0000-0000-000000000001', ?, ?)"#,
        )
        .bind(now)
        .bind(now)
        .execute(pool)
        .await?;
        tracing::info!("✓ Conversation globale 'default_global' créée");
        eprintln!("[Init] Conversation globale créée");
    }

    // ============================================================
    // 👥 Inscrire TOUS les utilisateurs approuvés à default_global
    // (INSERT OR IGNORE → idempotent, safe à chaque redémarrage)
    // ============================================================
    let now = Utc::now().timestamp();
    sqlx::query(
        r#"INSERT OR IGNORE INTO conversation_participants (conversation_id, user_id, joined_at)
           SELECT 'default_global', id, ?
           FROM users
           WHERE approved = 1"#,
    )
    .bind(now)
    .execute(pool)
    .await?;
    tracing::info!("✓ Tous les utilisateurs approuvés inscrits à 'default_global'");

    // Support E2E_SETUP=1 (CI Playwright)
    if std::env::var("E2E_SETUP").as_deref() == Ok("1") {
        tracing::info!("Mode E2E détecté - configuration des utilisateurs de test");

        // Créer e2e_ci (utilisé par les tests API-first)
        let e2e_count: (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM users WHERE username = 'e2e_ci'")
                .fetch_one(pool)
                .await?;

        if e2e_count.0 == 0 {
            let e2e_id = uuid::Uuid::new_v4().to_string();
            let e2e_password = std::env::var("E2E_PASSWORD")
                .unwrap_or_else(|_| "E2eTest123!".to_string());
            let e2e_hash = crate::auth::hash_password(&e2e_password);
            let now = Utc::now().timestamp();
            sqlx::query(
                r#"INSERT INTO users (id, username, email, password_hash, name, role, approved, needs_password_change, created_at)
                   VALUES (?, 'e2e_ci', 'e2e@nook.local', ?, 'E2E Test User', 'user', 1, 0, ?)"#,
            )
            .bind(&e2e_id)
            .bind(&e2e_hash)
            .bind(now)
            .execute(pool)
            .await?;

            sqlx::query(
                "INSERT OR IGNORE INTO conversation_participants (conversation_id, user_id, joined_at)
                 VALUES ('default_global', ?, ?)",
            )
            .bind(&e2e_id)
            .bind(now)
            .execute(pool)
            .await?;

            tracing::info!("✓ Utilisateur e2e_ci créé (mot de passe: {})", e2e_password);
            eprintln!("[E2E] Utilisateur e2e_ci créé et inscrit à default_global");
        } else {
            let e2e_row: (String,) =
                sqlx::query_as("SELECT id FROM users WHERE username = 'e2e_ci'")
                    .fetch_one(pool)
                    .await?;
            let now = Utc::now().timestamp();
            sqlx::query(
                "INSERT OR IGNORE INTO conversation_participants (conversation_id, user_id, joined_at)
                 VALUES ('default_global', ?, ?)",
            )
            .bind(&e2e_row.0)
            .bind(now)
            .execute(pool)
            .await?;
            tracing::debug!("Utilisateur e2e_ci déjà existant");
        }

        // Créer hermes-bot (utilisé par les tests UI login)
        let hermes_count: (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM users WHERE username = 'hermes-bot'")
                .fetch_one(pool)
                .await?;

        if hermes_count.0 == 0 {
            let hermes_id = uuid::Uuid::new_v4().to_string();
            let hermes_password = "Hermes2026!";
            let hermes_hash = crate::auth::hash_password(hermes_password);
            let now = Utc::now().timestamp();
            sqlx::query(
                r#"INSERT INTO users (id, username, email, password_hash, name, role, approved, needs_password_change, created_at)
                   VALUES (?, 'hermes-bot', 'hermes@nook.local', ?, 'Hermes Bot', 'user', 1, 0, ?)"#,
            )
            .bind(&hermes_id)
            .bind(&hermes_hash)
            .bind(now)
            .execute(pool)
            .await?;

            sqlx::query(
                "INSERT OR IGNORE INTO conversation_participants (conversation_id, user_id, joined_at)
                 VALUES ('default_global', ?, ?)",
            )
            .bind(&hermes_id)
            .bind(now)
            .execute(pool)
            .await?;

            tracing::info!("✓ Utilisateur hermes-bot créé");
            eprintln!("[E2E] Utilisateur hermes-bot créé et inscrit à default_global");
        } else {
            let hermes_row: (String,) =
                sqlx::query_as("SELECT id FROM users WHERE username = 'hermes-bot'")
                    .fetch_one(pool)
                    .await?;
            let now = Utc::now().timestamp();
            sqlx::query(
                "INSERT OR IGNORE INTO conversation_participants (conversation_id, user_id, joined_at)
                 VALUES ('default_global', ?, ?)",
            )
            .bind(&hermes_row.0)
            .bind(now)
            .execute(pool)
            .await?;
            tracing::debug!("Utilisateur hermes-bot déjà existant");
        }
    }

    Ok(())
}

/// 🛡️ Cache-Control SCOPÉ — see the inline comment above `app` in `main` for
/// the full rationale. Extracted as a named function (instead of an inline
/// closure) so the `cache_control_tests` module can exercise it directly.
///
/// Replaces the former global `SetResponseHeaderLayer::overriding` layer which
/// clobbered Cache-Control on *every* response — including live `/api/*` JSON
/// (chess/polls/messages) — defeating the 5s freshness polling.
async fn scoped_cache_control(
    req: Request<Body>,
    next: Next,
) -> axum::response::Response {
    let is_static_asset = {
        let path = req.uri().path();
        path.starts_with("/_app/") || path.starts_with("/files/") || path.starts_with("/gifs")
    };
    let mut response = next.run(req).await;
    // Only set Cache-Control when the handler did not already set one, so that
    // `/api/avatar/*` keeps its own `public, max-age=31536000` (the old `::overriding`
    // layer used to wipe it — that was the 192.168.1.192:6300 bug we reproduced).
    if response.headers().get(axum::http::header::CACHE_CONTROL).is_none() {
        let cacheable = is_static_asset
            && (response.status().is_success()
                || response.status() == axum::http::StatusCode::NOT_MODIFIED);
        let value = if cacheable {
            axum::http::HeaderValue::from_static("public, max-age=3600")
        } else {
            axum::http::HeaderValue::from_static("no-store")
        };
        response.headers_mut().insert(axum::http::header::CACHE_CONTROL, value);
    }
    response
}

// ---------------------------------------------------------------------
// MAIN
// ---------------------------------------------------------------------
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let start_time = std::time::Instant::now();

    tracing_subscriber::fmt::init();

    let hostname = hostname::get()
        .map(|h| h.to_string_lossy().to_string())
        .unwrap_or_else(|_| "unknown".to_string());

    let pid = std::process::id();

    tracing::info!(
        version = env!("CARGO_PKG_VERSION"),
        pid = pid,
        hostname = %hostname,
        "╔════════════════════════════════════════════════════════════╗"
    );
    tracing::info!("║              🚀 NOOK - Serveur démarré                      ║");
    tracing::info!("╚════════════════════════════════════════════════════════════╝");

    tracing::info!("Chargement de la configuration depuis les variables d'environnement...");
    let config = Config::load();

    // CSP-01 : calcule dynamiquement le(s) hash(es) sha256 du/des <script> inline
    // d'hydratation SvelteKit à partir du build réellement servi (static_dir/index.html).
    // Garantit que le CSP autorise toujours le script d'hydratation du build déployé
    // (le hash hardcodé précédent devenait faux à chaque rebuild → page blanche).
    my_middleware::csp::load_svelte_inline_hashes(&config.static_dir);

    tracing::info!(
        port = config.port,
        static_dir = %config.static_dir,
        uploads_dir = %config.uploads_dir,
        database_url = %config.database_url,
        "✓ Configuration chargée"
    );

    tracing::info!("Origines CORS autorisées:");
    for origin in &config.allowed_origins {
        tracing::info!("  • {}", origin);
    }

    tokio::fs::create_dir_all("/app/data").await?;
    tokio::fs::create_dir_all(&config.uploads_dir).await?;
    tokio::fs::create_dir_all(&config.gifs_dir).await?;
    tracing::info!("✓ Répertoires de travail créés/vérifiés");

    tracing::info!("Connexion à la base de données SQLite...");
    let pool = init_db(&config.database_url).await?;

    tracing::info!("Vérification de l'administrateur initial...");
    check_initial_admin(&pool).await?;
    tracing::info!("✓ Base de données initialisée");

    let uploads_dir = PathBuf::from(&config.uploads_dir);
    let file_manager = Arc::new(FileManager::new(uploads_dir.clone()));

    let webrtc_state = WebRtcState::new();
    let sfu_state = SfuState::new(config.sfu_relay_capacity);
    tracing::info!("✓ État WebRTC initialisé");

    let fm_clone = (*file_manager).clone();
    tokio::spawn(async move {
        fm_clone.start_cleanup_task().await;
    });
    tracing::info!("✓ Tâche de nettoyage des fichiers planifiée");

    let pool_clone = pool.clone();
    tokio::spawn(async move {
        tokio::time::sleep(tokio::time::Duration::from_secs(10)).await;
        loop {
            let result = prune_old_data(&pool_clone).await;
            match result {
                Ok(_) => tracing::debug!("Nettoyage des anciennes données terminé"),
                Err(e) => tracing::error!(error = %e, "Erreur lors du nettoyage des anciennes données"),
            }
            tokio::time::sleep(tokio::time::Duration::from_secs(24 * 3600)).await;
        }
    });
    tracing::info!("✓ Tâche de suppression planifiée (toutes les 24 heures)");

    // Mise à jour hebdomadaire des GIFs (GIPHY_API_KEY dans .env)
    // No-op silencieux si la clé est absente
    gifs_updater::start(config.gifs_dir.clone());
    tracing::info!("✓ Tâche de mise à jour GIFs planifiée (toutes les 7 jours)");

    let shared_state = Arc::new(SharedState {
        db: pool,
        webrtc_state,
        file_manager,
        sfu_state,
        config: config.clone(),
        presence_state: presence::PresenceState::new(),
    });

    // ============================================================
    // 🛣️ Routes publiques — SEC-02 : rate limiter par IP
    // Quota configurable via RATE_LIMIT_PER_MIN (défaut : 60)
    // En prod : 60/min bloque le brute-force sans gêner l'usage normal
    // En CI   : 60/min suffit pour 3 suites × retries sans 429
    // ============================================================
    let rate_limit: u32 = std::env::var("RATE_LIMIT_PER_MIN")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(60);
    // DT-04 : si REDIS_URL défini → état partagé entre instances via Redis,
    // sinon fallback mémoire (dev / single-instance).
    let redis_url = std::env::var("REDIS_URL").ok();
    let ip_limiter: Arc<redis_rate_limiter::IpRateLimiter> =
        redis_rate_limiter::IpRateLimiter::build(redis_url.as_deref(), rate_limit);

    // 🔐 Auth rate limiter: stricter limits for auth endpoints (configurable via AUTH_RATE_LIMIT_PER_MIN)
    let auth_rate_limit: u32 = std::env::var("AUTH_RATE_LIMIT_PER_MIN")
        .ok().and_then(|v| v.parse().ok()).unwrap_or(5);
    let auth_limiter: Arc<redis_rate_limiter::IpRateLimiter> =
        redis_rate_limiter::IpRateLimiter::build(redis_url.as_deref(), auth_rate_limit);

    // E2EE rate limiter: 60/min/IP (between 20/min public and 100/min authenticated)
    let e2ee_rate_limit: u32 = std::env::var("E2EE_RATE_LIMIT_PER_MIN")
        .ok().and_then(|v| v.parse().ok()).unwrap_or(60);
    let e2ee_limiter: Arc<redis_rate_limiter::IpRateLimiter> =
        redis_rate_limiter::IpRateLimiter::build(redis_url.as_deref(), e2ee_rate_limit);

    let auth_limiter_clone = auth_limiter.clone();
    let auth_routes = Router::new()
        .route("/auth/register", post(auth::register))
        .route("/auth/login", post(auth::login))
        .route_layer(from_fn(move |ConnectInfo(addr): ConnectInfo<SocketAddr>, req: Request<Body>, next: Next| {
            let lim = auth_limiter_clone.clone();
            async move {
                if lim.check(&addr.ip()) {
                    next.run(req).await
                } else {
                    tracing::warn!(
                        ip = %addr.ip(),
                        path = %req.uri().path(),
                        "Auth rate limit exceeded (429) — too many login attempts"
                    );
                    axum::http::StatusCode::TOO_MANY_REQUESTS.into_response()
                }
            }
        }));

    let limiter_clone = ip_limiter.clone();
    let public_routes = Router::new()
        .route("/join", post(invites::join))
        .route("/invite/validate", get(invites::validate_invite))
        .route("/invite/accept", axum::routing::post(invites::accept_invite))
        .route("/health", get(|| async { "OK" }))
        .route("/avatar/{style}/svg", get(avatar::avatar_proxy))
        .nest("/push", push::public_router())
        .route_layer(from_fn(move |
            ConnectInfo(addr): ConnectInfo<SocketAddr>,
            req: Request<Body>,
            next: Next,
        | {
            let lim = limiter_clone.clone();
            async move {
                if lim.check(&addr.ip()) {
                    next.run(req).await
                } else {
                    tracing::warn!(
                        ip = %addr.ip(),
                        path = %req.uri().path(),
                        "Rate limit dépassé (429) — IP bloquée temporairement"
                    );
                    axum::http::StatusCode::TOO_MANY_REQUESTS.into_response()
                }
            }
        }));

    tracing::info!("Routes publiques configurées (rate limit: {}/min par IP):", rate_limit);
    tracing::info!("  • POST   /auth/register (auth rate limit: {}/min)", auth_rate_limit);
    tracing::info!("  • POST   /auth/login (auth rate limit: {}/min)", auth_rate_limit);
    tracing::info!("  • POST   /join");
    tracing::info!("  • GET    /invite/validate");
    tracing::info!("  • POST   /invite/accept");
    tracing::info!("  • GET    /health");
    // ============================================================
    // 👑 Routes ADMIN uniquement (auth + rôle admin requis)
    // ============================================================
    let admin_routes = Router::new()
            .route("/users/pending", get(admin::pending_users))
            .route("/users", get(admin::all_users))
            .route("/users/approve", post(admin::approve_user))
                    .route("/users/reject", post(admin::reject_user))
                    .route("/invites", get(admin::list_invites))
                    .route("/invites", post(invites::generate_invite))
                    .route("/invites/delete", post(admin::delete_invite))
                    .route("/analytics", get(admin::get_analytics))
                    .route("/users/{id}", axum::routing::delete(admin::delete_user))
            .nest("/analytics", analytics::analytics_routes())
            .layer(from_fn(auth::require_admin));

    // ============================================================
    // 🔐 Routes protégées (tous les utilisateurs authentifiés)
    // ============================================================
    let protected_routes = Router::new()
        .merge(admin_routes)
        .route("/auth/me", get(auth::me))
        .route("/auth/logout", post(auth::logout))
        .route("/auth/change-password", post(auth::change_password))
        .route("/conversations", get(db::get_user_conversations))
        .route("/conversations", post(db::create_conversation))
        .route("/conversations/{id}", get(db::get_conversation))
        .route("/conversations/{id}/rename", axum::routing::patch(db::rename_conversation))
        .route("/conversations/{id}/join", post(db::join_conversation))
        .route("/conversations/{id}/messages", get(db::get_conversation_messages))
        .route("/conversations/{id}/messages", post(db::send_message))
        .route("/conversations/{id}/group-key-version", get(db::get_group_key_version))
        .route(
            "/conversations/{conv_id}/messages/{msg_id}",
            axum::routing::get(db::get_message)
                .patch(db::edit_message)
                .delete(db::delete_message),
        )
        .route("/upload", post(upload::upload_handler))
        .route("/upload/chat", post(upload::upload_chat_file))
        .route("/download/{file_id}", get(upload::download_file))
        .route("/user/update", post(db::update_user_profile))
        .route("/conversations/{id}/participants", get(db::get_conversation_participants))
        .route("/conversations/{id}/participants", post(db::add_conversation_participant))
        .route("/conversations/{id}/leave", post(db::leave_conversation))
        .route("/users/available", get(db::get_available_users))
        .route("/emergency", post(emergency::handle_emergency))
        .nest("/push", push::router())
        .merge(polls::polls_routes())
        .merge(chess::chess_routes())
        .merge(e2ee::e2ee_routes().route_layer(from_fn(move |
            ConnectInfo(addr): ConnectInfo<SocketAddr>,
            req: Request<Body>,
            next: Next,
        | {
            let lim = e2ee_limiter.clone();
            async move {
                if lim.check(&addr.ip()) {
                    next.run(req).await
                } else {
                    tracing::warn!(
                        ip = %addr.ip(),
                        path = %req.uri().path(),
                        "E2EE rate limit exceeded (429) — too many key operations"
                    );
                    axum::http::StatusCode::TOO_MANY_REQUESTS.into_response()
                }
            }
        })))
        .merge(reactions::reactions_routes())
        .merge(webrtc::webrtc_routes())
        .merge(events::events_routes())
        .merge(missed_calls::missed_calls_routes())
        .merge(search::search_routes())
        .merge(presence::presence_routes())
        .layer(from_fn_with_state(
            shared_state.clone(),
            auth::require_auth,
        ));

    tracing::info!("✓ Routes protégées + admin configurées");

    let api_router = Router::new()
        .merge(auth_routes)
        .merge(public_routes)
        .merge(protected_routes)
        .fallback(|| async {
            (
                axum::http::StatusCode::NOT_FOUND,
                axum::Json(serde_json::json!({
                    "success": false,
                    "message": "Route API introuvable"
                })),
            )
        });

    tracing::info!("✓ Routeur API configuré");

    // SvelteKit adapter-static génère des assets avec paths absolus (/_app/...)
    // → aucun <base href> nécessaire — base_inject_middleware supprimé (session 36)
    let static_service = ServeDir::new(&config.static_dir)
        .append_index_html_on_directories(true)
        .fallback(ServeFile::new(format!("{}/index.html", config.static_dir)));

    // -----------------------------------------------------------------------
    // CORS dynamique
    // ⚠️  allow_credentials(true) incompatible avec wildcards → origines explicites
    // -----------------------------------------------------------------------
    let allowed_origins: Vec<axum::http::HeaderValue> = config
        .allowed_origins
        .iter()
        .filter_map(|o| o.parse().ok())
        .collect();

    tracing::info!("═══════════════════════════════════════════════════════════");
    tracing::info!("[CORS] Origines autorisées :");
    for o in &config.allowed_origins {
        tracing::info!("         • {}", o);
    }
    tracing::info!("═══════════════════════════════════════════════════════════");

    let cors_layer = CorsLayer::new()
        .allow_origin(allowed_origins)
        .allow_methods([
            axum::http::Method::GET,
            axum::http::Method::POST,
            axum::http::Method::PUT,
            axum::http::Method::PATCH,
            axum::http::Method::DELETE,
            axum::http::Method::OPTIONS,
        ])
        .allow_headers([
            CONTENT_TYPE,
            axum::http::header::AUTHORIZATION,
            axum::http::header::ACCEPT,
            axum::http::header::COOKIE,
        ])
        .allow_credentials(true);

    // ConnectInfo requis pour extraire l'IP dans le rate limiter par IP (SEC-02)
    let app = Router::new()
        .nest("/api", api_router)
        // FIX upload > 7Mo : Axum par défaut limite le body à 2MB.
        // On monte à 52MB (50MB fichier + overhead multipart).
        // La validation métier (50MB max) reste dans upload.rs.
        .layer(DefaultBodyLimit::max(52 * 1024 * 1024))
        .nest_service("/files", ServeDir::new(&config.uploads_dir))
        // GIFs : volume de données en priorité, fallback sur les GIFs de l'image Docker
        .nest_service("/gifs",
            ServeDir::new(&config.gifs_dir)
                .fallback(ServeDir::new(format!("{}/gifs", config.static_dir)))
        )
        .route("/ca", get(ca::get_ca_cert))
        .route("/ca/help", get(ca::ca_help))
        .fallback_service(static_service)

        // 🛡️ Security headers middleware (HSTS, frame options, etc.) + CSP nonce middleware
                .layer(from_fn(|req: Request<Body>, next: Next| async move {
                    // HSTS check must happen BEFORE consuming req
                    let is_https = req.headers().get("x-forwarded-proto").and_then(|v| v.to_str().ok()) == Some("https");

                    let mut response = next.run(req).await;
                    let headers = response.headers_mut();
                    headers.insert("X-Frame-Options", "DENY".parse().unwrap());
                    headers.insert("X-Content-Type-Options", "nosniff".parse().unwrap());
                    headers.insert("X-XSS-Protection", "1; mode=block".parse().unwrap());
                    headers.insert("Referrer-Policy", "strict-origin-when-cross-origin".parse().unwrap());
                    headers.insert("Permissions-Policy", "camera=(self), microphone=(self), geolocation=(), payment=()".parse().unwrap());
                    // HSTS only on HTTPS (nginx terminates TLS and forwards x-forwarded-proto: https)
                    if is_https {
                        headers.insert("Strict-Transport-Security", "max-age=31536000; includeSubDomains".parse().unwrap());
                    }
                    response
                }))
                .layer(from_fn(my_middleware::csp::csp_nonce_middleware))
        // Cache-Control SCOPÉ — le bug était un `SetResponseHeaderLayer::overriding`
        // global `public, max-age=3600` posé sur le routeur entier, donc sur TOUTES
        // les réponses JSON /api/*. Sans ETag/Last-Modified côté API, le navigateur
        // servait des réponses périmées 1 h → le polling 5 s de chessStore.refreshGame()
        // écrivait l'état initial sur le plateau (fix 544de8e1 rendu inefficace) et les
        // sondages fermés réapparaissaient ouverts après reload.
        //
        //  /api/*            → no-store            (données vécues : chess, polls, msgs)
        //  /_app/* /files/* /gifs/* → max-age=3600 (assets réels)
        //  sinon (HTML, /ca) → no-store
        // `if_not_present` préserve les en-têtes déjà fixés par le handler :
        // /api/avatar/* garde son propre "public, max-age=31536000".
        // Les réponses d'erreur (4xx/5xx) sont jamais mises en cache.
        .layer(from_fn(scoped_cache_control))
        .layer(CompressionLayer::new())
        .layer(cors_layer)
        .with_state(shared_state)
        .into_make_service_with_connect_info::<SocketAddr>();

// --- `avatar_proxy` is implemented in src/avatar.rs (local, offline-safe) ---
// ---

    let addr = SocketAddr::from(([0, 0, 0, 0], config.port));

    tracing::info!("═══════════════════════════════════════════════════════════");
    tracing::info!("║  🎉 NOOK - SERVEUR PRÊT À RECEVOIR DES REQUÊTES           ║");
    tracing::info!("═══════════════════════════════════════════════════════════");
    tracing::info!(
        address = %addr,
        port = config.port,
        "Serveur HTTP en écoute sur 0.0.0.0 (toutes les interfaces)"
    );

    eprintln!(
        "[🚀] Nook démarré sur http://0.0.0.0:{} (axum 0.8 + rand 0.9)",
        config.port
    );

    let listener = tokio::net::TcpListener::bind(&addr).await?;

    let startup_duration = start_time.elapsed();
    tracing::info!(
        startup_time_ms = startup_duration.as_millis(),
        "Temps de démarrage total"
    );

    axum::serve(listener, app).await?;

    Ok(())
}

#[cfg(test)]
mod cache_control_tests {
    //! Vérifient que le middleware `scoped_cache_control` fixe Cache-Control comme
    //! prévu. `Router::oneshot` exécute le handler puis remonte la réponse à
    //! travers le middleware — l'équivalent local de `curl -I`. Ces tests
    //! couvrent exactement ce que `probe-cache.cjs` / `validate-final2.cjs`
    //! valident en E2E (chess & polls no-store → données fraîches après reload).
    use super::*;
    use axum::http::{header::CACHE_CONTROL, StatusCode};
    use tower::ServiceExt; // .oneshot()

    // Handlers de test : le corps importe peu, seul le chemin et le status
    // (et, pour l'avatar, le Cache-Control fixé par le handler) comptent.
    async fn json_handler() -> impl IntoResponse {
        StatusCode::OK
    }
    async fn html_handler() -> impl IntoResponse {
        axum::response::Html("<!doctype html><html><body>nook</body></html>")
    }

    fn cc(resp: &axum::response::Response) -> Option<String> {
        resp.headers()
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    }

    /// Routeur miroir : routes `/api/*` publiques + handler avatar RÉEL (qui fixe
    /// lui-même `max-age=31536000`), le tout enveloppé par le vrai middleware de
    /// production `scoped_cache_control` (et rien d'autre — CORS/compression ne
    /// touchent pas Cache-Control, donc isole le résultat).
    fn test_app() -> Router {
        Router::new()
            .route("/api/health", get(|| async { "OK" }))
            .route("/api/chess/{id}", get(json_handler))
            .route("/api/polls/{id}", get(json_handler))
            .route("/api/avatar/{style}/svg", get(crate::avatar::avatar_proxy))
            .route("/_app/immutable/assets/app.css", get(|| async { "body{}" }))
            .route("/files/foo.png", get(|| async { "img" }))
            .route("/", get(html_handler))
            .route("/ca/help", get(|| async { "help" }))
            .layer(from_fn(scoped_cache_control))
    }

    #[tokio::test]
    async fn api_health_is_no_store() {
        let resp = test_app()
            .oneshot(Request::builder().uri("/api/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(cc(&resp).as_deref(), Some("no-store"));
    }

    #[tokio::test]
    async fn api_chess_is_no_store() {
        let resp = test_app()
            .oneshot(
                Request::builder()
                    .uri("/api/chess/abc123")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cc(&resp).as_deref(), Some("no-store"));
    }

    #[tokio::test]
    async fn api_polls_is_no_store() {
        let resp = test_app()
            .oneshot(
                Request::builder().uri("/api/polls/1").body(Body::empty()).unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cc(&resp).as_deref(), Some("no-store"));
    }

    // Ancien bug : le layer global `max-age=3600` était appliqué aux 404 d'API →
    // le navigateur mettait 1h de cache sur les erreurs. Vérifié non-caché.
    #[tokio::test]
    async fn api_error_is_not_cached() {
        let resp = test_app()
            .oneshot(
                Request::builder().uri("/api/bogus").body(Body::empty()).unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        assert_eq!(cc(&resp).as_deref(), Some("no-store"));
    }

    #[tokio::test]
    async fn html_shell_is_no_store() {
        let resp = test_app()
            .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(cc(&resp).as_deref(), Some("no-store"));
    }

    #[tokio::test]
    async fn ca_is_no_store() {
        let resp = test_app()
            .oneshot(Request::builder().uri("/ca/help").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(cc(&resp).as_deref(), Some("no-store"));
    }

    #[tokio::test]
    async fn static_app_asset_gets_one_hour_cache() {
        let resp = test_app()
            .oneshot(
                Request::builder()
                    .uri("/_app/immutable/assets/app.css")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(cc(&resp).as_deref(), Some("public, max-age=3600"));
    }

    #[tokio::test]
    async fn files_asset_gets_one_hour_cache() {
        let resp = test_app()
            .oneshot(
                Request::builder().uri("/files/foo.png").body(Body::empty()).unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cc(&resp).as_deref(), Some("public, max-age=3600"));
    }

    /// Le handler avatar fixe lui-même `max-age=31536000` : le middleware ne
    /// doit PAS l'écraser. C'était le bug observé sur 192.168.1.192:6300 (l'avatar
    /// perdait sa cache de 1 an sous `max-age=3600`). Vérifié avec le vrai
    /// `avatar_proxy` et un SVG valide.
    #[tokio::test]
    async fn avatar_own_cache_header_is_preserved() {
        let resp = test_app()
            .oneshot(
                Request::builder()
                    .uri("/api/avatar/adventurer/svg?seed=test&size=32")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers().get("content-type").unwrap().to_str().unwrap(),
            "image/svg+xml"
        );
        assert_eq!(cc(&resp).as_deref(), Some("public, max-age=31536000"));
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        assert!(
            String::from_utf8(bytes.to_vec()).unwrap().starts_with("<svg"),
            "corps attendu : un document SVG"
        );
    }
}