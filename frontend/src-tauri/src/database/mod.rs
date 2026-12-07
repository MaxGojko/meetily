pub mod commands;
pub mod manager;
pub mod models;
pub mod repositories;
pub mod setup;

/// In-memory SQLite pool with all migrations applied, for unit tests.
#[cfg(test)]
pub(crate) async fn test_pool() -> sqlx::SqlitePool {
    // One connection that never idles out: every connection to `sqlite::memory:` is its own DB
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .min_connections(1)
        .idle_timeout(None)
        .max_lifetime(None)
        .connect("sqlite::memory:")
        .await
        .expect("in-memory sqlite");
    sqlx::migrate!("./migrations").run(&pool).await.expect("migrations");
    pool
}
