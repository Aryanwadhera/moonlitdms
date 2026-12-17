// Throwaway keys generated at test time. Nothing here is a real secret.
const b64 = (n: number) => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(n))));

process.env.DMS_FIELDS_KEY = b64(32);
process.env.DMS_FILES_KEY = b64(32);
process.env.DMS_ICCID_HMAC_KEY = b64(32);
process.env.DMS_TICKET_SECRET = b64(32);
process.env.DMS_KEY_VERSION = "1";
process.env.MYMOONLIT_ORIGIN = "https://my.moonlit.test";
process.env.CONVEX_SITE_URL = "https://dms.test";
process.env.MDM_PROVIDER = "fake";
process.env.DMS_APIKEY_HMAC_KEY = b64(32);
