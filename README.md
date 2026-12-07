# SCARLETTE VOZ · IA — Práctica 5.3 (IA para IoT)

Aplicación web independiente y servicio auxiliar FastAPI para el **control por voz en lenguaje natural (español)** del vehículo virtual Terreneitor (`#1`) mediante **IA gratuita (Groq / Gemini)**, **21 APIs REST existentes en AWS EC2**, **MySQL RDS** y **WebSockets seguros (WSS)**.

> **Alcance y aislamiento:** No modifica las aplicaciones previas (`CONTROL 4.1–4.3`, `Visión 5.1`, `Sensores 5.2`), no altera los contratos de las 21 APIs ni el esquema de RDS y mantiene desconectado el hardware físico (`ESP8266` / motores).

**Autora:** Karen Marín — *Ingeniería en Sistemas Computacionales · Implementación de Soluciones I © 2026*  
**Sitio HTTPS (GitHub Pages):** `https://mf-estefania.github.io/5-3-ESCARLETTE-ia-iot/`

---

## 1. Arquitectura y flujo de datos

```text
Usuario (micrófono / texto de prueba)
   └─▶ Frontend HTTPS en GitHub Pages (index.html + ES6+)
          ├─▶ POST /voice/interpret (FormData + Bearer JWT)
          │      └─▶ Nginx HTTPS ─▶ Servicio Auxiliar FastAPI (127.0.0.1:8001)
          │             ├─▶ Valida Bearer y catálogo real en 127.0.0.1:8000 (21 APIs)
          │             ├─▶ Gemini API (google-genai) o Groq (Whisper + Llama JSON)
          │             └─▶ Validación Pydantic estricta (NUNCA ejecuta movimientos)
          ├─▶ Usuario revisa transcripción + JSON y pulsa CONFIRMAR explícito
          ├─▶ POST /vehiculos/{id}/movimientos  (o POST /vehiculos/{id}/detener directo sin IA)
          └─▶ AWS EC2 (21 APIs) ─▶ RDS MySQL ─▶ WSS (/ws/vehiculos/{id}?ticket=...) ─▶ App + Postman
```

---

## 2. Árbol de archivos

```text
practica-5-3-ia-iot/
├── index.html                        # Interfaz responsiva (0 scroll escritorio / 4 pestañas móvil)
├── favicon.svg                       # Ícono SCARLETTE VOZ
├── css/
│   └── styles.css                    # Estética oscura magenta/neón accesible (100dvh, focus visible)
├── js/
│   ├── config.js                     # URLs HTTPS/WSS, límites de audio y referencia de 13 comandos + STOP
│   ├── audio-manager.js              # Captura getUserMedia + MediaRecorder (8 s, 2 MB, onda, liberación)
│   ├── ai-client.js                  # Cliente desacoplado POST /voice/interpret + GET /voice/health
│   ├── command-controller.js         # Máquina de estados, validación JSON, confirmación explícita y STOP
│   ├── api-client.js                 # Cliente REST modular para las 21 APIs + adaptador reutilizable
│   ├── ws-client.js                  # Cliente WSS con ticket temporal y reconexión acotada sin reenvío
│   ├── ui.js                         # Render DOM seguro (solo textContent) y consola con latencia
│   └── app.js                        # Orquestador principal
├── tests/
│   ├── voice-controller.test.js      # 6 pruebas unitarias ES6 de validación y seguridad
│   └── test-runner.html              # Ejecutor visual de pruebas en navegador
├── backend/                          # Servicio auxiliar FastAPI independiente (puerto 127.0.0.1:8001)
│   ├── main.py                       # FastAPI: POST /voice/interpret y GET /voice/health
│   ├── providers.py                  # Adaptadores SOLID: GeminiVoiceProvider y GroqVoiceProvider
│   ├── schemas.py                    # Validación Pydantic estricta e independiente del modelo
│   ├── requirements.txt              # Dependencias del servicio auxiliar
│   ├── .env.example                  # Plantilla de configuración sin secretos
│   └── tests/
│       └── test_voice_service.py     # Pruebas unitarias Python (catálogo, duraciones, negaciones, SQL)
├── .gitignore                        # Bloquea .env, .venv, llaves y archivos de audio
└── README.md
```

---

## 3. Contratos reales reutilizados (21 APIs AWS EC2)

