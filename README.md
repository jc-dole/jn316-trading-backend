# JN3:16 TRADING — Backend de señales

Backend en **Python FastAPI + WebSocket** para la app JN3:16 TRADING: señales de
trading para copiar a mano en OlympTrade (**SIN conectar a OlympTrade**).

## Regla de oro

**TODO REAL EN VIVO, NADA SIMULADO.** El servidor nunca inventa señales.
Si no hay señal real de las APIs públicas de Binance/Bybit, emite
`{"estado": "Esperando señal..."}` por WebSocket y en `GET /api/salud`.
Los precios en vivo son solo referencia visual y jamás generan señales.

## Estado real de las fuentes de datos (verificado con peticiones reales el 2026-12-04)

| Fuente | Endpoint | Estado verificado |
|---|---|---|
| Binance — leaderboard Copy Trading | Kopyon `GET /v5/binance-smart-money/traders` (ROI 90D) + `traderProfile` + `openPositions` — espejo público de los datos de Binance | **FUNCIONA sin llave** (verificado 2026-12-04 con peticiones reales: 20 traders ROI 90D, perfiles con win rate y drawdown, posiciones LONG/SHORT en vivo). El endpoint bapi original de Binance fue retirado (HTTP 404). |
| Binance — API pública | `https://api.binance.com/api/v3/ticker/price`, `https://fapi.binance.com/...` | **Bloqueada por geolocalización** ("Service unavailable from a restricted location"). |
| Binance — espejo público de datos | `https://data-api.binance.vision/api/v3/ticker/price` | **FUNCIONA.** Verificado: `BTCUSDT 45988.29`, `ETHUSDT 1409.54`, klines en vivo. Solo precios, nunca señales. |
| Bybit — líderes Copy Trading | `GET https://api.bybit.com/v5/copy-trade/recommend-leader-list` | **Bloqueado por geolocalización** desde esta VM (CloudFront: "configured to block access from your country"). Mismo bloqueo en `api.bytick.com` y en testnet. La ruta es la correcta (confirmada en la documentación oficial de Bybit). |
| Bybit — posiciones de líderes | API pública v5 | **No existe.** La API pública v5 expone estadísticas de líderes (ROI, win rate, drawdown) pero NO sus posiciones abiertas en vivo. Sin posiciones no se sabe la dirección que opera un trader, así que Bybit solo alimenta `traders_filtrados` en `/api/salud`. Si Bybit publica ese endpoint, configurarlo con `BYBIT_POSITIONS_URL` (plantilla con `{leaderMark}`). |

**Consecuencia honesta:** Binance ya funciona (vía Kopyon, datos reales del leaderboard). Bybit sigue bloqueado desde IPs de EE. UU.; en Render (Frankfurt, UE) su lista de líderes debe responder, y entonces aportará traders filtrados a `/api/salud` (sin posiciones no genera señales de dirección por sí solo). El servidor nunca inventa señales: sin señal real muestra "Esperando señal...".

**Nota sobre Render:** el `render.yaml` usa la región **Frankfurt (UE)**.
Binance/Bybit bloquean IPs de EE. UU. y de varios países; desde la UE los
endpoints públicos suelen responder. Tras desplegar, comprobar
`GET /api/salud -> fuentes` y ajustar si hace falta.

## Lógica de señales (implementada en `main.py`)

- **Filtro de traders:** ROI > 50% en 90 días, Win rate > 55%, Drawdown < 20%.
- **Traducción de símbolos:** `BTCUSDT -> BTC/USD`, `ETHUSDT -> ETH/USD`,
  `LTCUSDT -> LTC/USD`, `XRPUSDT -> XRP/USD`. Pares válidos: EUR/USD,
  GBP/USD, USD/JPY, USD/CHF, AUD/USD, USD/CAD, EUR/JPY, GBP/JPY, BTC/USD,
  ETH/USD, LTC/USD, XRP/USD, GOLD, EUR/USD OTC, GBP/USD OTC. Los pares
  forex/OTC/GOLD solo aparecen si algún trader los opera; si no, se ignoran.
