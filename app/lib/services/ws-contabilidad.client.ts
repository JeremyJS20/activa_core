import { IntegrationError } from "@/lib/integracion/errors";
import { nuevaCorrelationId } from "@/lib/integracion/http";
import {
  AsientoPayloadSchema,
  PublicErrorResponseSchema,
  PublicLoteRequestSchema,
  PublicLoteSuccessResponseSchema,
  WsErrorResponseSchema,
  WsSuccessResponseSchema,
  type AsientoPayload,
  type PublicLoteRequest,
} from "@/lib/schemas/integracion";

/**
 * Cliente HTTP del Web Service de Contabilidad.
 *
 * Soporta dos protocolos:
 *  - "activacore": contrato interno / mock (/api/mock/contabilidad/asientos).
 *  - "public-lote": WS público de Contabilidad (/api/v1/public/entradas-contables/lote),
 *    que exige X-Api-Key, sistemaAuxiliarId y movimientos con cuentaContableId entero.
 *
 * No lanza por respuestas HTTP del WS: retorna un `WsDispatchResult` para que el
 * servicio de integración persista el estado y la bitácora. Solo lanza
 * `IntegrationError` por configuración inválida o payload saliente inválido
 * (antes de emitir la petición).
 */

export type WsResultado = "EXITOSO" | "RECHAZADO" | "ERROR_RED" | "TIMEOUT" | "RECONCILIADO";
export type WsProtocol = "activacore" | "public-lote";

export interface WsDispatchResult {
  ok: boolean;
  httpStatus: number | null;
  codigo: string;
  mensaje: string;
  transaccionWsId?: string;
  respuesta?: unknown;
  /** Payload efectivamente serializado sobre el wire (para la bitácora). */
  payloadEnviado?: unknown;
  resultado: WsResultado;
  duracionMs: number;
  /** URL efectiva invocada (sin credenciales), para la bitácora. */
  endpoint: string;
  /** Correlation-id enviado en el header `x-correlation-id`. */
  correlationId: string;
}

export interface WsClientOptions {
  /** Permite inyectar un fetch en pruebas. */
  fetchImpl?: typeof fetch;
  /** Override del timeout (ms); default `WS_CONTABILIDAD_TIMEOUT_MS` o 10 000. */
  timeoutMs?: number;
  /** Override de la URL del WS. */
  url?: string;
  /** Override de la API key (nunca se serializa). */
  apiKey?: string;
  /** Override del header de autenticación (default `Authorization`). */
  authHeader?: string;
  /** Permite fijar el correlation-id en pruebas. */
  correlationId?: string;
  /** Override del protocolo ("activacore" | "public-lote"). */
  protocol?: WsProtocol;
  /** Override de sistemaAuxiliarId para protocolo "public-lote" (default 8 = Activos Fijos). */
  sistemaAuxiliarId?: number;
  /** Override del mapa cuenta auxiliar -> cuentaContableId entero. */
  cuentasMap?: Record<string, number>;
  /** Override del cuentaContableId por defecto para líneas DB. */
  cuentaDebitoId?: number;
  /** Override del cuentaContableId por defecto para líneas CR. */
  cuentaCreditoId?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_SISTEMA_AUXILIAR_ID = 8;

function urlMockPorDefecto(): string | undefined {
  if (process.env.NODE_ENV === "production") return undefined;
  const base = process.env.APP_URL ?? "http://localhost:3000";
  return `${base.replace(/\/$/, "")}/api/mock/contabilidad/asientos`;
}

function resolverUrl(options: WsClientOptions): string {
  const configurada = (options.url ?? process.env.WS_CONTABILIDAD_URL)?.trim();
  const url = configurada && configurada !== "" ? configurada : urlMockPorDefecto();
  if (!url) {
    throw new IntegrationError(
      "WS_CONFIG_ERROR",
      "Falta configurar WS_CONTABILIDAD_URL para el entorno actual."
    );
  }
  if (process.env.NODE_ENV === "production" && !url.startsWith("https://")) {
    throw new IntegrationError(
      "WS_CONFIG_ERROR",
      "En producción el Web Service de Contabilidad debe usar HTTPS."
    );
  }
  return url;
}

function resolverProtocolo(url: string, options: WsClientOptions): WsProtocol {
  const explicito = (options.protocol ?? process.env.WS_CONTABILIDAD_PROTOCOL)?.trim().toLowerCase();
  if (explicito === "public-lote") return "public-lote";
  if (explicito === "activacore") return "activacore";
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, "").toLowerCase();
    if (pathname.endsWith("/entradas-contables/lote")) {
      return "public-lote";
    }
  } catch {
    if (url.toLowerCase().includes("/entradas-contables/lote")) {
      return "public-lote";
    }
  }
  return "activacore";
}

