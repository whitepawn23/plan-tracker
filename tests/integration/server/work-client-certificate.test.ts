/**
 * Las CAs y hojas DER son sintéticas, con claves privadas descartadas. Modelan
 * dos intermedias hermanas firmadas por una raíz de prueba para proteger la
 * exigencia de emisor directo; no sustituyen las pruebas TLS operativas Nginx.
 */
import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startHttpServer } from "../../../src/server/http.js";
import { hasOpenAiMcpClientIdentity, loadOpenAiMcpClientIssuer } from "../../../src/server/work-client-certificate.js";

const fixtureRoot = join(process.cwd(), "tests", "fixtures", "mtls");
const syntheticIssuer = new X509Certificate(await readFile(join(fixtureRoot, "synthetic-openai-intermediate.der")));
const postHeaders = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

/** Convierte un certificado DER sintético en la representación PEM usada por Nginx. */
async function encodedCertificate(name: string) {
  const base64 = (await readFile(join(fixtureRoot, name))).toString("base64");
  const lines = base64.match(/.{1,64}/g)?.join("\n");
  assert.ok(lines);
  return encodeURIComponent(`-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`);
}

/** Cabeceras de prueba equivalentes a las sobrescritas por el virtual host Nginx. */
async function trustedProxyHeaders(fixture = "valid-dns.der") {
  return {
    "X-OpenAI-Client-Verify": "SUCCESS",
    "X-OpenAI-Client-Cert": await encodedCertificate(fixture),
  };
}

/** Construye una solicitud MCP mínima sin crear ni modificar datos. */
function toolsListRequest(url: URL, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { ...postHeaders, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

test("accepts only the exact DNS SAN and verified Nginx result", async () => {
  const valid = await encodedCertificate("valid-dns.der");
  assert.equal(hasOpenAiMcpClientIdentity({ verification: "SUCCESS", certificate: valid }, syntheticIssuer), true);

  for (const fixture of [
    "no-san-matching-cn.der",
    "email-san-matching-cn.der",
    "wrong-dns.der",
    "partial-dns.der",
    "wildcard-dns.der",
  ]) {
    assert.equal(hasOpenAiMcpClientIdentity({ verification: "SUCCESS", certificate: await encodedCertificate(fixture) }, syntheticIssuer), false, fixture);
  }
  assert.equal(hasOpenAiMcpClientIdentity({ verification: "FAILED", certificate: valid }, syntheticIssuer), false);
  assert.equal(hasOpenAiMcpClientIdentity({ verification: "NONE", certificate: valid }, syntheticIssuer), false);
  assert.equal(hasOpenAiMcpClientIdentity({ verification: "SUCCESS", certificate: undefined }, syntheticIssuer), false);
  assert.equal(hasOpenAiMcpClientIdentity({ verification: "SUCCESS", certificate: "%ZZ" }, syntheticIssuer), false);
  assert.equal(hasOpenAiMcpClientIdentity({ verification: "SUCCESS", certificate: encodeURIComponent("not a certificate") }, syntheticIssuer), false);
  assert.equal(hasOpenAiMcpClientIdentity({ verification: "SUCCESS", certificate: `${valid}%00` }, syntheticIssuer), false);
  assert.equal(hasOpenAiMcpClientIdentity({ verification: "SUCCESS", certificate: [valid] }, syntheticIssuer), false);
});

test("rejects an exact-SAN leaf issued by another intermediate under the same synthetic root", async () => {
  const leaf = new X509Certificate(await readFile(join(fixtureRoot, "other-intermediate-valid-dns.der")));
  const otherIssuer = new X509Certificate(await readFile(join(fixtureRoot, "synthetic-other-intermediate.der")));
  const sameRoot = new X509Certificate(await readFile(join(fixtureRoot, "synthetic-root.der")));
  assert.equal(leaf.checkIssued(otherIssuer), true);
  assert.equal(leaf.verify(otherIssuer.publicKey), true);
  assert.equal(otherIssuer.checkIssued(sameRoot), true);
  assert.equal(otherIssuer.verify(sameRoot.publicKey), true);
  assert.equal(hasOpenAiMcpClientIdentity({
    verification: "SUCCESS",
    certificate: await encodedCertificate("other-intermediate-valid-dns.der"),
  }, syntheticIssuer), false);
});

test("fails closed when the configured intermediate is absent or not the official public CA", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-mtls-ca-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(loadOpenAiMcpClientIssuer(join(directory, "missing.pem")));
  const pem = (await readFile(join(fixtureRoot, "synthetic-openai-intermediate.der"))).toString("base64");
  const pemLines = pem.match(/.{1,64}/g)?.join("\n");
  assert.ok(pemLines);
  const configuredCa = join(directory, "synthetic.pem");
  await writeFile(configuredCa, `-----BEGIN CERTIFICATE-----\n${pemLines}\n-----END CERTIFICATE-----\n`);
  await assert.rejects(loadOpenAiMcpClientIssuer(configuredCa));
  await assert.rejects(startHttpServer("", { workPort: 0, workClientCertificateProxy: true }));
});

test("rejects unauthenticated Work before MCP parsing while preserving opt-out and Codex", async (t) => {
  const server = await startHttpServer("", {
    workPort: 0, codexPort: 0, workClientCertificateProxy: true, workClientCertificateIssuer: syntheticIssuer,
  });
  t.after(() => server.close());

  const denied = await fetch(server.workUrl, {
    method: "POST",
    headers: { ...postHeaders, "X-OpenAI-Client-Verify": "SUCCESS" },
    body: "{",
  });
  assert.equal(denied.status, 403);
  await denied.text();

  const admitted = await toolsListRequest(server.workUrl, await trustedProxyHeaders());
  assert.equal(admitted.status, 200);
  assert.match(await admitted.text(), /"name":"plan_create"/);

  const invalid = await toolsListRequest(server.workUrl, await trustedProxyHeaders("wildcard-dns.der"));
  assert.equal(invalid.status, 403);
  await invalid.text();

  const codex = await toolsListRequest(server.codexUrl!);
  assert.equal(codex.status, 200);
  assert.match(await codex.text(), /"name":"plan_create"/);
});

test("keeps ordinary Work transport unchanged when proxy mTLS mode is disabled", async (t) => {
  const server = await startHttpServer("", { workPort: 0 });
  t.after(() => server.close());
  const response = await toolsListRequest(server.workUrl);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"name":"plan_create"/);
});
