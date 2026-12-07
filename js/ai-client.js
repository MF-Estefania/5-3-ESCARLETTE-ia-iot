// Cliente desacoplado del servicio auxiliar de IA por voz (POST /voice/interpret y GET /voice/health).
// Sin dependencias de DOM ni almacenamiento de claves en frontend.
// Envía FormData sin fijar manualmente Content-Type para respetar boundary multipart.

import { APP_CONFIG } from "./config.js";

function extensionFromMime(mimeType) {
  const clean = String(mimeType || "audio/webm").split(";")[0].trim().toLowerCase();
  const map = {
    "audio/webm": "webm",
    "audio/mp4": "m4a",
    "audio/m4a": "m4a",
    "audio/x-m4a": "m4a",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/mpeg": "mp3",
    "audio/aac": "aac"
  };
  return map[clean] || "webm";
}

function stripAccents(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export class AiClient {
  constructor(baseUrl = APP_CONFIG.VOICE_API_BASE_URL, timeoutMs = APP_CONFIG.AI_TIMEOUT_MS) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
    this.activeController = null;
  }

  abortPending() {
    if (this.activeController) {
      try {
        this.activeController.abort();
      } catch {
        // Ignorar
      }
      this.activeController = null;
    }
  }

  async checkHealth() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const started = performance.now();

    try {
      const response = await fetch(`${this.baseUrl}/health`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
        cache: "no-store"
      });
      const latencyMs = Math.round(performance.now() - started);
      const rawText = await response.text();
      let data = null;
      if (rawText) {
        data = JSON.parse(rawText);
      }
      if (!response.ok || !data) {
        return {
          available: false,
          label: `HTTP ${response.status}`,
          providers: {},
          latencyMs
        };
      }
      const providers = data.providers || {};
      const activeNames = Object.entries(providers)
        .filter(([, info]) => info?.disponible)
        .map(([name]) => name.toUpperCase());

      return {
        available: data.status === "disponible",
        label: activeNames.length > 0 ? activeNames.join(" / ") : "Sin API Key",
        providers,
        coreApiStatus: data.core_api_status || "no_disponible",
        latencyMs,
        raw: data
      };
    } catch (error) {
      return {
        available: false,
        label: error.name === "AbortError" ? "Timeout" : "Sin servicio",
        providers: {},
        error: error.message
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async interpretAudio({ blob, mimeType, durationMs, provider, vehicleId, token }) {
    if (!(blob instanceof Blob) || blob.size === 0) {
      throw new Error("Audio vacío o inválido.");
    }
    if (blob.size > APP_CONFIG.MAX_AUDIO_BYTES) {
      throw new Error("El archivo de audio excede el límite máximo de 2 MB.");
    }
    if (!token) {
      throw new Error("Inicia sesión en AWS para consultar el servicio auxiliar de IA.");
    }

    const formData = new FormData();
    const ext = extensionFromMime(mimeType || blob.type);
    formData.append("audio", blob, `voz.${ext}`);
    formData.append("provider", provider || APP_CONFIG.DEFAULT_PROVIDER);
    formData.append("vehicle_id", String(vehicleId));
    if (Number.isFinite(durationMs) && durationMs > 0) {
      formData.append("duration_ms", String(Math.round(durationMs)));
    }

    return this.#postInterpret(formData, token);
  }

  async interpretText({ text, provider, vehicleId, token }) {
    const clean = String(text || "").trim();
    if (!clean) {
      throw new Error("Escribe una instrucción en español para interpretar.");
    }
    if (!token) {
      throw new Error("Inicia sesión en AWS para consultar el servicio auxiliar de IA.");
    }

    const formData = new FormData();
    formData.append("text", clean);
    formData.append("provider", provider || APP_CONFIG.DEFAULT_PROVIDER);
    formData.append("vehicle_id", String(vehicleId));

    return this.#postInterpret(formData, token);
  }

  async #postInterpret(formData, token) {
    this.abortPending();
    const controller = new AbortController();
    this.activeController = controller;
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const started = performance.now();

    try {
      // Importante: NO fijar Content-Type manualmente con FormData
      const response = await fetch(`${this.baseUrl}/interpret`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json"
        },
        body: formData,
        signal: controller.signal,
        cache: "no-store"
      });

      const latencyMs = Math.round(performance.now() - started);
      const rawText = await response.text();
      let data = null;
      if (rawText) {
        try {
          data = JSON.parse(rawText);
        } catch {
          const err = new Error(`JSON inválido recibido desde el servicio IA (HTTP ${response.status}).`);
          err.status = response.status;
          err.isInvalidJson = true;
          throw err;
        }
      }

      if (!response.ok) {
        const detail =
          (data && (data.detail || data.mensaje || data.message)) ||
          `Error del servicio IA (HTTP ${response.status}).`;
        const err = new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
        err.status = response.status;
        err.isQuotaError = response.status === 429;
        err.isTimeout = response.status === 504;
        err.data = data;
        throw err;
      }

      if (!data || typeof data !== "object") {
        const err = new Error("El servicio IA devolvió una respuesta vacía.");
        err.isInvalidJson = true;
        throw err;
      }

      return {
        proposal: data,
        httpStatus: response.status,
        roundtripMs: latencyMs
      };
    } catch (error) {
      if (error.name === "AbortError") {
        const timeoutErr = new Error(`Tiempo de espera agotado (${Math.round(this.timeoutMs / 1000)} s) o solicitud IA cancelada.`);
        timeoutErr.isTimeout = true;
        throw timeoutErr;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (this.activeController === controller) {
        this.activeController = null;
      }
    }
  }

  /**
   * Intérprete determinista sin red para pruebas en Modo Local sin sesión o sin cuota.
   * Nunca sustituye a Gemini/Groq en modo remoto y se identifica explícitamente como simulador-local.
   */
  simulateLocalText(text) {
    const started = performance.now();
    const clean = String(text || "").trim();
    const plain = stripAccents(clean);
    const latencyMs = () => Math.max(1, Math.round(performance.now() - started));

    if (/\b(deja\s+de\s+escuchar|dejar\s+de\s+escuchar|apaga\s+el\s+microfono|termina\s+la\s+conversacion|adios)\b/.test(plain)) {
      return {
        valido: false,
        transcripcion: clean,
        codigo: null,
        duracion_ms: 0,
        motivo: "El usuario indicó dejar de escuchar.",
        accion_conversacion: "DEJAR_DE_ESCUCHAR",
        proveedor: "simulador-local",
        modelo: "reglas-locales",
        latencia_ms: latencyMs(),
        modo_entrada: "texto"
      };
    }

    if (/^\s*(si|confirmar|confirmo|ejecutar|ejecuta|aceptar)\s*[.!]?\s*$/.test(plain)) {
      return {
        valido: false,
        transcripcion: clean,
        codigo: null,
        duracion_ms: 0,
        motivo: "Confirmación por voz detectada.",
        accion_conversacion: "CONFIRMAR",
        proveedor: "simulador-local",
        modelo: "reglas-locales",
        latencia_ms: latencyMs(),
        modo_entrada: "texto"
      };
    }

    const dur = /\bpoco\b/.test(plain) ? 500 : /\bmas\b/.test(plain) ? 900 : 700;

    // Razonamiento de opuestos en simulador local (ej. "haz lo contrario de avanzar a la izquierda" -> I)
    if (/\b(lo\s+contrario|lo\s+opuesto|al\s+reves|lado\s+opuesto|sentido\s+contrario)\b/.test(plain)) {
      const oppositeRules = [
        { re: /\bdiagonal\s+(?:a\s+la\s+)?izquierda\b/, code: "F", note: "Opuesto de diagonal izquierda -> DIAGONAL DERECHA" },
        { re: /\bdiagonal\s+(?:a\s+la\s+)?derecha\b/, code: "D", note: "Opuesto de diagonal derecha -> DIAGONAL IZQUIERDA" },
        { re: /\b(?:gira|girar|vuelta|dobla)\s+(?:a\s+la\s+)?izquierda\b/, code: "N", note: "Opuesto de giro izquierda -> GIRO DERECHA" },
        { re: /\b(?:gira|girar|vuelta|dobla)\s+(?:a\s+la\s+)?derecha\b/, code: "M", note: "Opuesto de giro derecha -> GIRO IZQUIERDA" },
        { re: /\bizquierda\b/, code: "I", note: "Opuesto de avanzar a la izquierda -> RECTO DERECHA" },
        { re: /\bderecha\b/, code: "G", note: "Opuesto de avanzar a la derecha -> RECTO IZQUIERDA" },
        { re: /\b(?:avanza|avanzar|adelante|frente)\b/, code: "C", note: "Opuesto de avanzar -> RETROCEDER" },
        { re: /\b(?:retrocede|retroceder|atras|reversa)\b/, code: "B", note: "Opuesto de retroceder -> AVANZAR" }
      ];
      const hit = oppositeRules.find(r => r.re.test(plain));
      if (hit) {
        return {
          valido: true,
          transcripcion: clean,
          codigo: hit.code,
          duracion_ms: dur,
          motivo: hit.note,
          accion_conversacion: null,
          proveedor: "simulador-local",
          modelo: "reglas-locales",
          latencia_ms: latencyMs(),
          modo_entrada: "texto"
        };
      }
    }

    const patterns = [
      { code: "STOP", re: /\b(detente|deten|detener|alto|para|parar|frena|frenar|stop)\b/ },
      { code: "D", re: /\bdiagonal\s+(?:a\s+la\s+)?izquierda\b/ },
      { code: "F", re: /\bdiagonal\s+(?:a\s+la\s+)?derecha\b/ },
      { code: "G", re: /\b(?:recto|lateral|desplaza(?:te|r)?)\s+(?:a\s+la\s+)?izquierda\b/ },
      { code: "I", re: /\b(?:recto|lateral|desplaza(?:te|r)?)\s+(?:a\s+la\s+)?derecha\b/ },
      { code: "L", re: /\b(?:360|vuelta\s+completa|trompo)\b/ },
      { code: "M", re: /\b(?:gira|girar|vuelta|dobla)\s+(?:a\s+la\s+)?izquierda\b/ },
      { code: "N", re: /\b(?:gira|girar|vuelta|dobla)\s+(?:a\s+la\s+)?derecha\b/ },
      { code: "H", re: /\b(?:endereza|enderezar|joroba|jorobar|postura|chasis)\b/ },
      { code: "E", re: /\b(?:luces|luz|faros|iluminacion)\b/ },
      { code: "K", re: /\b(?:musica|cancion|sonido)\b/ },
      { code: "J", re: /\b(?:demo|demostracion|secuencia)\b/ },
      { code: "B", re: /\b(?:avanza|avanzar|adelante|frente)\b/ },
      { code: "C", re: /\b(?:retrocede|retroceder|atras|reversa)\b/ }
    ];

    const matches = patterns.filter(p => p.re.test(plain));
    const filtered = matches.filter(m => {
      if (m.code === "B" && matches.some(x => x.code === "D" || x.code === "F" || x.code === "G" || x.code === "I")) {
        return false;
      }
      if ((m.code === "M" || m.code === "N") && matches.some(x => x.code === "L")) {
        return false;
      }
      return true;
    });

    if (filtered.length !== 1) {
      return {
        valido: false,
        transcripcion: clean,
        codigo: null,
        duracion_ms: 0,
        motivo:
          filtered.length > 1
            ? "Múltiples órdenes detectadas en la misma frase."
            : "No coincide con un comando único del catálogo.",
        accion_conversacion: null,
        proveedor: "simulador-local",
        modelo: "reglas-locales",
        latencia_ms: latencyMs(),
        modo_entrada: "texto"
      };
    }

    return {
      valido: true,
      transcripcion: clean,
      codigo: filtered[0].code,
      duracion_ms: dur,
      motivo: null,
      accion_conversacion: null,
      proveedor: "simulador-local",
      modelo: "reglas-locales",
      latencia_ms: latencyMs(),
      modo_entrada: "texto"
    };
  }
}
