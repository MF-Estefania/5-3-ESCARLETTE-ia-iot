// Cliente REST modular para las 21 APIs existentes en AWS EC2.
// Aplica SRP/DIP exponiendo un adaptador de comandos reutilizable en CONTROL (4.1).
// Conserva el token Bearer únicamente en sessionStorage (nunca guarda contraseñas ni claves IA).

import { APP_CONFIG } from "./config.js";

const STORAGE_KEY_TOKEN = "scarlette_voz_access_token";

export class ApiClient {
  constructor(baseUrl = APP_CONFIG.API_BASE_URL, timeoutMs = APP_CONFIG.REQUEST_TIMEOUT_MS) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
    try {
      this.token = typeof sessionStorage !== "undefined" ? sessionStorage.getItem(STORAGE_KEY_TOKEN) : null;
    } catch {
      this.token = null;
    }
  }

  getToken() {
    return this.token;
  }

  setToken(token) {
    this.token = token || null;
    if (typeof sessionStorage === "undefined") return;
    try {
      if (this.token) {
        sessionStorage.setItem(STORAGE_KEY_TOKEN, this.token);
      } else {
        sessionStorage.removeItem(STORAGE_KEY_TOKEN);
      }
    } catch {
      // Continuar solo en memoria si el navegador bloquea sessionStorage
    }
  }

  clearToken() {
    this.setToken(null);
  }

  isAuthenticated() {
    return Boolean(this.token);
  }

  async request(path, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    const headers = new Headers(options.headers || {});
    if (this.token) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }
    if (options.body !== undefined && !(options.body instanceof FormData)) {
      headers.set("Content-Type", "application/json");
    }

    const started = performance.now();
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        ...options,
        headers,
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
          const parseErr = new Error(`JSON inválido recibido desde API (HTTP ${response.status}).`);
          parseErr.status = response.status;
          throw parseErr;
        }
      }

      if (!response.ok) {
        const detail =
          (data && (data.detail || data.mensaje || data.message)) ||
          `Error HTTP ${response.status}`;
        const err = new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
        err.status = response.status;
        err.data = data;
        throw err;
      }

      return { status: response.status, data, latencyMs };
    } catch (error) {
      if (error.name === "AbortError") {
        const timeoutErr = new Error(`Tiempo de espera agotado (${this.timeoutMs} ms) al contactar la API AWS.`);
        timeoutErr.isTimeout = true;
        throw timeoutErr;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async checkHealth() {
    try {
      const { status, data, latencyMs } = await this.request("/sistema/salud", { method: "GET" });
      const apiOk = data?.api_status === "disponible";
      const hasRdsField = data && Object.prototype.hasOwnProperty.call(data, "rds_status");
      const rdsState = !hasRdsField
        ? "unverified"
        : data.rds_status === "disponible"
          ? "ok"
          : "down";

      return {
        httpStatus: status,
        latencyMs,
        apiAvailable: apiOk,
        apiLabel: apiOk ? "Disponible" : "Responde con error",
        rdsState,
        rdsLabel:
          rdsState === "ok"
            ? "Disponible"
            : rdsState === "down"
              ? "No disponible"
              : "Sin verificar",
        raw: data
      };
    } catch (error) {
      if (error.status === 503) {
        return {
          httpStatus: 503,
          apiAvailable: true,
          apiLabel: "Disponible",
          rdsState: "down",
          rdsLabel: "No disponible",
          error: error.message
        };
      }
      return {
        httpStatus: error.status || null,
        apiAvailable: false,
        apiLabel: error.status ? `Error HTTP ${error.status}` : "Sin conexión",
        rdsState: "unverified",
        rdsLabel: "Sin verificar",
        error: error.message
      };
    }
  }

  async login(nombreUsuario, password) {
    const user = String(nombreUsuario || "").trim();
    if (!user || !password) {
      throw new Error("Ingresa usuario y contraseña.");
    }
    const { data, latencyMs } = await this.request("/auth/login", {
      method: "POST",
      body: JSON.stringify({ nombre_usuario: user, password })
    });
    if (!data?.access_token || !data?.usuario?.rol) {
      throw new Error("La respuesta de autenticación no contiene un token válido.");
    }
    this.setToken(data.access_token);
    return { usuario: data.usuario, latencyMs };
  }

  async getSession() {
    const { data } = await this.request("/auth/me", { method: "GET" });
    return data;
  }

  async logout() {
    try {
      if (this.token) {
        await this.request("/auth/logout", { method: "POST" });
      }
    } finally {
      this.clearToken();
    }
  }

  async getVehicles(rol = "usuario") {
    const endpoint = rol === "administradora" || rol === "administrador" ? "/admin/unidades" : "/mis-vehiculos";
    const { data } = await this.request(endpoint, { method: "GET" });
    return Array.isArray(data) ? data : [];
  }

  async getVehicleCommands(vehicleId) {
    const id = Number(vehicleId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error("Identificador de vehículo inválido.");
    }
    const { data } = await this.request(`/vehiculos/${id}/comandos`, { method: "GET" });
    return Array.isArray(data) ? data : [];
  }

  async requestWsTicket(vehicleId) {
    const id = Number(vehicleId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error("Identificador de vehículo inválido para solicitar ticket WSS.");
    }
    const { data } = await this.request(`/auth/ws-ticket?id_vehiculo=${encodeURIComponent(id)}`, {
      method: "POST"
    });
    if (!data?.ticket || typeof data.ticket !== "string") {
      throw new Error("El backend no devolvió un ticket WSS válido.");
    }
    return data.ticket;
  }

  async sendMovement(vehicleId, idComando, origen = APP_CONFIG.COMMAND_ORIGIN) {
    const vId = Number(vehicleId);
    const cId = Number(idComando);
    if (!Number.isInteger(vId) || vId <= 0 || !Number.isInteger(cId) || cId <= 0) {
      throw new Error("Parámetros inválidos para enviar movimiento.");
    }
    return this.request(`/vehiculos/${vId}/movimientos`, {
      method: "POST",
      body: JSON.stringify({ id_comando: cId, origen })
    });
  }

  async stopVehicle(vehicleId) {
    const vId = Number(vehicleId);
    if (!Number.isInteger(vId) || vId <= 0) {
      throw new Error("Identificador de vehículo inválido para detener.");
    }
    return this.request(`/vehiculos/${vId}/detener`, {
      method: "POST"
    });
  }

  /**
   * Adaptador desacoplado de comandos para CommandController (reutilizable luego en CONTROL).
   */
  createCommandAdapter(getVehicleId) {
    return {
      sendMovement: async idComando => {
        const vId = typeof getVehicleId === "function" ? getVehicleId() : getVehicleId;
        return this.sendMovement(vId, idComando);
      },
      stopVehicle: async () => {
        const vId = typeof getVehicleId === "function" ? getVehicleId() : getVehicleId;
        return this.stopVehicle(vId);
      }
    };
  }
}