function resolverTimeout(options: WsClientOptions): number {
  const raw = options.timeoutMs ?? Number(process.env.WS_CONTABILIDAD_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isInteger(raw) || raw < MIN_TIMEOUT_MS || raw > MAX_TIMEOUT_MS) {
    throw new IntegrationError(
      "WS_CONFIG_ERROR",
      `WS_CONTABILIDAD_TIMEOUT_MS debe ser un entero entre ${MIN_TIMEOUT_MS} y ${MAX_TIMEOUT_MS} ms.`
    );
  }
  return raw;
}

function resolverAuth(options: WsClientOptions, protocol: WsProtocol): Record<string, string> {
  const apiKey = options.apiKey ?? process.env.WS_CONTABILIDAD_API_KEY;
  if (!apiKey || apiKey.trim() === "") return {};

  const defaultHeader = protocol === "public-lote" ? "X-Api-Key" : "Authorization";
  const header =
    options.authHeader?.trim() ||
    process.env.WS_CONTABILIDAD_AUTH_HEADER?.trim() ||
    defaultHeader;
  const valor = header.toLowerCase() === "authorization" ? `Bearer ${apiKey}` : apiKey;
  return { [header]: valor };
}

function enteroPositivo(valor: unknown): number | undefined {
  if (valor === undefined || valor === null || valor === "") return undefined;
  const num = Number(valor);
  return Number.isInteger(num) && num >= 1 ? num : undefined;
}

function cargarMapaCuentas(options: WsClientOptions): Record<string, number> {
  if (options.cuentasMap) return options.cuentasMap;
  const raw = process.env.WS_CONTABILIDAD_CUENTAS_MAP?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("formato inválido");
    }
    const limpio: Record<string, number> = {};
    for (const [cuenta, id] of Object.entries(parsed as Record<string, unknown>)) {
      const idValido = enteroPositivo(id);
      if (idValido) limpio[cuenta.trim()] = idValido;
    }
    return limpio;
  } catch {
    throw new IntegrationError(
      "WS_CONFIG_ERROR",
      "WS_CONTABILIDAD_CUENTAS_MAP debe ser un objeto JSON válido (ej: {\"6-30-01-0001\":15})."
    );
  }
}

export function traducirAPublicLote(
  payload: AsientoPayload,
  options: WsClientOptions = {}
): PublicLoteRequest {
  const sistemaAuxiliarId = enteroPositivo(
    options.sistemaAuxiliarId ??
      process.env.WS_CONTABILIDAD_SISTEMA_AUXILIAR_ID ??
      DEFAULT_SISTEMA_AUXILIAR_ID
  );
  if (!sistemaAuxiliarId) {
    throw new IntegrationError(
      "WS_CONFIG_ERROR",
      "WS_CONTABILIDAD_SISTEMA_AUXILIAR_ID debe ser un entero positivo (ej: 8 para Activos Fijos)."
    );
  }

  const cuentasMap = cargarMapaCuentas(options);
  const cuentaDbFallback = enteroPositivo(
    options.cuentaDebitoId ?? process.env.WS_CONTABILIDAD_CUENTA_DB_ID
  );
  const cuentaCrFallback = enteroPositivo(
    options.cuentaCreditoId ?? process.env.WS_CONTABILIDAD_CUENTA_CR_ID
  );

  const movimientos = payload.lineas.map((linea) => {
    const cuentaId =
      cuentasMap[linea.cuentaContable] ??
      (linea.tipoMovimiento === "DB" ? cuentaDbFallback : cuentaCrFallback);

    if (!cuentaId) {
      throw new IntegrationError(
        "WS_CONFIG_ERROR",
        `Falta mapear la cuenta ${linea.cuentaContable} (${linea.tipoMovimiento}) a un cuentaContableId del WS de Contabilidad (configure WS_CONTABILIDAD_CUENTAS_MAP o WS_CONTABILIDAD_CUENTA_${linea.tipoMovimiento}_ID).`
      );
    }

    return {
      cuentaContableId: cuentaId,
      tipoMovimiento: linea.tipoMovimiento,
      monto: Number(linea.monto),
      descripcion: `${linea.descripcion} (${linea.cuentaContable})`.slice(0, 200),
    };
  });

  const lote: PublicLoteRequest = {
    sistemaAuxiliarId,
    descripcion: `${payload.numeroAsiento} - ${payload.concepto}`.slice(0, 200),
    fechaAsiento: payload.fechaAsiento,
    movimientos,
  };

  const validacion = PublicLoteRequestSchema.safeParse(lote);
  if (!validacion.success) {
    throw new IntegrationError(
      "VALIDATION_ERROR",
      "El lote traducido no cumple el esquema LoteEntradasPublicasDto del WS de Contabilidad.",
      validacion.error.issues
    );
  }

  return validacion.data;
}

