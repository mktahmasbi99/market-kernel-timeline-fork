import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';

export interface Identity {
  subject: string;
  email: string;
  issuer: string;
  audience: string;
  expiresAt: number;
}

export interface Authenticator {
  authenticate(headers: Headers): Promise<Identity | null>;
}

export class CloudflareAccessAuthenticator implements Authenticator {
  readonly #jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(
    readonly issuer: string,
    readonly audience: string,
    readonly allowedEmail: string,
  ) {
    const parsed = new URL(issuer);
    if (parsed.protocol !== 'https:' || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      throw new Error('ACCESS_ISSUER must be an HTTPS Cloudflare Access team origin.');
    }
    if (!audience || !allowedEmail) throw new Error('Access audience and allowed email are required.');
    this.#jwks = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', parsed));
  }

  async authenticate(headers: Headers): Promise<Identity | null> {
    const token = headers.get('cf-access-jwt-assertion');
    if (!token || token.length > 16_384) return null;
    try {
      const { payload } = await jwtVerify(token, this.#jwks, {
        issuer: this.issuer,
        audience: this.audience,
        algorithms: ['RS256'],
        requiredClaims: ['iss', 'aud', 'exp'],
      });
      return identityFrom(payload, this.issuer, this.audience, this.allowedEmail);
    } catch {
      return null;
    }
  }
}

function identityFrom(payload: JWTPayload, issuer: string, audience: string, allowedEmail: string): Identity | null {
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  const subject = typeof payload.sub === 'string' && payload.sub ? payload.sub : email;
  const expiresAt = payload.exp;
  if (!email || email !== allowedEmail.trim().toLowerCase() || typeof expiresAt !== 'number') return null;
  return { subject, email, issuer, audience, expiresAt };
}

export function createAuthenticator(env: NodeJS.ProcessEnv = process.env): Authenticator | null {
  const issuer = env.ACCESS_ISSUER;
  const audience = env.ACCESS_AUDIENCE;
  const allowedEmail = env.ACCESS_ALLOWED_EMAIL;
  if (!issuer && !audience && !allowedEmail) return null;
  if (!issuer || !audience || !allowedEmail) throw new Error('ACCESS_ISSUER, ACCESS_AUDIENCE and ACCESS_ALLOWED_EMAIL must be configured together.');
  return new CloudflareAccessAuthenticator(issuer, audience, allowedEmail);
}
