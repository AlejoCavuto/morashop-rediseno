/**
 * Salida a la API de Tiendanube con IP fija.
 *
 * Tiendanube pide que cada app registre las IPs desde las que llama a su API y
 * bloquea las demás (Partners > app > Configuración > IPs permitidas). Vercel no
 * tiene IP de salida fija, así que las llamadas pasan por `salida-tiendanube`: un
 * Cloud Run del sistema de Morashop (proyecto GCP sistema-morashop-v2) que sale
 * por la IP reservada 34.171.177.27 a través de una Cloud NAT.
 *
 * Cómo se le habla: `${TN_SALIDA_URL}/api.tiendanube.com/v1/...` reenvía tal cual a
 * `https://api.tiendanube.com/v1/...`. Cloud Run exige un ID token de Google de una
 * cuenta con run.invoker sobre el servicio; va en `X-Serverless-Authorization` y la
 * salida lo saca antes de reenviar. Así `Authentication` (v1) o `Authorization`
 * (2025-03) de Tiendanube viajan tal cual. Lo armó kgimagen; su documentación está
 * en docs/claude/salida-tiendanube.md del repo del sistema.
 *
 * Es la misma lógica que lib/tiendanube-salida.ts de Morashop Boost, en JS.
 *
 * Configuración (si falta cualquiera de las dos, todo sale directo como siempre):
 *   TN_SALIDA_URL         https://salida-tiendanube-112835268620.us-central1.run.app
 *                         (también es la audiencia del token: tiene que ser esta).
 *   TN_SALIDA_CREDENCIAL  JSON de la clave de la cuenta de servicio, crudo o en base64.
 *
 * Mientras el bloqueo de Tiendanube esté apagado, si la salida no anda se llama
 * directo para no cortar nada. Una escritura solo se repite directo cuando es
 * seguro que no llegó a Tiendanube (Google la rechazó o no se pudo conectar).
 */
import { createSign } from 'node:crypto';

const DESTINOS = new Set(['api.tiendanube.com', 'api.nuvemshop.com.br']);
/** Más que esto por la salida conviene mirarlo en el log. */
const LENTO_MS = 5_000;

/** @type {{ url: string, credencial: { client_email: string, private_key: string, private_key_id?: string } } | null | undefined} */
let configuracion;

function leerConfiguracion() {
  if (configuracion !== undefined) return configuracion;
  const url = process.env.TN_SALIDA_URL?.trim().replace(/\/+$/, '');
  const crudo = process.env.TN_SALIDA_CREDENCIAL?.trim();
  configuracion = null;
  if (!url || !crudo) return configuracion;
  try {
    const texto = crudo.startsWith('{') ? crudo : Buffer.from(crudo, 'base64').toString('utf8');
    const credencial = JSON.parse(texto);
    if (!credencial.client_email || !credencial.private_key) throw new Error('faltan client_email o private_key');
    configuracion = { url, credencial };
  } catch (err) {
    console.error(`[salida-tn] TN_SALIDA_CREDENCIAL no se pudo leer: ${err.message}`);
  }
  return configuracion;
}

/* ----------------------------- ID token de Google ---------------------------- */

/** @type {{ valor: string, venceMs: number } | null} */
let tokenGuardado = null;
/** @type {Promise<string> | null} */
let tokenEnCamino = null;
/** Tras un fallo al pedir el token no se reintenta por un minuto: cada pedido esperaría 10 s. */
let sinTokenHasta = 0;

async function tokenDeGoogle(cfg) {
  if (tokenGuardado && tokenGuardado.venceMs - Date.now() > 5 * 60_000) return tokenGuardado.valor;
  if (Date.now() < sinTokenHasta) throw new Error('falló hace menos de un minuto');
  tokenEnCamino ??= pedirToken(cfg)
    .catch((err) => {
      sinTokenHasta = Date.now() + 60_000;
      throw err;
    })
    .finally(() => {
      tokenEnCamino = null;
    });
  return tokenEnCamino;
}