| Recurso | Método y ruta | Uso en 5.3 |
| :--- | :--- | :--- |
| Salud API + RDS | `GET /sistema/salud` | Indicadores reales `API` y `RDS` (`Sin verificar` si no existe diagnóstico) |
| Autenticación | `POST /auth/login`, `GET /auth/me`, `POST /auth/logout` | Sesión JWT (`Bearer` en `sessionStorage`) |
| Flota y catálogo | `GET /mis-vehiculos` (o `/admin/unidades`), `GET /vehiculos/{id}/comandos` | Carga dinámica de `id_comando` y códigos activos reales |
| Ticket WSS | `POST /auth/ws-ticket?id_vehiculo={id}` | Apertura autenticada de `wss://.../ws/vehiculos/{id}?ticket=...` |
| Movimiento | `POST /vehiculos/{id}/movimientos` (`{"id_comando": N, "origen": "scarlette_voz"}`) | Envío único solo tras confirmación explícita del usuario |
| Parada prioritaria | `POST /vehiculos/{id}/detener` | `DETENER` directo sin IA y parada de seguridad |
| **Servicio auxiliar (nuevo)** | `POST /voice/interpret`, `GET /voice/health` | Propuesta JSON validada (no pertenece a las 21 APIs ni ejecuta órdenes) |

---

## 4. Tabla de frases en español y códigos reales (`Terreneitor #1`)

| Código | Movimiento en RDS | Frases de ejemplo en español |
| :--- | :--- | :--- |
| `B` | `AVANZAR` | "Avanza", "muévete hacia adelante", "avanza un poco" |
| `C` | `RETROCEDER` | "Retrocede", "muévete hacia atrás", "reversa" |
| `D` | `DIAGONAL IZQUIERDA` | "Avanza en diagonal a la izquierda" |
| `E` | `CONTROL / LUCES` | "Enciende las luces", "control de luces" |
| `F` | `DIAGONAL DERECHA` | "Avanza en diagonal a la derecha" |
| `G` | `RECTO IZQUIERDA` | "Desplázate recto a la izquierda", "lateral izquierda" |
| `H` | `ENDEREZAR / JOROBAR` | "Enderezar", "jorobar", "cambia la postura" |
| `I` | `RECTO DERECHA` | "Desplázate recto a la derecha", "lateral derecha" |
| `J` | `DEMO` | "Ejecuta demo", "inicia demostración" |
| `K` | `MUSICA` | "Pon música", "activa la música" |
| `L` | `GIRO 360` | "Giro de 360 grados", "da una vuelta completa" |
| `M` | `GIRO IZQUIERDA` | "Gira a la izquierda", "dobla a la izquierda" |
| `N` | `GIRO DERECHA` | "Gira a la derecha", "dobla a la derecha" |
| `STOP` | `DETENER` (`POST /detener`) | "Detente", "alto", "para todo", botón `DETENER` o tecla `Esc` |

---

## 5. Tutorial de las dos APIs gratuitas (sin facturación)

> Ambas plataformas ofrecen cuotas gratuitas limitadas (RPM/RPD/segundos de audio), sin garantía de permanencia ni uso ilimitado. Si aparece `HTTP 429`, la aplicación informa cuota agotada y desarma de forma segura sin activar pagos.

### Opción A — Groq (Free Plan: Whisper + Llama JSON)
1. Ingresa a `https://console.groq.com/keys` e inicia sesión con cuenta gratuita (**no contrates Developer ni agregues tarjeta**).
2. Pulsa **Create API Key**, asigna un nombre (ej. `scarlette-5-3`) y copia la clave (`gsk_...`).
3. Verifica en `https://console.groq.com/docs/rate-limits` los modelos disponibles en Free Plan (`whisper-large-v3-turbo` y `llama-3.3-70b-versatile`).
4. Regístrala únicamente en `backend/.env` dentro del servidor:
   ```env
   GROQ_API_KEY=gsk_...
   GROQ_STT_MODEL=whisper-large-v3-turbo
   GROQ_CHAT_MODEL=llama-3.3-70b-versatile
   ```

