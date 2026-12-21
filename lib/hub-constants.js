// Реестр Lokma Hub для сайта Pipls. Из окружения и браузера не берётся.
export const ISSUER = "https://lokma-hub.vercel.app";
export const CLIENT_ID = "pipls";
export const REDIRECT_URI = "https://pipls-web.vercel.app/api/hub/callback";
export const AUTHORIZE_URL = `${ISSUER}/oidc/authorize`;
export const TOKEN_URL = `${ISSUER}/oidc/token`;
export const STATUS_URL = `${ISSUER}/api/hub/session/status`;
export const MAX_SESSION_SECONDS = 8 * 3600;
export const EXCHANGE_TIMEOUT_MS = 8000;