- **Confluencia:** 2 traders filtrados, mismo par y misma dirección
  → tipo `Confluencia`, temporalidad `1 MIN`.
- **Inversa:** trader con Win rate < 35% → señal en dirección contraria,
  tipo `Inversa`, temporalidad `5 MIN`.
- **Normal:** resto de traders filtrados, tipo `Normal`, `5 MIN`.
- **Pausa inteligente:** 2 `PERDIDA` registradas de un par
  (`POST /api/resultado`) pausan sus señales 1 hora. Una `GANADA` reinicia
  el contador. Sin repetir la misma señal (par + dirección + tipo) en 5 min.
- Señal: `{par, direccion: "ALZA"|"BAJA", temporalidad: "1 MIN"|"5 MIN",
  trader, origen: "Binance"|"Bybit", tipo: "Normal"|"Confluencia"|"Inversa",
  timestamp}`.

## Señales Muse (analista propio, 2026-12-07)

Kopyon no emite señales (owais pasa el filtro pero no tiene posiciones
abiertas), así que el analista propio (`~/workspace/olymptrade-analista/`)
publica las suyas en `POST /api/senales-muse` con el puente
`publicar_jn316.py` (corre `analisis.py` cada 7 min, 24/7):

- **Forex pendiente** (modo `Forex`): entra cuando el precio llega al
  disparador. **Fixed Time pendiente y de mercado** (modo `Fixed Time`,
  cripto OTC): la pendiente entra por disparador; la de mercado entra EN
  ESE MINUTO (`hora_entrada`, HH:MM hora de México) y se vence en ~2 min.
  Las de mercado Forex web NO se publican.
- Señal Muse: `{par, direccion: "CALL"|"PUT", modo: "Forex"|"Fixed Time",
  tipo_orden: "pendiente"|"mercado", hora_entrada: "HH:MM",
  precio_disparador, sl, multiplicador, monto: 20, fuente: "Muse",
  timestamp}`. Se muestra en la app en una tarjeta distinta ("Señal Muse")
  con su nota honesta de backtest (WR 53%, PF 1.07, 5 días, 2,296
  operaciones): no garantiza ganancias.
- **Autenticación:** cabecera `X-Muse-Key` == variable `MUSE_SIGNAL_KEY`
  (Render). La llave vive SOLO en `backend/.muse-signal-key` (local, fuera
  de git) y en Render; nunca en el código ni en GitHub.
- **Persistencia:** tabla `ot_senales_muse` (migración
  `supabase/migracion-senales-muse.sql`; `ot_senales` no sirve: sus CHECKs
  solo permiten ALZA/BAJA, Binance/Bybit y Normal/Confluencia/Inversa). Al
  arrancar, el backend recarga las activas recientes de Supabase para que
  sobrevivan a reinicios de Render. Ver `DESPLIEGUE-SENALES-MUSE.md`.

## API

| Método | Ruta | Descripción |
|---|---|---|
| `GET` | `/` | Info del servicio |
| `GET` | `/api/salud` | Estado general, fuentes (con su estado real), traders filtrados, última señal, pares pausados, precios |
| `GET` | `/api/senales` | Últimas 20 señales |
| `POST` | `/api/senales-muse` | Recibe UNA señal del analista Muse (puente `publicar_jn316.py`). Cabecera `X-Muse-Key` == `MUSE_SIGNAL_KEY` (env). Solo pendientes (Forex/Fixed Time) y Fixed Time de mercado; sin llave en el servidor → **503**; clave mala → **401**; duplicada (mismo par+disparador 10 min, o mismo par+dirección FT 5 min) → `{"duplicada": true}`. Difunde por WS y guarda en Supabase (`ot_senales_muse`) si hay llaves |
| `GET` | `/api/precios` | Precios en vivo de referencia (Binance Vision) |
| `POST` | `/api/resultado` | `{par, resultado: "GANADA"\|"PERDIDA"}` — alimenta la pausa inteligente; guarda en Supabase (`ot_resultados`) si hay llaves, si no en memoria + log |
| `POST` | `/api/checkout` | `{plan: "BASICO"\|"PRO", email?, user_id?}` — crea Stripe Checkout Session de suscripción. Sin llaves → **503 "Stripe no configurado: faltan llaves"** |
| `POST` | `/api/webhook/stripe` | Verifica firma con `STRIPE_WEBHOOK_SECRET`; `checkout.session.completed` → plan en `ot_perfiles`; `customer.subscription.deleted` → plan `GRATIS`. Sin llaves → registra y responde 200 |
| `POST` | `/api/cancelar` | `{subscription_id}` — cancela al final del periodo |
| `WS` | `/ws` | Emite cada señal nueva a todos los conectados; si no hay señal real, heartbeat `{"estado": "Esperando señal..."}` cada 30 s. El cliente puede enviar `{"accion": "estado"}` para pedir el estado actual |