/** Firma un JWT con la clave de la cuenta y lo canjea por un ID token para la salida. */
async function pedirToken({ url, credencial }) {
  const ahora = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const cabecera = { alg: 'RS256', typ: 'JWT', ...(credencial.private_key_id ? { kid: credencial.private_key_id } : {}) };
  const cuerpo = {
    iss: credencial.client_email,
    sub: credencial.client_email,
    aud: 'https://oauth2.googleapis.com/token',
    iat: ahora,
    exp: ahora + 3600,
    target_audience: url,
  };
  const sinFirma = `${b64(cabecera)}.${b64(cuerpo)}`;
  const firma = createSign('RSA-SHA256').update(sinFirma).sign(credencial.private_key, 'base64url');

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${sinFirma}.${firma}`,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const datos = await res.json().catch(() => ({}));
  if (!res.ok || !datos.id_token) throw new Error(`Google no dio el token: ${res.status} ${datos.error ?? ''}`.trim());

  let venceMs = (ahora + 3600) * 1000;
  try {
    const exp = Number(JSON.parse(Buffer.from(datos.id_token.split('.')[1], 'base64url').toString('utf8')).exp);
    if (Number.isFinite(exp)) venceMs = exp * 1000;
  } catch {
    // Si no se puede leer el vencimiento, vale la hora que pedimos.
  }
  tokenGuardado = { valor: datos.id_token, venceMs };
  return datos.id_token;
}

/* --------------------------------- Pedidos --------------------------------- */

/**
 * La salida marca cada respuesta con `x-salida-tiendanube`: "1" = es la de
 * Tiendanube, "propia" = la contestó la salida (502/504). Sin marca contestó Google
 * (401/403/429/503) y el pedido no se reenvió. Por si algún día falta la marca, las
 * cabeceras propias de Tiendanube sirven de respaldo.
 */
function vinoDeTiendanube(res) {
  const marca = res.headers.get('x-salida-tiendanube');
  if (marca) return marca === '1';
  return ['x-api-version', 'x-ip-allowlist', 'x-trace-id', 'cf-ray'].some((h) => res.headers.has(h));
}

/** Errores en los que el pedido no llegó a salir hacia la salida. */
function noLlegoAConectar(err) {
  const codigo = err?.cause?.code ?? err?.code;
  return ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(codigo ?? '');
}

/** La salida respondió que no pudo ni conectar con Tiendanube: el pedido no llegó. */
async function salidaNoConecto(res) {
  if (res.status !== 502) return false;
  const cuerpo = await res.clone().json().catch(() => null);
  return cuerpo?.error === 'SALIDA_TIENDANUBE' && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(cuerpo.codigo ?? '');
}

/** Deja en el log de Vercel lo que Tiendanube haría con la IP, cuando no es "allowed". */
function anotar(res, metodo, destino, via, ms) {
  const decision = res.headers.get('x-ip-allowlist');
  if (decision && decision !== 'allowed') {
    const ip = res.headers.get('x-ip-allowlist-client-ip') ?? '?';
    console.warn(`[salida-tn] ${decision} ip=${ip} via=${via} ${metodo} ${destino.pathname}`);
  }
  if (via === 'salida' && ms > LENTO_MS) {
    console.warn(`[salida-tn] lenta ${ms} ms ${metodo} ${destino.pathname}`);
  }
}

function avisar(motivo, metodo, destino) {
  console.warn(`[salida-tn] directo (${motivo}) ${metodo} ${destino.pathname}`);
}

/**
 * Igual que `fetch`, pero para la API de Tiendanube: sale por la IP fija cuando
 * está configurada. Cualquier otra URL va directo.
 * @param {string} url
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
export async function tnApiFetch(url, init = {}) {
  const cfg = leerConfiguracion();
  const destino = new URL(url);
  const metodo = (init.method ?? 'GET').toUpperCase();

  const directo = async (motivo) => {
    if (motivo) avisar(motivo, metodo, destino);
    const res = await fetch(url, init);
    if (cfg) anotar(res, metodo, destino, 'directo', 0);
    return res;
  };

  if (!cfg || !DESTINOS.has(destino.hostname)) return fetch(url, init);

  const esLectura = metodo === 'GET' || metodo === 'HEAD';

  let token;
  try {
    token = await tokenDeGoogle(cfg);
  } catch (err) {
    return directo(`sin token: ${err.message}`);
  }

  const headers = new Headers(init.headers);
  headers.set('X-Serverless-Authorization', `Bearer ${token}`);
  const inicio = Date.now();

  let res;
  try {
    res = await fetch(`${cfg.url}/${destino.host}${destino.pathname}${destino.search}`, { ...init, headers });
  } catch (err) {
    if (init.signal?.aborted) throw err;
    if (esLectura || noLlegoAConectar(err)) return directo(`salida sin respuesta: ${err.message}`);
    throw err;
  }

  if (vinoDeTiendanube(res)) {
    anotar(res, metodo, destino, 'salida', Date.now() - inicio);
    return res;
  }

  // Respondió Google o la salida, no Tiendanube. 401/403/429 de Google = el pedido
  // no se reenvió, así que repetirlo directo es seguro aun siendo una escritura.
  if (esLectura || [401, 403, 429].includes(res.status) || (await salidaNoConecto(res))) {
    await res.body?.cancel().catch(() => {});
    return directo(`salida respondió ${res.status}`);
  }
  return res;
}
