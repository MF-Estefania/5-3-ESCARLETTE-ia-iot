// Controlador PURO de estados, validación estricta de propuestas IA, confirmación explícita y arbitraje seguro.
// Sin dependencias de DOM: reutilizable directamente en CONTROL (4.1) junto a joystick, visión y sensores.
// Reglas inviolables:
// 1. La IA solo propone; NUNCA ejecuta ni genera rutas.
// 2. Inicia DESARMADO y en Modo Local predeterminado.
// 3. Exige confirmación explícita de cada propuesta vigente (1 orden por confirmación).
// 4. STOP directo sin IA, un movimiento activo, cancelación al ocultar pantalla o perder WSS.
// 5. No reenvía órdenes tras reconectar e ignora respuestas HTTP tardías después de STOP.

import { APP_CONFIG, VOICE_COMMAND_REFERENCE } from "./config.js";

export const VOICE_STATES = Object.freeze({
  DISARMED: "DESARMADO",
  RECORDING: "GRABANDO",
  INTERPRETING: "INTERPRETANDO",
  PROPOSAL: "PROPUESTA",
  CONFIRMED: "CONFIRMADO",
  ERROR: "ERROR"
});

const INJECTION_RE = /\b(select|insert|update|delete|drop|alter|union|exec)\b|(\/vehiculos\/|\/admin\/|https?:\/\/|<script|eval\(|--|;\s*$)/i;
const NEGATION_RE = /(^\s*no\b|\bno\s+(?:te\s+)?(?:muevas|avances|retrocedas|gires|vayas|desplaces|enciendas|prendas|pongas|actives|hagas|ejecutes|toques|endereces|jorobes)|\b(?:mejor\s+no|no\s+quiero|nunca|jamas|tampoco|no\s+hagas\s+nada)\b)/i;
const OPPOSITE_OR_CORRECTION_RE = /\b(?:lo\s+contrario|lo\s+opuesto|al\s+reves|sentido\s+contrario|lado\s+contrario|lado\s+opuesto|direccion\s+contraria|direccion\s+opuesta|en\s+vez\s+de|en\s+lugar\s+de|mejor\s+(?:avanza|retrocede|gira|ve|mueve|enciende|pon|haz|deten|para))\b/i;
const MULTI_CONNECTOR_RE = /\b(?:y\s+luego|y\s+despues|primero\b.*\by\b|luego|despues|tambien|ademas)\b/i;

const INTENT_PATTERNS = [
  ["avanzar", /\b(?:avanza|avanzar|adelante|frente)\b/i],
  ["retroceder", /\b(?:retrocede|retroceder|atras|reversa)\b/i],
  ["diag_izq", /\bdiagonal\s+(?:a\s+la\s+)?izquierda\b/i],
  ["diag_der", /\bdiagonal\s+(?:a\s+la\s+)?derecha\b/i],
  ["recto_izq", /\b(?:recto|lateral|desplaza(?:te|r)?)\s+(?:a\s+la\s+)?izquierda\b/i],
  ["recto_der", /\b(?:recto|lateral|desplaza(?:te|r)?)\s+(?:a\s+la\s+)?derecha\b/i],
  ["giro_izq", /\b(?:gira|girar|vuelta|dobla)\s+(?:a\s+la\s+)?izquierda\b/i],
  ["giro_der", /\b(?:gira|girar|vuelta|dobla)\s+(?:a\s+la\s+)?derecha\b/i],
  ["giro_360", /\b(?:360|vuelta\s+completa|trompo)\b/i],
  ["luces", /\b(?:luces|luz|faros|iluminacion)\b/i],
  ["musica", /\b(?:musica|cancion|sonido)\b/i],
  ["demo", /\b(?:demo|demostracion|secuencia)\b/i],
  ["postura", /\b(?:endereza|enderezar|joroba|jorobar|postura|chasis)\b/i],
  ["detener", /\b(?:deten|detente|detener|para|parar|alto|stop|frena|frenar)\b/i]
];

function stripAccents(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function checkTranscriptionSafety(transcripcion) {
  const clean = String(transcripcion || "").trim();
  if (clean.length < 2) {
    return "Silencio o transcripción vacía.";
  }
  if (INJECTION_RE.test(clean)) {
    return "Instrucción rechazada por contener rutas, SQL o código no permitido.";
  }
  const plain = stripAccents(clean).toLowerCase();
  const isOppositeOrCorrection = OPPOSITE_OR_CORRECTION_RE.test(plain);

  if (!isOppositeOrCorrection && NEGATION_RE.test(plain)) {
    return "Orden negada rechazada por seguridad.";
  }

  const matched = new Set();
  for (const [name, re] of INTENT_PATTERNS) {
    if (re.test(plain)) matched.add(name);
  }
  if (matched.has("diag_izq") || matched.has("diag_der") || matched.has("recto_izq") || matched.has("recto_der")) {
    matched.delete("avanzar");
  }
  if (matched.has("giro_360")) {
    matched.delete("giro_izq");
    matched.delete("giro_der");
  }
  if (!isOppositeOrCorrection && matched.size >= 2) {
    return "Se detectaron múltiples órdenes en la misma frase; indica un solo movimiento.";
  }
  if (MULTI_CONNECTOR_RE.test(plain) && matched.size >= 1) {
    return "Se detectó una orden secuencial o compuesta; solo se permite una acción por confirmación.";
  }
  return null;
}

export class CommandController {
  constructor({
    localMode = true,
    minDurationMs = APP_CONFIG.MIN_SIMULATED_DURATION_MS,
    maxDurationMs = APP_CONFIG.MAX_SIMULATED_DURATION_MS,
    proposalTtlMs = APP_CONFIG.PROPOSAL_TTL_MS,
    adapter = null,
    onStateChange = () => {},
    onProposalChange = () => {},
    onDispatchEvent = () => {},
    onLog = () => {}
  } = {}) {
    this.localMode = Boolean(localMode);
    this.minDurationMs = minDurationMs;
    this.maxDurationMs = maxDurationMs;
    this.proposalTtlMs = proposalTtlMs;
    this.adapter = adapter;
    this.onStateChange = onStateChange;
    this.onProposalChange = onProposalChange;
    this.onDispatchEvent = onDispatchEvent;
    this.onLog = onLog;

    this.state = VOICE_STATES.DISARMED;
    this.armed = false;
    this.activeProposal = null;
    this.activeMovement = null;
    this.inFlight = false;
    this.requestEpoch = 0;
    this.lastError = null;
    this.catalogByCode = new Map();
  }

  actualizarCatalogo(comandos) {
    this.catalogByCode.clear();
    if (!Array.isArray(comandos)) return;
    for (const cmd of comandos) {
      if (cmd && cmd.activo && cmd.codigo && Number.isInteger(Number(cmd.id_comando))) {
        const code = String(cmd.codigo).trim().toUpperCase();
        this.catalogByCode.set(code, {
          id_comando: Number(cmd.id_comando),
          nombre: String(cmd.nombre || code),
          codigo: code
        });
      }
    }
  }

  getCatalogMap() {
    return this.catalogByCode;
  }

  /**
   * Valida cualquier JSON (procedente de IA o prueba sintética) de forma independiente.
   * Nunca confía en el modelo ni dispara movimientos.
   */
  validarPropuesta(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, motivo: "JSON inválido: se esperaba un objeto." };
    }
    if (typeof raw.valido !== "boolean") {
      return { ok: false, motivo: "Tipo inválido en 'valido' (debe ser booleano)." };
    }
    if (typeof raw.transcripcion !== "string") {
      return { ok: false, motivo: "Tipo inválido en 'transcripcion' (debe ser texto)." };
    }

    const transcripcion = raw.transcripcion.trim().slice(0, 300);

    if (!raw.valido) {
      return {
        ok: false,
        transcripcion,
        motivo:
          (typeof raw.motivo === "string" && raw.motivo.trim()) ||
          "Propuesta rechazada por ambigüedad, negación, silencio o fuera de catálogo."
      };
    }

    const safetyIssue = checkTranscriptionSafety(transcripcion);
    if (safetyIssue) {
      return { ok: false, transcripcion, motivo: safetyIssue };
    }

    if (typeof raw.codigo !== "string" || !raw.codigo.trim()) {
      return { ok: false, transcripcion, motivo: "Código de movimiento ausente o con tipo inválido." };
    }

    const code = raw.codigo.trim().toUpperCase();
    if (INJECTION_RE.test(code)) {
      return { ok: false, transcripcion, motivo: "El código contiene patrones no permitidos." };
    }

    if (typeof raw.duracion_ms !== "number" || !Number.isInteger(raw.duracion_ms)) {
      return { ok: false, transcripcion, motivo: "Tipo inválido en 'duracion_ms' (debe ser entero)." };
    }

    if (raw.duracion_ms < this.minDurationMs || raw.duracion_ms > this.maxDurationMs) {
      return {
        ok: false,
        transcripcion,
        motivo: `Duración fuera de rango (${this.minDurationMs}–${this.maxDurationMs} ms): ${raw.duracion_ms} ms.`
      };
    }

    const briefMotivo = typeof raw.motivo === "string" && raw.motivo.trim() ? raw.motivo.trim().slice(0, 220) : null;

    if (code === "STOP") {
      return {
        ok: true,
        proposal: {
          valido: true,
          transcripcion,
          codigo: "STOP",
          id_comando: null,
          nombre_comando: "DETENER",
          duracion_ms: raw.duracion_ms,
          motivo: briefMotivo,
          proveedor: String(raw.proveedor || "ia"),
          modelo: String(raw.modelo || "-"),
          latencia_ms: Number.isFinite(raw.latencia_ms) ? Math.max(0, Math.round(raw.latencia_ms)) : 0,
          modo_entrada: raw.modo_entrada === "texto" ? "texto" : "audio",
          availableInRealCatalog: true
        }
      };
    }

    const realCmd = this.catalogByCode.get(code);
    if (realCmd) {
      return {
        ok: true,
        proposal: {
          valido: true,
          transcripcion,
          codigo: realCmd.codigo,
          id_comando: realCmd.id_comando,
          nombre_comando: realCmd.nombre,
          duracion_ms: raw.duracion_ms,
          motivo: briefMotivo,
          proveedor: String(raw.proveedor || "ia"),
          modelo: String(raw.modelo || "-"),
          latencia_ms: Number.isFinite(raw.latencia_ms) ? Math.max(0, Math.round(raw.latencia_ms)) : 0,
          modo_entrada: raw.modo_entrada === "texto" ? "texto" : "audio",
          availableInRealCatalog: true
        }
      };
    }

    // En Modo Local sin sesión, permitir códigos de referencia si el catálogo real aún no fue cargado
    if (this.localMode && this.catalogByCode.size === 0) {
      const ref = VOICE_COMMAND_REFERENCE.find(item => item.codigo === code);
      if (ref) {
        return {
          ok: true,
          proposal: {
            valido: true,
            transcripcion,
            codigo: ref.codigo,
            id_comando: null,
            nombre_comando: ref.nombre,
            duracion_ms: raw.duracion_ms,
            motivo: briefMotivo,
            proveedor: String(raw.proveedor || "simulador-local"),
            modelo: String(raw.modelo || "reglas-locales"),
            latencia_ms: Number.isFinite(raw.latencia_ms) ? Math.max(0, Math.round(raw.latencia_ms)) : 0,
            modo_entrada: raw.modo_entrada === "texto" ? "texto" : "audio",
            availableInRealCatalog: false
          }
        };
      }
    }

    return {
      ok: false,
      transcripcion,
      motivo: `Código desconocido o inactivo en el catálogo real del vehículo: '${code}'.`
    };
  }

  establecerModoLocal(enabled, { canReachRest = false } = {}) {
    const nextLocal = Boolean(enabled);
    if (nextLocal === this.localMode) return;
    this.localMode = nextLocal;
    this.invalidarPropuesta("Cambio de modo local/remoto.");
    if (this.armed) {
      this.desarmar("Cambio de modo local/remoto.", { canReachRest });
    }
    this.onLog(
      "info",
      this.localMode
        ? "Modo LOCAL activado (las confirmaciones se simulan localmente sin enviar a AWS)."
        : "Modo REMOTO seleccionado (inicia DESARMADO; habilita el control antes de confirmar órdenes reales)."
    );
  }

  habilitarControl({ apiReady = false, wsReady = false, authenticated = false, catalogReady = false } = {}) {
    if (!this.localMode) {
      if (!authenticated) {
        throw new Error("Inicia sesión en AWS antes de armar el envío remoto.");
      }
      if (!apiReady || !wsReady) {
        throw new Error("No se puede armar: API AWS y WSS deben estar disponibles.");
      }
      if (!catalogReady || this.catalogByCode.size === 0) {
        throw new Error("Catálogo real del vehículo aún no cargado.");
      }
    }
    this.armed = true;
    this.lastError = null;
    if (!this.activeProposal) {
      this.#setState(VOICE_STATES.DISARMED);
    } else {
      this.#emitState();
    }
    this.onLog(
      "ok",
      this.localMode
        ? "Control habilitado en Modo LOCAL (simulación segura sin tráfico REST)."
        : "Control REMOTO habilitado. Las propuestas de IA siguen requiriendo confirmación explícita."
    );
  }

  desarmar(reason = "Desarme manual", { canReachRest = false, enterError = false } = {}) {
    this.armed = false;
    const hadActive = Boolean(this.activeMovement || this.inFlight);
    this.invalidarPropuesta(reason);
    this.requestEpoch += 1;
    this.inFlight = false;

    if (enterError) {
      this.lastError = reason;
      this.#setState(VOICE_STATES.ERROR);
    } else {
      this.#setState(VOICE_STATES.DISARMED);
    }

    if (hadActive && !this.localMode && canReachRest && this.adapter) {
      void this.#sendBestEffortStop(reason);
    }
    this.activeMovement = null;
  }

  iniciarGrabacion() {
    this.invalidarPropuesta("Nueva captura de voz iniciada.");
    this.lastError = null;
    this.#setState(VOICE_STATES.RECORDING);
  }

  iniciarInterpretacion() {
    this.lastError = null;
    this.#setState(VOICE_STATES.INTERPRETING);
  }

  cancelarCaptura(reason = "Captura cancelada por el usuario.") {
    this.invalidarPropuesta(reason);
    this.#setState(VOICE_STATES.DISARMED);
    this.onLog("info", reason);
  }

  finalizarInterpretacionSinCambio() {
    if (this.state === VOICE_STATES.INTERPRETING) {
      this.#setState(this.activeProposal ? VOICE_STATES.PROPOSAL : VOICE_STATES.DISARMED);
    }
  }

  recibirPropuesta(rawProposal, { nowMs = Date.now() } = {}) {
    const check = this.validarPropuesta(rawProposal);
    if (!check.ok) {
      this.activeProposal = null;
      this.onProposalChange(null, { rejected: true, motivo: check.motivo, raw: rawProposal });
      this.#setState(VOICE_STATES.DISARMED);
      this.onLog("warn", `Propuesta IA rechazada: ${check.motivo}`);
      return { accepted: false, motivo: check.motivo };
    }

    this.activeProposal = {
      ...check.proposal,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + this.proposalTtlMs
    };
    this.lastError = null;
    this.#setState(VOICE_STATES.PROPOSAL);
    this.onProposalChange(this.activeProposal, { rejected: false, raw: rawProposal });
    this.onLog(
      "info",
      `Propuesta IA lista (esperando confirmación): ${this.activeProposal.codigo} · ${this.activeProposal.nombre_comando} (${this.activeProposal.duracion_ms} ms).`
    );
    return { accepted: true, proposal: this.activeProposal };
  }

  invalidarPropuesta(reason = "Propuesta descartada.") {
    if (!this.activeProposal) return;
    this.activeProposal = null;
    this.onProposalChange(null, { rejected: false, motivo: reason });
    if (this.state === VOICE_STATES.PROPOSAL) {
      this.#setState(VOICE_STATES.DISARMED);
    }
  }

  /**
   * Confirma explícitamente la propuesta vigente y despacha UNA sola orden.
   */
  async confirmarPropuesta({ apiReady = false, wsReady = false, authenticated = false, nowMs = Date.now() } = {}) {
    if (!this.activeProposal) {
      throw new Error("No existe ninguna propuesta vigente para confirmar.");
    }
    if (nowMs > this.activeProposal.expiresAtMs) {
      this.invalidarPropuesta("La propuesta expiró por seguridad; graba de nuevo.");
      throw new Error("La propuesta expiró. Captura una nueva instrucción.");
    }
    if (this.inFlight) {
      throw new Error("Ya hay una orden en tránsito. Espera respuesta o pulsa DETENER.");
    }

    const proposal = this.activeProposal;

    if (this.localMode) {
      this.activeProposal = null;
      this.onProposalChange(null, { confirmed: true, proposal });
      this.activeMovement = proposal.codigo === "STOP" ? null : proposal.codigo;
      this.#setState(VOICE_STATES.CONFIRMED);
      this.onLog(
        "ok",
        `[LOCAL] Confirmación simulada: ${proposal.codigo} · ${proposal.nombre_comando} (${proposal.duracion_ms} ms). Sin envío a AWS.`
      );
      this.onDispatchEvent({
        stage: "LOCAL_CONFIRMED",
        proposal,
        status: null
      });
      return { mode: "local", proposal };
    }

    // Verificar estado armado ANTES de consumir la propuesta para que el usuario no la pierda
    if (!this.armed) {
      throw new Error("El control remoto está DESARMADO. Pulsa 'Habilitar control' en Conexión AWS y vuelve a confirmar.");
    }
    if (!authenticated || !apiReady || !wsReady) {
      this.desarmar("Pérdida de canal API/WSS al intentar confirmar.", { canReachRest: apiReady, enterError: true });
      throw new Error("No se puede enviar: verifica sesión, API AWS y canal WSS.");
    }
    if (!this.adapter) {
      throw new Error("Adaptador REST no configurado.");
    }
    if (proposal.codigo !== "STOP" && !proposal.id_comando) {
      throw new Error(`El código ${proposal.codigo} no tiene id_comando activo en el catálogo real.`);
    }

    this.activeProposal = null;
    this.onProposalChange(null, { confirmed: true, proposal });

    const epoch = ++this.requestEpoch;
    this.inFlight = true;
    this.#setState(VOICE_STATES.CONFIRMED);

    try {
      const result =
        proposal.codigo === "STOP"
          ? await this.adapter.stopVehicle()
          : await this.adapter.sendMovement(proposal.id_comando);

      // Si ocurrió STOP o desarme mientras la petición estaba en vuelo, ignorar respuesta tardía
      if (epoch !== this.requestEpoch) {
        this.onLog("info", `Respuesta HTTP tardía ignorada tras STOP/desarme (${proposal.codigo}).`);
        return { ignoredLateResponse: true, proposal };
      }

      this.inFlight = false;
      this.activeMovement = proposal.codigo === "STOP" ? null : proposal.codigo;
      const idMovimiento = result?.data?.id_movimiento ?? null;
      this.onLog(
        "ok",
        `HTTP ${result.status} aceptado (${result.latencyMs ?? "-"} ms): ${proposal.codigo} · ${proposal.nombre_comando}` +
          (idMovimiento ? ` [id_movimiento #${idMovimiento}]` : "") +
          ". Esperando evento WSS..."
      );
      this.onDispatchEvent({
        stage: "HTTP_ACCEPTED",
        proposal,
        status: result.status,
        latencyMs: result.latencyMs,
        id_movimiento: idMovimiento,
        data: result.data
      });
      return { mode: "remote", proposal, result };
    } catch (error) {
      if (epoch !== this.requestEpoch) {
        return { ignoredLateResponse: true, proposal };
      }
      this.inFlight = false;
      this.desarmar(`Fallo REST al confirmar ${proposal.codigo}: ${error.message || error}`, {
        canReachRest: false,
        enterError: true
      });
      throw error;
    }
  }

  /**
   * Parada prioritaria DETENER directa sin pasar por IA.
   * Cancela propuestas, invalida respuestas tardías y envía POST /detener directamente en modo remoto.
   */
  async ejecutarStopDirecto({ canReachRest = false, reason = "DETENER directo por usuario" } = {}) {
    this.requestEpoch += 1;
    this.inFlight = false;
    this.activeMovement = null;
    this.invalidarPropuesta(reason);
    this.lastError = null;
    this.#setState(VOICE_STATES.DISARMED);

    if (this.localMode) {
      this.onLog("warn", `[LOCAL] ${reason} (simulado, sin envío a AWS).`);
      this.onDispatchEvent({ stage: "LOCAL_STOP", reason });
      return { mode: "local", stopped: true };
    }

    if (!canReachRest || !this.adapter) {
      this.armed = false;
      this.onLog("warn", `${reason} · Desarmado localmente (REST no disponible para POST /detener).`);
      return { mode: "remote", stopped: false };
    }

    const result = await this.#sendBestEffortStop(reason);
    return { mode: "remote", stopped: Boolean(result), result };
  }

  /**
   * Respuesta segura ante fallos de IA (429, timeout, JSON inválido), pérdida de WSS o pantalla oculta.
   */
  manejarFalloOSeguridad(reason, { canReachRest = false, enterError = true } = {}) {
    this.onLog("error", `Seguridad activada: ${reason}`);
    this.desarmar(reason, { canReachRest, enterError });
  }

  async #sendBestEffortStop(reason) {
    try {
      const result = await this.adapter.stopVehicle();
      this.onLog(
        "warn",
        `STOP directo enviado sin IA (${reason}) -> HTTP ${result.status} (${result.latencyMs ?? "-"} ms).`
      );
      this.onDispatchEvent({
        stage: "HTTP_STOP_ACCEPTED",
        reason,
        status: result.status,
        latencyMs: result.latencyMs,
        data: result.data
      });
      return result;
    } catch (error) {
      this.onLog("error", `No se pudo entregar POST /detener (${reason}): ${error.message || error}`);
      return null;
    }
  }

  #setState(nextState) {
    this.state = nextState;
    this.#emitState();
  }

  #emitState() {
    this.onStateChange({
      state: this.state,
      armed: this.armed,
      localMode: this.localMode,
      hasProposal: Boolean(this.activeProposal),
      activeMovement: this.activeMovement,
      inFlight: this.inFlight,
      lastError: this.lastError
    });
  }
}
