import { createHash, createPublicKey, KeyObject, verify } from "node:crypto";
import { readFileSync } from "node:fs";

export class PackageSignaturePolicy {
  private readonly publicKey?: KeyObject;
  private readonly fingerprint?: string;
  private readonly required = process.env.REQUIRE_SIGNED_CODEPUSH_RELEASES === "true";

  constructor() {
    const keyFile = process.env.CODEPUSH_PACKAGE_PUBLIC_KEY_FILE;
    if (!keyFile) {
      if (this.required) throw new Error("A CodePush public key is required when package signature enforcement is enabled.");
      return;
    }
    this.publicKey = createPublicKey(readFileSync(keyFile));
    if (this.publicKey.asymmetricKeyType !== "rsa" || this.publicKey.asymmetricKeyDetails.modulusLength < 2048) {
      throw new Error("The CodePush public key must be RSA with at least 2048 bits.");
    }
    this.fingerprint = createHash("sha256").update(this.publicKey.export({ type: "spki", format: "der" })).digest("hex");
  }

  get checksSignatures(): boolean {
    return Boolean(this.publicKey);
  }

  verifyUpload(signature: string | undefined, contentHash: string): string | undefined {
    if (!this.publicKey || (signature === undefined && !this.required)) return undefined;

    try {
      if (!signature) throw new Error();
      const [header, payload, signedBytes] = signature.trim().split(".");
      if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(signature.trim())) throw new Error();

      const jwtHeader = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      if (
        jwtHeader.alg === "RS256" && claims.claimVersion === "1.0.0" && claims.contentHash === contentHash &&
        verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), this.publicKey, Buffer.from(signedBytes, "base64url"))
      ) return this.fingerprint;
    } catch {
      // Missing or malformed signatures get the same response as invalid signatures.
    }

    throw new InvalidPackageSignatureError();
  }

  requireVerifiedRelease(fingerprint: string | undefined): void {
    if (this.required && fingerprint !== this.fingerprint) throw new InvalidPackageSignatureError();
  }
}

export class InvalidPackageSignatureError extends Error {
  constructor() {
    super("The release package must have a valid CodePush signature for the configured signing key.");
  }
}