## Despliegue en Render (plan gratis, paso a paso)

1. **Subir el código a GitHub** (repositorio con la carpeta `backend/`).
   No subir nunca un `.env` con valores reales.
2. **Render → New → Web Service → conectar el repo.**
   - Root Directory: `backend` (o la ruta donde esté este código).
   - Environment: `Python`.
   - Build Command: `pip install -r requirements.txt`
   - Start Command: `uvicorn main:app --host 0.0.0.0 --port $PORT`
   - Plan: **Free**. Región: **Frankfurt**.
   - O usar el Blueprint: New → Blueprint → conectar el repo (lee
     `render.yaml` y crea el servicio con las variables ya declaradas).
3. **Variables de entorno** (Dashboard del servicio → Environment).
   Copiar los nombres de `.env.example`. Sin valores, el servidor arranca
   igual (señales en "Esperando señal..." y Stripe en 503).
4. **Verificar:** abrir `https://jn316-trading-backend.onrender.com/api/salud`.
   Debe responder `estado: "esperando_senal"` o `"ok"` y mostrar el estado
   real de cada fuente. (En plan gratis, el primer arranque tarda ~1 min
   porque Render "duerme" el servicio sin tráfico.)
5. **Conectar el frontend** (Netlify) a `https://jn316-trading-backend.onrender.com`
   y al WebSocket `wss://jn316-trading-backend.onrender.com/ws`.

## Qué falta (lo debe dar Dole)

- **Stripe — clave secreta:** Dashboard de Stripe → Developers → API keys
  → Secret key (`sk_live_...`) → variable `STRIPE_SECRET_KEY`.
- **Stripe — Price IDs:** Dashboard → Productos → crear suscripción
  **BASIC $99/mes** y **PRO $199/mes** → copiar cada Price ID (`price_...`)
  → variables `PRICE_BASICO` y `PRICE_PRO`.
- **Stripe — secreto del webhook:** Dashboard → Developers → Webhooks →
  añadir endpoint `https://jn316-trading-backend.onrender.com/api/webhook/stripe`,
  eventos `checkout.session.completed` y `customer.subscription.deleted` →
  copiar el Signing secret (`whsec_...`) → `STRIPE_WEBHOOK_SECRET`.
- **Supabase:** `SUPABASE_URL` y `SUPABASE_SERVICE_KEY` del proyecto, y
  crear las tablas `ot_perfiles` (user_id/email, plan,
  stripe_customer_id, stripe_subscription_id) y `ot_resultados`
  (par, resultado, creado_en). Sin estas llaves, resultados y planes se
  quedan solo en memoria (el servidor lo indica en `/api/salud`).
- **Frontend:** variable `FRONTEND_URL` con el dominio real del frontend en
  Netlify (por defecto `https://jn316-trading.netlify.app`); Stripe
  redirige ahí tras el pago (`?pago=exito` / `?pago=cancelado`).

## Desarrollo local

```bash
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn main:app --reload --port 8000
# Probar: curl http://127.0.0.1:8000/api/salud
```
