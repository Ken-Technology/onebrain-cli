/**
 * The shape of a One Brain agent key: KEY_PREFIX, a key id of KEY_ID_LENGTH base62 characters, an
 * underscore, and a secret of KEY_SECRET_LENGTH base62 characters. The server checks a bearer
 * against it and own-keys.ts finds keys in text with it, so the two cannot drift. Never put an
 * example key in a comment or a test: build one at run time.
 */
export const KEY_PREFIX = 'ob_';
export const KEY_ID_LENGTH = 12;
export const KEY_SECRET_LENGTH = 32;

/** What every token of a board's sign-in starts with, then 43 characters of base64url. */
export const BOARD_TOKEN_PREFIX = 'obb_';
