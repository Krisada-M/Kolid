export const activeSessions = (db, user) => db.query('SELECT id FROM sessions WHERE user_id = $1', [user]);
export const activeTokens = (db, user) => db.query('SELECT id FROM tokens WHERE user_id = $1', [user]);
