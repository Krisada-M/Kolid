/** Shown on the admin page: how many logins are active. */
export const activeLogins = (db) => db.query('SELECT count(*) FROM sessions WHERE expires_at > now()');