function parseJson(texto: string): { ok: true; value: unknown } | { ok: false } {
  if (!texto.trim()) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(texto) as unknown };
  } catch {
    return { ok: false };
  }
}

function extraerConfirmacion(json: unknown): string | undefined {
  if (!json || typeof json !== "object") return undefined;
  if ("numeroConfirmacion" in json) {
    const valor = (json as { numeroConfirmacion?: unknown }).numeroConfirmacion;
    if (typeof valor === "string" && valor.trim() !== "") return valor;
  }
  if ("numeroAsiento" in json) {
    const valor = (json as { numeroAsiento?: unknown }).numeroAsiento;
    if (typeof valor === "number" && Number.isInteger(valor) && valor > 0) {
      return `WS-${valor}`;
    }
  }
  return undefined;
}

function mensajeDeRespuesta(json: unknown, texto: string, fallback: string): string {
  const parsed = WsErrorResponseSchema.safeParse(json);
  if (parsed.success) {
    return parsed.data.mensaje ?? parsed.data.errores?.[0]?.message ?? fallback;
  }
  const publico = PublicErrorResponseSchema.safeParse(json);
  if (publico.success && (publico.data.mensaje || publico.data.errores?.length)) {
    const detalle = publico.data.errores?.filter(Boolean).join("; ");
    if (publico.data.mensaje && detalle) {
      return `${publico.data.mensaje}: ${detalle}`.slice(0, 500);
    }
    return (publico.data.mensaje ?? detalle ?? fallback).slice(0, 500);
  }
  const limpio = texto.trim();
  return limpio !== "" ? limpio.slice(0, 500) : fallback;
}

function esAbort(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (typeof error === "object" &&
      error !== null &&
      "name" in error &&
      (error as { name?: unknown }).name === "AbortError")
  );
}