### Opción B — Google Gemini API (AI Studio sin facturación)
1. Ingresa a `https://aistudio.google.com/apikey` e inicia sesión con tu cuenta Google.
2. Crea una clave en un proyecto **sin facturación habilitada** (Free Tier).
3. Verifica en `https://ai.google.dev/gemini-api/docs/pricing` un modelo gratuito con entrada de audio y salida JSON (ej. `gemini-3.5-flash-lite`).
4. Regístrala únicamente en `backend/.env`:
   ```env
   GEMINI_API_KEY=AIza...
   GEMINI_MODEL=gemini-3.5-flash-lite
   ```

---

## 6. Ejecución local y despliegue HTTPS en AWS EC2

### Entorno local (Windows / Linux)
```bash
cd backend
python -m venv .venv
# Windows: .venv\Scripts\activate  |  Linux: source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
# Edita .env con tu GEMINI_API_KEY y/o GROQ_API_KEY
uvicorn main:app --host 127.0.0.1 --port 8001
```
Prueba Swagger local en `http://127.0.0.1:8001/docs` (redirige a `/voice/docs`).

### Despliegue en AWS EC2 (separado de las 21 APIs)
1. Clonar o copiar `backend/` en `~/practica-5-3-ia-iot/backend/` y crear su `.venv` independiente + `.env` con permisos `chmod 600 .env`.
2. Ejecutar como servicio `systemd` (`ai-voice-iot.service`) en `127.0.0.1:8001` (puerto NO expuesto en Security Group).
3. Agregar únicamente el bloque de proxy inverso HTTPS en Nginx (`/etc/nginx/sites-available/...`):
   ```nginx
   location /voice/ {
       proxy_pass http://127.0.0.1:8001/voice/;
       proxy_set_header Host $host;
       proxy_set_header X-Real-IP $remote_addr;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header X-Forwarded-Proto $scheme;
       client_max_body_size 3M;
       proxy_read_timeout 35s;
   }
   ```
4. Verificar `https://api-terreneitor-km2026.duckdns.org/voice/health` y `.../voice/docs`.

---

## 7. Pruebas unitarias y funcionales

- **Python (validación Pydantic y catálogo):**
  ```bash
  python -m unittest discover -s backend/tests -v
  ```
- **Navegador (ES6 `CommandController`):** abrir `./tests/test-runner.html` (local o en GitHub Pages).
- **Compatibilidad móvil (iOS / Android):**
  - iPhone Safari requiere **HTTPS** para `getUserMedia` y usa `audio/mp4` en `MediaRecorder`.
  - Android Chrome y escritorio usan `audio/webm;codecs=opus`.
  - Si no hay micrófono o se deniega el permiso, la interfaz destaca automáticamente la **entrada de texto de prueba**.

---

## 8. Checklist de seguridad

- [x] HTTPS/WSS obligatorios sin mixed content y CORS restringido al origen GitHub Pages.
- [x] Claves de IA únicamente en `backend/.env` en EC2 (`.gitignore` activo, `.env.example` vacío).
- [x] Autenticación Bearer verificada en cada petición contra las 21 APIs; sin acceso directo a MySQL desde navegador ni desde el servicio auxiliar.
- [x] Límite de audio `2 MB`, duración máxima `8 s`, MIME permitido, timeout, rate limit por usuario y cero almacenamiento de audio en disco.
- [x] Aviso visible de envío de audio a proveedor externo y no grabación a terceros.
- [x] Render DOM seguro (`textContent`), validación Pydantic independiente, confirmación explícita, `DETENER` directo sin IA y desarme ante fallos/pérdida WSS/pantalla oculta.

---

## 9. Guía de integración futura multimodal en `CONTROL (4.1)`

Los módulos `audio-manager.js`, `ai-client.js` y `command-controller.js` no dependen del DOM y reciben un adaptador REST (`{ sendMovement, stopVehicle }`). Cuando se integren las 4 modalidades en `CONTROL`:

1. **Selector exclusivo de fuente activa:** `Joystick | Visión (5.1) | Sensores (5.2) | Voz IA (5.3)` — solo una fuente puede emitir órdenes a la vez.
2. **Transición segura:** cambiar de fuente ejecuta `STOP` (`POST /detener`), invalida propuestas vigentes de voz y desarma la fuente saliente.
3. **Parada física y watchdog:** antes de reconectar el hardware físico (`ESP8266`), se requerirá watchdog en firmware y parada física independiente de la nube.
