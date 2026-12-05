export interface Env {
  DB: D1Database;
  FIREBASE_PROJECT_ID: string;
  FIREBASE_API_KEY: string;
  FIREBASE_AUTH_DOMAIN: string;
  ADMIN_EMAILS: string;
  /** Local development only: accept a typed email instead of a Firebase login. */
  DEV_AUTH?: string;
  /** Address of the site, for links in emails. */
  SITE_URL?: string;
  /** Email notices. SMTP_USER and SMTP_PASSWORD are Worker secrets; the rest default to Gmail. */
  SMTP_USER?: string;
  SMTP_PASSWORD?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  /** 'off' only for a local test server without TLS. */
  SMTP_SECURE?: string;
  MAIL_FROM_NAME?: string;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
