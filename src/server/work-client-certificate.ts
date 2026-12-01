/**
 * Valida la identidad del certificado cliente que entrega el proxy confiable.
 * Nginx valida TLS, vigencia, uso y cadena; esta función verifica además la
 * firma directa de la intermedia oficial y limita Work al SAN DNS publicado.
 */
import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";

/** SAN DNS exacto exigido por el cliente MCP de ChatGPT. */
export const openAiMcpClientDnsName = "mtls.prod.connectors.openai.com";
/** Límite defensivo para el certificado URL-escaped recibido por HTTP. */
const maximumEscapedCertificateLength = 12 * 1024;
/** Huella SHA-256 de la CA intermedia oficial, no del certificado hoja. */
const officialIntermediateFingerprint = "DA:3D:8E:2E:32:EE:49:81:EA:11:52:C1:45:6F:86:6C:86:3D:BD:E2:FB:F4:F8:EB:A8:85:0D:F7:4B:65:68:16";
/** Acepta un único bloque PEM y evita que OpenSSL ignore datos anexos. */
const pemCertificatePattern = /^-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END CERTIFICATE-----\r?\n?$/;
/** Base64 canónico con padding opcional únicamente en el último grupo. */
const base64CertificatePattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Cabeceras que Nginx sobrescribe con el resultado TLS y certificado hoja. */
export interface WorkClientCertificateHeaders {
  /** Resultado de `$ssl_client_verify`; solo `SUCCESS` acredita la verificación TLS. */
  verification: IncomingHttpHeaders["x-openai-client-verify"];
  /** Certificado hoja URL-escaped de `$ssl_client_escaped_cert`. */
  certificate: IncomingHttpHeaders["x-openai-client-cert"];
}

/** CA intermedia oficial cargada y validada antes de abrir listeners. */
export type OpenAiMcpClientIssuer = X509Certificate;

/**
 * Carga la CA intermedia oficial desde un PEM único y falla de forma cerrada.
 * Comprueba su identidad pública, condición CA y vigencia antes de iniciar el
 * listener; el bundle de Nginx continúa validando la cadena completa.
 * @param path Ruta operativa del certificado público de la CA intermedia.
 * @returns CA intermedia verificada para contrastar emisor y firma de la hoja.
 * @throws Si el archivo, PEM, CA, identidad o vigencia no son válidos.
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
 * Comprueba el certificado hoja ya validado por Nginx para la ruta Work.
 * Rechaza listas de cabeceras, codificación inválida, PEM adicional, errores
 * X.509, emisor no autorizado, CN y coincidencias sin SAN DNS exacto.
 * @param headers Cabeceras internas sobrescritas por el proxy de confianza.
 * @returns `true` solo cuando Nginx verificó TLS, la hoja tiene firma directa
 * de la intermedia oficial y el SAN DNS coincide exactamente.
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
