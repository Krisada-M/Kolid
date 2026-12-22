pub async fn purge(pool: &PgPool) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM sessions WHERE expires_at < now()").execute(pool).await?;
    sqlx::query("DELETE FROM tokens WHERE expires_at < now()").execute(pool).await?;
    Ok(())
}