export async function dispatchAsiento(
  payload: AsientoPayload,
  options: WsClientOptions = {}
): Promise<WsDispatchResult> {
  const validacion = AsientoPayloadSchema.safeParse(payload);
  if (!validacion.success) {
    throw new IntegrationError(
      "VALIDATION_ERROR",
      "El payload del asiento no cumple el contrato del Web Service.",
      validacion.error.issues
    );
  }

  const url = resolverUrl(options);
  const protocol = resolverProtocolo(url, options);
  const timeoutMs = resolverTimeout(options);
  const wirePayload: unknown =
    protocol === "public-lote"
      ? traducirAPublicLote(validacion.data, options)
      : validacion.data;

  const fetchImpl = options.fetchImpl ?? fetch;
  const correlationId = options.correlationId ?? nuevaCorrelationId();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const inicio = Date.now();

  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-correlation-id": correlationId,
        ...resolverAuth(options, protocol),
      },
      body: JSON.stringify(wirePayload),
      signal: controller.signal,
      cache: "no-store",
    });

    const duracionMs = Date.now() - inicio;
    const texto = await response.text();
    const parsed = parseJson(texto);
    const json = parsed.ok ? parsed.value : null;

    if (response.status === 200 || response.status === 201) {
      if (protocol === "public-lote") {
        const exitosoPublico = PublicLoteSuccessResponseSchema.safeParse(json);
        if (!exitosoPublico.success) {
          return {
            ok: false,
            httpStatus: response.status,
            codigo: "WS_INVALID_RESPONSE",
            mensaje: "La respuesta del Web Service público no cumple el contrato LoteRegistradoDto.",
            respuesta: json ?? texto,
            payloadEnviado: wirePayload,
            resultado: "RECHAZADO",
            duracionMs,
            endpoint: url,
            correlationId,
          };
        }
        return {
          ok: true,
          httpStatus: response.status,
          codigo: String(response.status),
          mensaje: exitosoPublico.data.mensaje || "Asiento registrado en Contabilidad General.",
          transaccionWsId: `WS-${exitosoPublico.data.numeroAsiento}`,
          respuesta: exitosoPublico.data,
          payloadEnviado: wirePayload,
          resultado: "EXITOSO",
          duracionMs,
          endpoint: url,
          correlationId,
        };
      }

      const exitoso = WsSuccessResponseSchema.safeParse(json);
      if (!exitoso.success) {
        return {
          ok: false,
          httpStatus: response.status,
          codigo: "WS_INVALID_RESPONSE",
          mensaje: "La respuesta del Web Service no cumple el contrato esperado.",
          respuesta: json ?? texto,
          payloadEnviado: wirePayload,
          resultado: "RECHAZADO",
          duracionMs,
          endpoint: url,
          correlationId,
        };
      }
      return {
        ok: true,
        httpStatus: response.status,
        codigo: exitoso.data.codigoRespuesta ?? String(response.status),
        mensaje: exitoso.data.mensaje ?? "Asiento registrado en Contabilidad General.",
        transaccionWsId: exitoso.data.numeroConfirmacion,
        respuesta: exitoso.data,
        payloadEnviado: wirePayload,
        resultado: "EXITOSO",
        duracionMs,
        endpoint: url,
        correlationId,
      };
    }

    if (response.status === 409) {
      const confirmacion = extraerConfirmacion(json);
      if (confirmacion) {
        return {
          ok: true,
          httpStatus: 409,
          codigo: "409",
          mensaje: mensajeDeRespuesta(json, texto, "Asiento ya registrado; confirmación reconciliada."),
          transaccionWsId: confirmacion,
          respuesta: json ?? texto,
          payloadEnviado: wirePayload,
          resultado: "RECONCILIADO",
          duracionMs,
          endpoint: url,
          correlationId,
        };
      }
      return {
        ok: false,
        httpStatus: 409,
        codigo: "WS_DUPLICATE_UNCONFIRMED",
        mensaje: mensajeDeRespuesta(
          json,
          texto,
          "El Web Service reportó un duplicado sin número de confirmación."
        ),
        respuesta: json ?? texto,
        payloadEnviado: wirePayload,
        resultado: "RECHAZADO",
        duracionMs,
        endpoint: url,
        correlationId,
      };
    }

    if (response.status === 400 || response.status === 401 || response.status === 403) {
      return {
        ok: false,
        httpStatus: response.status,
        codigo: "WS_REJECTED",
        mensaje: mensajeDeRespuesta(
          json,
          texto,
          `El Web Service rechazó el asiento (HTTP ${response.status}).`
        ),
        respuesta: json ?? texto,
        payloadEnviado: wirePayload,
        resultado: "RECHAZADO",
        duracionMs,
        endpoint: url,
        correlationId,
      };
    }

    if (response.status >= 500) {
      return {
        ok: false,
        httpStatus: response.status,
        codigo: "WS_SERVER_ERROR",
        mensaje: mensajeDeRespuesta(json, texto, "El Web Service respondió con un error interno."),
        respuesta: json ?? texto,
        payloadEnviado: wirePayload,
        resultado: "RECHAZADO",
        duracionMs,
        endpoint: url,
        correlationId,
      };
    }

    return {
      ok: false,
      httpStatus: response.status,
      codigo: "WS_REJECTED",
      mensaje: mensajeDeRespuesta(json, texto, `Respuesta HTTP no esperada: ${response.status}.`),
      respuesta: json ?? texto,
      payloadEnviado: wirePayload,
      resultado: "RECHAZADO",
      duracionMs,
      endpoint: url,
      correlationId,
    };
  } catch (error) {
    const duracionMs = Date.now() - inicio;

    if (esAbort(error)) {
      return {
        ok: false,
        httpStatus: null,
        codigo: "WS_TIMEOUT",
        mensaje: `El Web Service no respondió dentro de ${timeoutMs} ms.`,
        payloadEnviado: wirePayload,
        resultado: "TIMEOUT",
        duracionMs,
        endpoint: url,
        correlationId,
      };
    }

    if (error instanceof IntegrationError) throw error;

    return {
      ok: false,
      httpStatus: null,
      codigo: "WS_NETWORK_ERROR",
      mensaje: "No fue posible establecer comunicación con el Web Service de Contabilidad.",
      respuesta: error instanceof Error ? error.message : undefined,
      payloadEnviado: wirePayload,
      resultado: "ERROR_RED",
      duracionMs,
      endpoint: url,
      correlationId,
    };
  } finally {
    clearTimeout(timer);
  }
}
