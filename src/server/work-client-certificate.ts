/**
 * Validates the client certificate identity supplied by the trusted proxy.
 * Nginx validates TLS, validity, usage, and chain; this function additionally verifies the
 * direct signature by the official intermediate and restricts Work to the published DNS SAN.
 */
import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";

/** Exact DNS SAN required by the ChatGPT MCP client. */
export const openAiMcpClientDnsName = "mtls.prod.connectors.openai.com";
/** Defensive limit for the URL-escaped certificate received over HTTP. */
const maximumEscapedCertificateLength = 12 * 1024;
/** SHA-256 fingerprint of the official intermediate CA, not the leaf certificate. */
const officialIntermediateFingerprint = "DA:3D:8E:2E:32:EE:49:81:EA:11:52:C1:45:6F:86:6C:86:3D:BD:E2:FB:F4:F8:EB:A8:85:0D:F7:4B:65:68:16";
/** Accepts one PEM block and prevents OpenSSL from ignoring trailing data. */
const pemCertificatePattern = /^-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END CERTIFICATE-----\r?\n?$/;
/** Canonical Base64 with optional padding only in the final group. */
const base64CertificatePattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Headers Nginx overwrites with the TLS result and leaf certificate. */
export interface WorkClientCertificateHeaders {
  /** `$ssl_client_verify` result; only `SUCCESS` verifies TLS. */
  verification: IncomingHttpHeaders["x-openai-client-verify"];
  /** URL-escaped leaf certificate from `$ssl_client_escaped_cert`. */
  certificate: IncomingHttpHeaders["x-openai-client-cert"];
}

/** Official intermediate CA loaded and validated before opening listeners. */
export type OpenAiMcpClientIssuer = X509Certificate;

/**
 * Loads the official intermediate CA from one PEM and fails closed.
 * Checks its public identity, CA status, and validity before starting the
 * listener; Nginx's bundle continues to validate the full chain.
 * @param path Operational path to the public intermediate CA certificate.
 * @returns Verified intermediate CA for checking the leaf issuer and signature.
 * @throws If the file, PEM, CA, identity, or validity is invalid.
 */
export async function loadOpenAiMcpClientIssuer(path: string): Promise<OpenAiMcpClientIssuer> {
  if (!path) throw new Error("OpenAI mTLS intermediate CA configuration is required.");
  try {
    const pem = await readFile(path, "utf8");
    const match = pemCertificatePattern.exec(pem);
    if (!match) throw new Error("Invalid certificate PEM.");
    const base64 = match[1].replace(/\r?\n/g, "");
    if (!base64CertificatePattern.test(base64)) throw new Error("Invalid certificate encoding.");
    const issuer = new X509Certificate(pem);
    const now = Date.now();
    if (!issuer.ca || issuer.fingerprint256 !== officialIntermediateFingerprint
      || Date.parse(issuer.validFrom) > now || Date.parse(issuer.validTo) <= now) {
      throw new Error("Unexpected intermediate CA.");
    }
    return issuer;
  } catch {
    throw new Error("OpenAI mTLS intermediate CA is missing, invalid, or expired.");
  }
}

/**
 * Checks the leaf certificate already validated by Nginx for the Work route.
 * Rejects header lists, invalid encoding, additional PEM blocks, errors
 * X.509, an unauthorized issuer, CN, and matches without an exact DNS SAN.
 * @param headers Internal headers overwritten by the trusted proxy.
 * @returns `true` only when Nginx verified TLS and the leaf is directly signed
 * by the official intermediate and the DNS SAN matches exactly.
 */
export function hasOpenAiMcpClientIdentity(
  headers: WorkClientCertificateHeaders,
  trustedIssuer?: OpenAiMcpClientIssuer,
): boolean {
  if (headers.verification !== "SUCCESS" || typeof headers.certificate !== "string"
    || headers.certificate.length === 0 || headers.certificate.length > maximumEscapedCertificateLength
    || !trustedIssuer) {
    return false;
  }

  try {
    const pem = decodeURIComponent(headers.certificate);
    const match = pemCertificatePattern.exec(pem);
    if (!match) return false;
    const base64 = match[1].replace(/\r?\n/g, "");
    if (!base64CertificatePattern.test(base64)) return false;

    const certificate = new X509Certificate(pem);
    if (!certificate.checkIssued(trustedIssuer) || !certificate.verify(trustedIssuer.publicKey)) return false;
    const matchedName = certificate.checkHost(openAiMcpClientDnsName, {
      subject: "never",
      wildcards: false,
      partialWildcards: false,
      multiLabelWildcards: false,
      singleLabelSubdomains: false,
    });
    return matchedName === openAiMcpClientDnsName;
  } catch {
    return false;
  }
}
