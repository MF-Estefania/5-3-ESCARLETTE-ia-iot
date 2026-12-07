// Cliente WebSocket seguro (WSS) con ticket temporal y reconexión exponencial acotada.
// Filtra por vehículo y tipo de evento; nunca reproduce ni reenvía comandos al reconectar.

import { APP_CONFIG } from "./config.js";

const KNOWN_EVENT_TYPES = new Set([
  "estado_inicial",
  "movimiento_individual",
  "detener_vehiculo",
  "demo_inicio",
  "demo_movimiento",
  "demo_fin",
  "demo_cancelada",
  "demo_error",
  "error"
]);

export class WsClient {
  constructor(apiClient, { onStatusChange, onEvent, onDisconnect, onLog } = {}) {
    this.api = apiClient;
    this.onStatusChange = typeof onStatusChange === "function" ? onStatusChange : () => {};
    this.onEvent = typeof onEvent === "function" ? onEvent : () => {};
    this.onDisconnect = typeof onDisconnect === "function" ? onDisconnect : () => {};
    this.onLog = typeof onLog === "function" ? onLog : () => {};

    this.socket = null;
    this.vehicleId = null;
    this.shouldStayConnected = false;
    this.connecting = false;
    this.connected = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
  }

  isConnected() {
    return this.connected && this.socket?.readyState === WebSocket.OPEN;
  }

  async connect(vehicleId) {
    const vId = Number(vehicleId);
    if (!Number.isInteger(vId) || vId <= 0) {
      throw new Error("Selecciona un vehículo válido antes de conectar WSS.");
    }
    if (!this.api.isAuthenticated()) {
      throw new Error("Inicia sesión para obtener un ticket WebSocket autorizado.");
    }

    this.disconnect({ silent: true });
    this.vehicleId = vId;
    this.shouldStayConnected = true;
    this.reconnectAttempts = 0;
    await this.#openSocket();
  }

  disconnect({ silent = false } = {}) {
    this.shouldStayConnected = false;
    this.connecting = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const prevSocket = this.socket;
    this.socket = null;
    const wasConnected = this.connected;
    this.connected = false;

    if (prevSocket) {
      try {
        prevSocket.close(1000, "Cierre solicitado por el cliente");
      } catch {
        // Ignorar
      }
    }

    if (!silent) {
      this.onStatusChange("disconnected", "Desconectado");
      if (wasConnected) {
        this.onLog("info", "Sesión WSS cerrada manualmente.");
      }
    }
  }

  async #openSocket() {
    if (!this.shouldStayConnected || this.connecting || !this.vehicleId) return;
    this.connecting = true;
    this.onStatusChange("connecting", "Conectando...");

    try {
      const ticket = await this.api.requestWsTicket(this.vehicleId);
      if (!this.shouldStayConnected) return;

      const wsUrl = `${APP_CONFIG.WS_BASE_URL}/ws/vehiculos/${this.vehicleId}?ticket=${encodeURIComponent(ticket)}`;
      const ws = new WebSocket(wsUrl);
      this.socket = ws;

      ws.addEventListener("open", () => {
        if (this.socket !== ws || !this.shouldStayConnected) {
          ws.close();
          return;
        }
        this.connected = true;
        this.reconnectAttempts = 0;
        this.onStatusChange("connected", `Conectado (#${this.vehicleId})`);
        this.onLog("ok", `WSS conectado en /ws/vehiculos/${this.vehicleId}.`);
      });

      ws.addEventListener("message", event => {
        if (this.socket !== ws) return;
        this.#handleMessage(event.data);
      });

      ws.addEventListener("error", () => {
        if (this.socket !== ws) return;
        this.onStatusChange("error", "Error WSS");
        this.onLog("error", "Error de transporte en el canal WebSocket.");
      });

      ws.addEventListener("close", closeEvent => {
        if (this.socket !== ws) return;
        const wasConnected = this.connected;
        this.socket = null;
        this.connected = false;

        if (!this.shouldStayConnected) {
          this.onStatusChange("disconnected", "Desconectado");
          return;
        }

        const motivo = `WSS cerrado (código ${closeEvent.code || "desconocido"})`;
        this.onStatusChange("disconnected", "Desconectado");
        this.onDisconnect(motivo, { wasConnected });
        this.#scheduleReconnect();
      });
    } catch (error) {
      this.connected = false;
      this.onStatusChange("error", "Error ticket/WSS");
      this.onLog("error", `No se pudo abrir WSS: ${error.message || error}`);

      if (error.status === 401 || error.status === 403) {
        this.shouldStayConnected = false;
        this.onDisconnect(`Autorización WSS rechazada (HTTP ${error.status})`, { wasConnected: false });
        return;
      }

      this.onDisconnect(error.message || "Fallo de conexión WSS", { wasConnected: false });
      this.#scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  #scheduleReconnect() {
    if (!this.shouldStayConnected || this.reconnectTimer) return;
    if (this.reconnectAttempts >= APP_CONFIG.WS_MAX_RECONNECT_ATTEMPTS) {
      this.shouldStayConnected = false;
      this.onStatusChange("error", "Límite de reconexión");
      this.onLog(
        "error",
        `Límite de ${APP_CONFIG.WS_MAX_RECONNECT_ATTEMPTS} intentos WSS alcanzado. Reconecta manualmente.`
      );
      return;
    }

    this.reconnectAttempts += 1;
    const delay = Math.min(
      APP_CONFIG.WS_RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts - 1),
      APP_CONFIG.WS_RECONNECT_MAX_MS
    );
    this.onStatusChange("connecting", `Reintento ${this.reconnectAttempts}/${APP_CONFIG.WS_MAX_RECONNECT_ATTEMPTS}`);
    this.onLog("warn", `Reintentando WSS en ${(delay / 1000).toFixed(1)} s (sin reenviar comandos pendientes)...`);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.#openSocket();
    }, delay);
  }

  #handleMessage(rawData) {
    let payload = null;
    try {
      payload = JSON.parse(rawData);
    } catch {
      this.onLog("warn", "Mensaje WSS ignorado: JSON inválido.");
      return;
    }

    if (!payload || typeof payload !== "object") return;

    const eventType = String(payload.tipo_evento || payload.tipo || "");
    if (!KNOWN_EVENT_TYPES.has(eventType)) {
      this.onLog("info", `Evento WSS no reconocido ignorado (${eventType || "sin tipo"}).`);
      return;
    }

    const eventVehicleId = payload.id_vehiculo !== undefined ? Number(payload.id_vehiculo) : this.vehicleId;
    if (eventVehicleId !== this.vehicleId) {
      return;
    }

    this.onEvent({
      tipo_evento: eventType,
      id_vehiculo: eventVehicleId,
      id_movimiento: payload.id_movimiento ?? payload.ultimo_movimiento?.id_movimiento ?? null,
      codigo: payload.codigo || payload.ultimo_movimiento?.codigo || null,
      nombre_comando: payload.nombre_comando || payload.ultimo_movimiento?.nombre_comando || null,
      fecha_hora: payload.fecha_hora || payload.ultimo_movimiento?.fecha_hora || new Date().toISOString(),
      raw: payload
    });
  }
}
