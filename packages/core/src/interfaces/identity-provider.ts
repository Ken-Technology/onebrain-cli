/** The OIDC issuer users sign in with. */
export interface IdentityProvider {
  /**
   * Throws on a bad token. `client`: the client the issuer gave the token to (its `azp`, else its
   * `client_id` claim), which tells the web app's tokens from every other client's. `issuedAt`:
   * its `iat` claim, in seconds since 1970, when it has one.
   */
  verify(token: string): Promise<{ subject: string; client?: string; issuedAt?: number }>;
  userinfo(token: string): Promise<{ email: string; emailVerified: boolean; name: string | null }>;
  metadata(): { issuer: string };
  /**
   * The issuer's own authorization-server metadata (RFC 8414, else its OpenID configuration), as
   * the issuer publishes it. Throws when the issuer does not answer with a document for itself.
   */
  authorizationServer(): Promise<Record<string, unknown>>;
}
