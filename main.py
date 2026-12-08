"""
JN3:16 TRADING — Backend de señales de trading (FastAPI + WebSocket)
===============================================================

REGLA DE ORO DEL PROYECTO: TODO REAL EN VIVO, NADA SIMULADO.
- Nunca se inventan señales. Si no hay señal real de las APIs públicas de
  Binance / Bybit, el servidor emite {"estado": "Esperando señal..."}.
- Nunca se generan señales aleatorias ni de ejemplo como si fueran reales.
- Los precios en vivo (Binance Vision) son SOLO precios de referencia;
  jamás se usan para inventar una señal.

Fuentes de datos (solo APIs públicas, sin claves):
- Binance: Kopyon (espejo público del leaderboard de Binance Futures:
  ranking ROI 90 días + perfil + posiciones abiertas). El endpoint bapi
  original de Binance fue retirado (HTTP 404 verificado 2026-12-04), por
  eso la fuente es Kopyon, que lee esos mismos datos públicos. Verificado
  2026-12-04: responde sin llave (KOPYON_API_KEY opcional, plan gratis).
- Bybit: GET https://api.bybit.com/v5/copy-trade/recommend-leader-list
  (lista pública de líderes con ROI, win rate y drawdown).
  ESTADO VERIFICADO 2026-12-04: bloqueado por geolocalización desde esta
  VM (CloudFront: "configured to block access from your country"). La ruta
  es la correcta (confirmada en la documentación oficial de Bybit); desde
  Render Frankfurt (UE) debe responder. La API pública v5 de Bybit expone
  estadísticas de líderes, pero NO sus posiciones abiertas en vivo; sin
  posiciones no se puede saber la dirección que opera un trader, así que
  Bybit solo aporta traders filtrados a /api/salud hasta que exista un
  endpoint público de posiciones (configurable con BYBIT_POSITIONS_URL,
  ver README).
- Respaldo HONESTO: https://data-api.binance.vision (espejo público de
  datos de mercado de Binance, sin restricción geográfica). Solo para
  mostrar precios en vivo (GET /api/precios). NUNCA genera señales.

Lógica de señales (exacta, según especificación):
- Filtro de traders: ROI > 50% en 90 días, Win rate > 55%, Drawdown < 20%.
- Pares válidos: EUR/USD, GBP/USD, USD/JPY, USD/CHF, AUD/USD, USD/CAD,
  EUR/JPY, GBP/JPY, BTC/USD, ETH/USD, LTC/USD, XRP/USD, GOLD,
  EUR/USD OTC, GBP/USD OTC. Los pares forex/OTC/GOLD no vienen de
  Binance/Bybit: solo se emite señal de ellos si algún trader los opera;
  si no, se ignoran. Nunca se inventan.
- 2 traders filtrados en el mismo par y misma dirección = "Confluencia".
- Trader con Win rate < 35% = señal "Inversa" (dirección contraria).
- Si no, tipo "Normal".
- Pausa inteligente: 2 pérdidas registradas de un par (POST /api/resultado)
  pausan las señales de ese par durante 1 hora.

Stripe: SOLO variables de entorno. Ninguna llave real en el código.

Señales Muse (analista propio, 2026-12-07): Kopyon no emite señales,
así que el analista propio publica las suyas en POST /api/senales-muse
con el puente publicar_jn316.py: Forex pendiente y Fixed Time
(pendiente y de mercado, con hora_entrada HH:MM hora de México).
Autenticación con X-Muse-Key == MUSE_SIGNAL_KEY (env). Persistencia
en la tabla ot_senales_muse (ot_senales no sirve: sus CHECKs solo
permiten ALZA/BAJA, Binance/Bybit y Normal/Confluencia/Inversa).
La app las muestra en tarjeta distinta ("Señal Muse") con la nota
honesta del backtest (WR 53%, PF 1.07): no garantizan ganancias.
"""

import asyncio
import hmac
import json
import logging
import os
from collections import deque
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

import httpx
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
log = logging.getLogger("jn316-trading")

# ---------------------------------------------------------------------------
# Configuración (todo por variables de entorno; nada de llaves en el código)
# ---------------------------------------------------------------------------
STRIPE_SECRET_KEY = os.getenv("STRIPE_SECRET_KEY", "")
STRIPE_WEBHOOK_SECRET = os.getenv("STRIPE_WEBHOOK_SECRET", "")
PRICE_BASICO = os.getenv("PRICE_BASICO", "")      # Price ID Stripe $99/mes
PRICE_PRO = os.getenv("PRICE_PRO", "")            # Price ID Stripe $199/mes
PRICE_DIARIO = os.getenv("PRICE_DIARIO", "")      # Price ID Stripe $5/día
SUPABASE_URL = os.getenv("SUPABASE_URL", "").rstrip("/")
SUPABASE_SERVICE_KEY = os.getenv("SUPABASE_SERVICE_KEY", "")
POLL_INTERVAL_SECONDS = int(os.getenv("POLL_INTERVAL_SECONDS", "60"))
# Kopyon: espejo público del leaderboard de Binance (rankings + posiciones
# abiertas de los traders). Verificado 2026-12-04: responde sin llave.
# KOPYON_API_KEY es opcional (plan gratis); si se define, se envía.
KOPYON_API_BASE = os.getenv("KOPYON_API_BASE", "https://api.kopyon.com")
KOPYON_API_KEY = os.getenv("KOPYON_API_KEY", "")
KOPYON_MAX_TRADERS = int(os.getenv("KOPYON_MAX_TRADERS", "10"))
BYBIT_API_BASE = os.getenv("BYBIT_API_BASE", "https://api.bybit.com")
# Señales Muse (analista propio, órdenes pendientes): el puente
# ~/workspace/olymptrade-analista/publicar_jn316.py publica SOLO
# señales PENDIENTES (disparador + STL) en POST /api/senales-muse,
# autenticado con esta llave compartida. La llave NUNCA va en el
# código: es la variable de entorno MUSE_SIGNAL_KEY en Render y el
# archivo local backend/.muse-signal-key (fuera de git).
MUSE_SIGNAL_KEY = os.getenv("MUSE_SIGNAL_KEY", "")
# Dedup del endpoint: mismo par + mismo disparador dentro de esta
# ventana (s) no se vuelve a registrar (defensa adicional al dedup
# del puente, que es de 1 h por par+dirección).
MUSE_SIGNAL_DEDUP_SEGUNDOS = int(os.getenv("MUSE_SIGNAL_DEDUP_SEGUNDOS", "600"))
# Dedup de Fixed Time de mercado: mismo par + misma dirección dentro
# de esta ventana (s) no se vuelve a registrar.
MUSE_SIGNAL_DEDUP_FT_SEGUNDOS = int(os.getenv("MUSE_SIGNAL_DEDUP_FT_SEGUNDOS", "300"))
# URL del frontend (Netlify) a la que Stripe redirige tras el pago.
# Por defecto el dominio de JN3:16 TRADING; confirmar el real en Render.
FRONTEND_URL = os.getenv("FRONTEND_URL", "https://jn316-trading.netlify.app").rstrip("/")
# URL opcional (plantilla con {leaderMark}) de un endpoint público de
# posiciones de líderes de Bybit, si Bybit lo publica en el futuro.
BYBIT_POSITIONS_URL = os.getenv("BYBIT_POSITIONS_URL", "")


def crear_cliente_http(timeout: float = 20.0) -> httpx.AsyncClient:
    """
    Cliente HTTP con trust_env=False: httpx se rompe al parsear el NO_PROXY
    de algunos entornos (entradas IPv6 como [::1] -> "Invalid port: ':1]'").
    El proxy de salida, si existe, se toma explícito de HTTPS_PROXY.
    En Render no hay proxy: las peticiones salen directas.
    """
    proxy = os.getenv("HTTPS_PROXY") or os.getenv("https_proxy") or None
    # Bundle de CA: si el entorno define SSL_CERT_FILE (p. ej. proxies con
    # inspección TLS), se usa; si no, el bundle por defecto (certifi).
    # NUNCA se desactiva la verificación TLS.
    verify = os.getenv("SSL_CERT_FILE") or os.getenv("SSL_CA_BUNDLE") or True
    try:
        return httpx.AsyncClient(timeout=timeout, trust_env=False,
                                 proxy=proxy, follow_redirects=True, verify=verify)
    except Exception:  # noqa: BLE001 - si el proxy no parsea, sin proxy
        log.warning("Proxy de entorno inválido; se usa conexión directa.")
        return httpx.AsyncClient(timeout=timeout, trust_env=False,
                                 follow_redirects=True, verify=verify)

# ---------------------------------------------------------------------------
# Constantes de negocio
# ---------------------------------------------------------------------------
PARES_VALIDOS = {
    "EUR/USD", "GBP/USD", "USD/JPY", "USD/CHF", "AUD/USD", "USD/CAD",
    "EUR/JPY", "GBP/JPY", "BTC/USD", "ETH/USD", "LTC/USD", "XRP/USD",
    "SOL/USD", "DOGE/USD", "BNB/USD", "ADA/USD", "LINK/USD", "AVAX/USD",
    "GOLD", "EUR/USD OTC", "GBP/USD OTC",
}
# Traducción de símbolos cripto de Binance/Bybit a pares de OlympTrade.
CRYPTO_MAP = {
    "BTCUSDT": "BTC/USD",
    "ETHUSDT": "ETH/USD",
    "LTCUSDT": "LTC/USD",
    "XRPUSDT": "XRP/USD",
    "SOLUSDT": "SOL/USD",
    "DOGEUSDT": "DOGE/USD",
    "BNBUSDT": "BNB/USD",
    "ADAUSDT": "ADA/USD",
    "LINKUSDT": "LINK/USD",
    "AVAXUSDT": "AVAX/USD",
    "BTCUSD": "BTC/USD",
    "ETHUSD": "ETH/USD",
}
ROI_MIN_90D = 50.0      # ROI > 50% en 90 días
WIN_MIN = 55.0          # Win rate > 55%
DRAWDOWN_MAX = 20.0     # Drawdown < 20%
WIN_INVERSA_MAX = 35.0  # Win rate < 35% => señal inversa
PERDIDAS_PARA_PAUSA = 2
PAUSA_MINUTOS = 60
COOLDOWN_SENAL_SEGUNDOS = 300  # no repetir misma par+dirección+tipo en 5 min

# Pares que acepta POST /api/senales-muse: los 4 de Forex web (nombres
# exactos de OlympTrade, SIN OTC) + las criptos del analista, en forma
# "XXX OTC" (como las ve Dole en su app) o "XXX/USD".
MUSE_PARES_VALIDOS = (
    {"EUR/USD", "GBP/USD", "Gold", "AUD/USD"}
    | {v.replace("/USD", " OTC") for v in CRYPTO_MAP.values()}
    | set(CRYPTO_MAP.values())
)

BINANCE_VISION_TICKER = "https://data-api.binance.vision/api/v3/ticker/price"

app = FastAPI(title="JN3:16 TRADING — Backend de señales", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

STARTED_AT = datetime.now(timezone.utc)


# ---------------------------------------------------------------------------
# Estado en memoria (persistente en Supabase cuando hay llaves)
# ---------------------------------------------------------------------------
class Estado:
    def __init__(self) -> None:
        self.senales: deque[dict] = deque(maxlen=20)   # últimas 20 señales
        self.traders_filtrados: list[dict] = []
        self.precios: dict[str, str] = {}
        self.perdidas_por_par: dict[str, int] = {}
        self.pausas: dict[str, datetime] = {}          # par -> pausado hasta
        self.fuentes: dict[str, dict] = {
            "binance_leaderboard": {"estado": "sin_probar", "detalle": "", "ultimo_ok": None},
            "bybit_leaderboard": {"estado": "sin_probar", "detalle": "", "ultimo_ok": None},
            "precios_binance_vision": {"estado": "sin_probar", "detalle": "", "ultimo_ok": None},
        }
        self.ultima_senal_at: Optional[datetime] = None
        self.senales_emitidas = 0
        self.ultima_emision: dict[tuple, datetime] = {}  # cooldown (par, dir, tipo)
        self.ultima_senal_muse: dict[tuple, datetime] = {}  # dedup Muse (par, disparador)
        self.resultados: list[dict] = []                # historial en memoria
        self.lock = asyncio.Lock()

    def par_pausado(self, par: str) -> bool:
        hasta = self.pausas.get(par)
        if hasta and datetime.now(timezone.utc) < hasta:
            return True
        if hasta:
            del self.pausas[par]
        return False


estado = Estado()


# ---------------------------------------------------------------------------
# WebSocket: gestión de clientes conectados
# ---------------------------------------------------------------------------
class WSManager:
    def __init__(self) -> None:
        self.activos: set[WebSocket] = set()

    async def conectar(self, ws: WebSocket) -> None:
        await ws.accept()
        self.activos.add(ws)
        # Al conectar: estado actual + última señal (si existe).
        await ws.send_json({"estado": "Esperando señal..." if not estado.senales else "conectado",
                            "ultima_senal": estado.senales[-1] if estado.senales else None})

    def desconectar(self, ws: WebSocket) -> None:
        self.activos.discard(ws)

    async def difundir(self, mensaje: dict) -> None:
        muertos = []
        for ws in list(self.activos):
            try:
                await ws.send_json(mensaje)
            except Exception:
                muertos.append(ws)
        for ws in muertos:
            self.activos.discard(ws)


ws_manager = WSManager()


# ---------------------------------------------------------------------------
# Supabase (REST, solo si hay URL + service key en entorno)
# ---------------------------------------------------------------------------
def supabase_configurado() -> bool:
    return bool(SUPABASE_URL and SUPABASE_SERVICE_KEY)


async def supabase_insert(tabla: str, fila: dict) -> bool:
    """Inserta una fila en Supabase por REST. False si no está configurado o falla."""
    if not supabase_configurado():
        return False
    try:
        async with crear_cliente_http(timeout=10) as c:
            r = await c.post(
                f"{SUPABASE_URL}/rest/v1/{tabla}",
                headers={
                    "apikey": SUPABASE_SERVICE_KEY,
                    "Authorization": f"Bearer {SUPABASE_SERVICE_KEY}",
                    "Content-Type": "application/json",
                    "Prefer": "return=minimal",
                },
                json=fila,
            )
            if r.status_code in (200, 201):
                return True
            log.warning("Supabase insert %s -> HTTP %s: %s", tabla, r.status_code, r.text[:300])
            return False
    except Exception as e:  # noqa: BLE001 - no romper el flujo por Supabase
        log.warning("Supabase insert %s falló: %s", tabla, e)
        return False


async def supabase_upsert_perfil(filtros: dict, cambios: dict) -> bool:
    """Actualiza (o crea) el perfil del usuario en ot_perfiles."""
    if not supabase_configurado():
        return False
    try:
        async with crear_cliente_http(timeout=10) as c:
            r = await c.post(
                f"{SUPABASE_URL}/rest/v1/ot_perfiles",
                headers={
                    "apikey": SUPABASE_SERVICE_KEY,
                    "Authorization": f"Bearer {SUPABASE_SERVICE_KEY}",
                    "Content-Type": "application/json",
                    "Prefer": "resolution=merge-duplicates,return=minimal",
                },
                params={"on_conflict": ",".join(filtros.keys())},
                json={**filtros, **cambios,
                      "actualizado_en": datetime.now(timezone.utc).isoformat()},
            )
            if r.status_code in (200, 201):
                return True
            log.warning("Supabase upsert ot_perfiles -> HTTP %s: %s", r.status_code, r.text[:300])
            return False
    except Exception as e:  # noqa: BLE001
        log.warning("Supabase upsert ot_perfiles falló: %s", e)
        return False


async def cargar_senales_muse_supabase() -> None:
    """Al arrancar, recupera las señales Muse activas recientes de
    Supabase (tabla ot_senales_muse) y las mete en el deque, para que
    sobrevivan a un reinicio de Render (el deque es solo memoria).
    Si Supabase no está configurado o falla, no pasa nada: el backend
    arranca igual y las señales nuevas llegan por POST /api/senales-muse.
    Las señales Kopyon NO se persisten (siguen siendo solo memoria)."""
    if not supabase_configurado():
        return
    try:
        async with crear_cliente_http(timeout=10) as c:
            r = await c.get(
                f"{SUPABASE_URL}/rest/v1/ot_senales_muse",
                headers={
                    "apikey": SUPABASE_SERVICE_KEY,
                    "Authorization": f"Bearer {SUPABASE_SERVICE_KEY}",
                },
                params={"estado": "eq.activa", "order": "creado_en.asc",
                        "limit": "20"},
            )
            if r.status_code != 200:
                log.warning("No se pudieron cargar señales Muse de Supabase: "
                            "HTTP %s", r.status_code)
                return
            cargadas = 0
            for fila in r.json() or []:
                try:
                    senal = {
                        "par": fila["par"],
                        "direccion": fila["direccion"],
                        "temporalidad": ("PENDIENTE" if fila.get("tipo_orden") == "pendiente"
                                         else "1 MIN"),
                        "trader": None,
                        "origen": "Muse",
                        "tipo": "Señal Muse",
                        "fuente": "Muse",
                        "modo": fila.get("modo") or "Forex",
                        "tipo_orden": fila.get("tipo_orden") or "pendiente",
                        "tipo_pendiente": fila.get("tipo_pendiente"),
                        "mercado": fila.get("mercado"),
                        "hora_entrada": fila.get("hora_entrada"),
                        "precio_disparador": (float(fila["precio_disparador"])
                                              if fila.get("precio_disparador") is not None
                                              else None),
                        "sl": float(fila["sl"]),
                        "multiplicador": int(fila["multiplicador"]),
                        "monto": int(fila.get("monto") or 20),
                        "timestamp": fila.get("creado_en"),
                    }
                except (KeyError, TypeError, ValueError):
                    continue
                estado.senales.append(senal)
                cargadas += 1
            if cargadas:
                estado.ultima_senal_at = datetime.now(timezone.utc)
                log.info("Señales Muse recuperadas de Supabase: %s", cargadas)
    except Exception as e:  # noqa: BLE001 - no romper el arranque
        log.warning("Cargar señales Muse de Supabase falló: %s", e)


# ---------------------------------------------------------------------------
# Fuentes de datos — Binance (bapi leaderboard)
# ---------------------------------------------------------------------------
# Caché de perfiles de Kopyon (2026-12-05): win rate y drawdown son
# estadísticas de 90 días que cambian despacio, así que se guardan 6 horas
# en memoria y no se vuelven a pedir. Junto con pedir posiciones SOLO de
# los traders que pasan el filtro o son inversos, esto baja el gasto de
# ~21 consultas por ciclo a ~1-3, para que la llave gratis de Kopyon
# (10,000 consultas/mes) alcance 24/7. Sin esto, la llave se acabaría
# en horas.
_PERFIL_CACHE: dict[str, tuple[dict, datetime]] = {}
PERFIL_CACHE_TTL_SEGUNDOS = int(os.getenv("KOPYON_PERFIL_CACHE_SEGUNDOS", "21600"))


async def fetch_binance_traders(client: httpx.AsyncClient) -> list[dict]:
    """
    Traders de Binance vía Kopyon (espejo público del leaderboard de
    Binance Futures: ranking + perfil + posiciones abiertas).
    - Ranking ROI 90 días, solo traders que comparten posiciones.
    - Perfil por trader: ROI 90d, win rate y max drawdown (fracciones -> %),
      guardado en caché 6 h porque son estadísticas lentas.
    - Posiciones abiertas (UM): símbolo + lado LONG/SHORT -> ALZA/BAJA,
      pedidas SOLO a los traders que pasan el filtro o son inversos.
    Si Kopyon no responde, devuelve [] y deja constancia en
    estado.fuentes — NUNCA inventa traders.
    El endpoint bapi original de Binance fue retirado (HTTP 404 verificado
    2026-12-04); por eso la fuente es Kopyon, que lee esos mismos datos
    públicos de Binance.
    """
    fuente = estado.fuentes["binance_leaderboard"]
    headers = {"X-API-Key": KOPYON_API_KEY} if KOPYON_API_KEY else {}
    try:
        r = await client.get(
            f"{KOPYON_API_BASE}/v5/binance-smart-money/traders",
            params={"rankingType": "ROI", "order": "DESC",
                    "onlyShowSharingPosition": "true", "period": "90D"},
            headers=headers,
        )
        if r.status_code != 200:
            fuente.update({"estado": "error",
                           "detalle": f"HTTP {r.status_code}: {r.text[:200]}"})
            log.warning("Kopyon traders HTTP %s", r.status_code)
            return []
        data = r.json().get("data", {}) if isinstance(r.json(), dict) else {}
        items = data.get("traders", []) or []
        traders: list[dict] = []
        ahora = datetime.now(timezone.utc)
        for item in items[:KOPYON_MAX_TRADERS]:
            tid = str(item.get("traderId") or "")
            nombre = item.get("name") or f"trader_{tid[:8]}"
            trader = {
                "trader": nombre,
                "origen": "Binance",
                "roi90": _a_float(item.get("roi")),
                "win": None, "drawdown": None,
                "posiciones": [],
                "tid": tid,
            }
            if tid:
                # Perfil: de caché si está fresco; si no, se pide y se guarda.
                perfil = None
                cached = _PERFIL_CACHE.get(tid)
                if cached and (ahora - cached[1]).total_seconds() < PERFIL_CACHE_TTL_SEGUNDOS:
                    perfil = cached[0]
                else:
                    try:
                        pr = await client.get(
                            f"{KOPYON_API_BASE}/v5/binance-smart-money/traderProfile",
                            params={"traderId": tid}, headers=headers)
                        if pr.status_code == 200:
                            d = pr.json().get("data", {}) if isinstance(pr.json(), dict) else {}
                            sd = d.get("sourceDetails") or {}
                            perfil = {
                                "win": _a_float(sd.get("winRate")),
                                "drawdown": _a_float(sd.get("maxDrawdown")),
                                "roi": _a_float(d.get("roi")),
                            }
                            _PERFIL_CACHE[tid] = (perfil, ahora)
                    except Exception as e:  # noqa: BLE001 - perfil opcional
                        log.warning("Kopyon perfil %s error: %s", tid, e)
                if perfil:
                    win = perfil.get("win")
                    trader["win"] = win * 100.0 if win is not None else None
                    dd = perfil.get("drawdown")
                    trader["drawdown"] = dd * 100.0 if dd is not None else None
                    roi = perfil.get("roi")
                    if roi is not None:
                        trader["roi90"] = roi
            traders.append(trader)
        # Posiciones abiertas (UM): SOLO para los que pasan el filtro o
        # son inversos; los demás no generan señal y no vale gastar la
        # consulta. Símbolo + lado LONG/SHORT -> ALZA/BAJA.
        for trader in traders:
            if not (trader_pasa_filtro(trader) or trader_es_inverso(trader)):
                continue
            tid = trader.get("tid") or ""
            if not tid:
                continue
            try:
                pos = await client.get(
                    f"{KOPYON_API_BASE}/v5/binance-smart-money/openPositions",
                    params={"traderId": tid, "marketType": "UM"},
                    headers=headers)
                if pos.status_code == 200:
                    pd = pos.json().get("data", {}) if isinstance(pos.json(), dict) else {}
                    for p in pd.get("positions", []) or []:
                        par = CRYPTO_MAP.get(str(p.get("symbol", "")).upper())
                        if not par:
                            continue
                        lado = str(p.get("side", "")).upper()
                        direccion = ("ALZA" if lado == "LONG" else
                                     "BAJA" if lado == "SHORT" else None)
                        if direccion:
                            trader["posiciones"].append(
                                {"par": par, "direccion": direccion})
            except Exception as e:  # noqa: BLE001 - posiciones opcionales
                log.warning("Kopyon posiciones %s error: %s", tid, e)
        fuente.update({"estado": "ok", "detalle": f"{len(traders)} traders leídos",
                       "ultimo_ok": datetime.now(timezone.utc).isoformat()})
        return traders
    except Exception as e:  # noqa: BLE001
        fuente.update({"estado": "error", "detalle": str(e)[:200]})
        log.warning("Kopyon traders error: %s", e)
        return []


async def fetch_bybit_traders(client: httpx.AsyncClient) -> list[dict]:
    """
    Lista pública de líderes de Bybit Copy Trading (v5).
    La API pública expone estadísticas (ROI, win rate, drawdown) pero NO las
    posiciones abiertas en vivo, por lo que estos traders alimentan
    /api/salud (traders filtrados) pero NO generan señales por sí solos,
    salvo que BYBIT_POSITIONS_URL esté configurado y responda.
    """
    fuente = estado.fuentes["bybit_leaderboard"]
    try:
        r = await client.get(f"{BYBIT_API_BASE}/v5/copy-trade/recommend-leader-list")
        if r.status_code != 200:
            fuente.update({"estado": "error",
                           "detalle": f"HTTP {r.status_code}: {r.text[:200]}"})
            log.warning("Bybit recommend-leader-list HTTP %s", r.status_code)
            return []
        payload = r.json()
        items = (payload.get("result", {}) or {}).get("list", []) or []
        traders: list[dict] = []
        for item in items:
            roi90 = _a_float(item.get("ninetyDayRoi") or item.get("ninetyDayRoe")
                             or item.get("roi90d"))
            # Si no hay ROI 90d, se usa el de 30d solo como referencia y se
            # marca: el filtro estricto exige ROI 90d, así que sin ese dato
            # el trader NO se considera filtrado.
            win = _a_float(item.get("winRate") or item.get("thirtyDayWinRate")
                           or item.get("winRatio"))
            dd = _a_float(item.get("thirtyDayMaxDrawdown") or item.get("maxDrawdown")
                          or item.get("thirtyDayDrawdown"))
            trader = {
                "trader": item.get("nickName") or item.get("leaderName") or "bybit_leader",
                "origen": "Bybit",
                "roi90": roi90, "win": win, "drawdown": dd,
                "posiciones": [],
            }
            if BYBIT_POSITIONS_URL and item.get("leaderMark"):
                try:
                    pr = await client.get(BYBIT_POSITIONS_URL.format(
                        leaderMark=item["leaderMark"]))
                    if pr.status_code == 200:
                        for pos in (pr.json().get("positions", []) or []):
                            par = CRYPTO_MAP.get(str(pos.get("symbol", "")).upper())
                            if not par:
                                continue
                            lado = str(pos.get("side", "")).upper()
                            direccion = "ALZA" if lado in ("BUY", "LONG") else (
                                "BAJA" if lado in ("SELL", "SHORT") else None)
                            if direccion:
                                trader["posiciones"].append(
                                    {"par": par, "direccion": direccion})
                except Exception as e:  # noqa: BLE001
                    log.warning("Bybit positions error: %s", e)
            traders.append(trader)
        fuente.update({"estado": "ok", "detalle": f"{len(traders)} líderes leídos",
                       "ultimo_ok": datetime.now(timezone.utc).isoformat()})
        return traders
    except Exception as e:  # noqa: BLE001
        fuente.update({"estado": "error", "detalle": str(e)[:200]})
        log.warning("Bybit recommend-leader-list error: %s", e)
        return []


async def fetch_precios(client: httpx.AsyncClient) -> dict[str, str]:
    """
    Precios en vivo (SOLO referencia visual). Fuente: espejo público de
    datos de mercado de Binance, sin restricción geográfica.
    Estos precios NUNCA se usan para generar señales.
    """
    fuente = estado.fuentes["precios_binance_vision"]
    try:
        simbolos = list(CRYPTO_MAP.keys())
        # Sin espacios: Binance rechaza el JSON con espacios tras las comas.
        r = await client.get(BINANCE_VISION_TICKER,
                             params={"symbols": json.dumps(simbolos, separators=(",", ":"))})
        if r.status_code != 200:
            fuente.update({"estado": "error", "detalle": f"HTTP {r.status_code}"})
            return {}
        precios: dict[str, str] = {}
        for item in r.json():
            par = CRYPTO_MAP.get(str(item.get("symbol", "")).upper())
            if par:
                precios[par] = str(item.get("price"))
        fuente.update({"estado": "ok", "detalle": f"{len(precios)} precios",
                       "ultimo_ok": datetime.now(timezone.utc).isoformat()})
        return precios
    except Exception as e:  # noqa: BLE001
        fuente.update({"estado": "error", "detalle": str(e)[:200]})
        return {}


def _a_float(valor: Any, default: Optional[float] = None) -> Optional[float]:
    try:
        if valor is None or valor == "":
            return default
        return float(valor)
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------------------
# Lógica de señales
# ---------------------------------------------------------------------------
def trader_pasa_filtro(t: dict) -> bool:
    return (
        t.get("roi90") is not None and t["roi90"] > ROI_MIN_90D
        and t.get("win") is not None and t["win"] > WIN_MIN
        and t.get("drawdown") is not None and t["drawdown"] < DRAWDOWN_MAX
    )


def trader_es_inverso(t: dict) -> bool:
    return t.get("win") is not None and t["win"] < WIN_INVERSA_MAX


def _nueva_senal(par: str, direccion: str, trader: str, origen: str,
                 tipo: str) -> Optional[dict]:
    """Crea una señal si el par no está pausado y no está en cooldown."""
    if estado.par_pausado(par):
        log.info("Señal suprimida: %s en pausa inteligente", par)
        return None
    ahora = datetime.now(timezone.utc)
    clave = (par, direccion, tipo)
    ultimo = estado.ultima_emision.get(clave)
    if ultimo and (ahora - ultimo).total_seconds() < COOLDOWN_SENAL_SEGUNDOS:
        return None
    estado.ultima_emision[clave] = ahora
    temporalidad = "1 MIN" if tipo == "Confluencia" else "5 MIN"
    return {
        "par": par,
        "direccion": direccion,
        "temporalidad": temporalidad,
        "trader": trader,
        "origen": origen,
        "tipo": tipo,
        "timestamp": ahora.isoformat(),
    }


async def evaluar_y_emitir(traders: list[dict]) -> None:
    """Aplica filtro/confluencia/inversa y emite las señales nuevas por WS."""
    async with estado.lock:
        estado.traders_filtrados = [
            {"trader": t["trader"], "origen": t["origen"], "roi90": t.get("roi90"),
             "win": t.get("win"), "drawdown": t.get("drawdown")}
            for t in traders if trader_pasa_filtro(t)
        ]
        normales: dict[tuple, list[dict]] = {}
        inversas: list[dict] = []
        for t in traders:
            for pos in t.get("posiciones", []):
                par, direccion = pos["par"], pos["direccion"]
                if par not in PARES_VALIDOS:
                    continue
                if trader_pasa_filtro(t):
                    normales.setdefault((par, direccion), []).append(t)
                elif trader_es_inverso(t):
                    inversa = "BAJA" if direccion == "ALZA" else "ALZA"
                    inversas.append((t, par, inversa))
        nuevas: list[dict] = []
        # Confluencia: 2+ traders filtrados, mismo par y misma dirección.
        for (par, direccion), lista in normales.items():
            if len(lista) >= 2:
                nombres = " + ".join(sorted({t["trader"] for t in lista}))
                origen = lista[0]["origen"]
                s = _nueva_senal(par, direccion, nombres, origen, "Confluencia")
                if s:
                    nuevas.append(s)
            else:
                t = lista[0]
                s = _nueva_senal(par, direccion, t["trader"], t["origen"], "Normal")
                if s:
                    nuevas.append(s)
        # Inversas: dirección contraria a lo que hace el trader perdedor.
        for t, par, inversa in inversas:
            s = _nueva_senal(par, inversa, t["trader"], t["origen"], "Inversa")
            if s:
                nuevas.append(s)
        for s in nuevas:
            estado.senales.append(s)
            estado.senales_emitidas += 1
            estado.ultima_senal_at = datetime.now(timezone.utc)
            log.info("SEÑAL %s %s %s (%s, %s)", s["tipo"], s["par"],
                     s["direccion"], s["trader"], s["origen"])
    for s in nuevas:
        await ws_manager.difundir({"tipo": "senal", "senal": s})


async def ciclo_poll() -> None:
    """Un ciclo: lee fuentes, actualiza precios y evalúa señales."""
    async with crear_cliente_http(timeout=20) as client:
        binance = await fetch_binance_traders(client)
        bybit = await fetch_bybit_traders(client)
        estado.precios = await fetch_precios(client) or estado.precios
        await evaluar_y_emitir(binance + bybit)
        if not binance and not bybit:
            log.info("Sin datos de traders: emitiendo 'Esperando señal...'")
        elif not estado.traders_filtrados:
            log.info("Traders leídos pero ninguno pasa el filtro "
                     "(ROI>50%% 90d, Win>55%%, DD<20%%). Esperando señal...")


async def bucle_poll() -> None:
    while True:
        try:
            await ciclo_poll()
        except Exception as e:  # noqa: BLE001 - el bucle nunca debe morir
            log.error("Error en ciclo de poll: %s", e)
        await asyncio.sleep(POLL_INTERVAL_SECONDS)


async def bucle_heartbeat() -> None:
    """Cada 30 s, si no hubo señal reciente, emite 'Esperando señal...'."""
    while True:
        await asyncio.sleep(30)
        ultima = estado.ultima_senal_at
        if not ultima or (datetime.now(timezone.utc) - ultima).total_seconds() >= 30:
            await ws_manager.difundir({"estado": "Esperando señal..."})
            log.debug("Heartbeat: Esperando señal...")


@app.on_event("startup")
async def startup() -> None:
    await cargar_senales_muse_supabase()
    asyncio.create_task(bucle_poll())
    asyncio.create_task(bucle_heartbeat())
    log.info("JN3:16 TRADING backend iniciado. Stripe configurado: %s | Supabase: %s | Señales Muse: %s",
             bool(STRIPE_SECRET_KEY), supabase_configurado(), bool(MUSE_SIGNAL_KEY))


# ---------------------------------------------------------------------------
# Modelos de entrada
# ---------------------------------------------------------------------------
class ResultadoIn(BaseModel):
    par: str
    resultado: str = Field(pattern="^(GANADA|PERDIDA)$")


class SenalMuseIn(BaseModel):
    """Señal del analista Muse. Dos formas:
    - PENDIENTE (Forex web o cripto Fixed Time): entra cuando el
      precio llega al disparador. Lleva precio_disparador y
      tipo_pendiente; hora_entrada es la hora en que salió la señal.
    - MERCADO (solo cripto = Fixed Time): entra EN ESE MINUTO
      (hora_entrada). Se vence en ~2 min; la app muestra si sigue
      vigente o ya venció. Las de mercado Forex web NO se publican
      (no son pendientes ni Fixed Time).
    modo sale de analisis.py: lo web es Forex, lo cripto es Fixed Time."""
    par: str
    direccion: str = Field(pattern="^(CALL|PUT)$")
    modo: str = Field(pattern="^(Forex|Fixed Time)$")
    tipo_orden: str = Field(pattern="^(pendiente|mercado)$")
    hora_entrada: str = Field(pattern=r"^\d{2}:\d{2}$")
    precio_disparador: Optional[float] = Field(default=None, gt=0)
    sl: float = Field(gt=0)
    multiplicador: int = Field(ge=1, le=1000)
    monto: int = 20
    tipo_pendiente: Optional[str] = Field(
        default=None, pattern="^(buy stop|sell stop)$")
    mercado: str = Field(pattern="^(forex|cripto)$")


class CheckoutIn(BaseModel):
    plan: str = Field(pattern="^(BASICO|PRO|DIARIO)$")
    email: Optional[str] = None
    user_id: Optional[str] = None


class CancelarIn(BaseModel):
    subscription_id: str


# ---------------------------------------------------------------------------
# REST
# ---------------------------------------------------------------------------
@app.get("/")
async def raiz() -> dict:
    return {
        "servicio": "JN3:16 TRADING — backend de señales",
        "version": "1.0.0",
        "regla": "TODO REAL EN VIVO, NADA SIMULADO",
        "rest": ["/api/salud", "/api/senales", "/api/senales-muse",
                 "/api/precios", "/api/resultado", "/api/checkout",
                 "/api/cancelar"],
        "websocket": "/ws",
    }


@app.get("/api/salud")
async def salud() -> dict:
    fuentes_ok = any(f["estado"] == "ok" for f in estado.fuentes.values())
    if estado.senales:
        estado_general = "ok"
    elif fuentes_ok:
        estado_general = "esperando_senal"
    else:
        estado_general = "sin_fuentes"
    return {
        "estado": estado_general,
        "mensaje": ("Sin señal real por ahora: Esperando señal..."
                    if estado_general != "ok" else "Señal activa"),
        "uptime_segundos": int((datetime.now(timezone.utc) - STARTED_AT).total_seconds()),
        "fuentes": estado.fuentes,
        "traders_filtrados": estado.traders_filtrados,
        "ultima_senal": estado.senales[-1] if estado.senales else None,
        "senales_emitidas": estado.senales_emitidas,
        "pares_pausados": {par: hasta.isoformat()
                           for par, hasta in estado.pausas.items()
                           if estado.par_pausado(par)},
        "perdidas_por_par": estado.perdidas_por_par,
        "precios": estado.precios,
        "stripe_configurado": bool(STRIPE_SECRET_KEY and PRICE_BASICO and PRICE_PRO),
        "supabase_configurado": supabase_configurado(),
    }


@app.get("/api/senales")
async def senales() -> dict:
    return {"senales": list(reversed(estado.senales)), "total": len(estado.senales)}


@app.post("/api/senales-muse")
async def recibir_senal_muse(request: Request, datos: SenalMuseIn) -> dict:
    """Recibe UNA señal del analista Muse (puente publicar_jn316.py)
    y la agrega a estado.senales con fuente "Muse".
    - Autenticación: cabecera X-Muse-Key == MUSE_SIGNAL_KEY (env).
      Sin llave configurada en el servidor: 503. Clave incorrecta: 401.
    - Coherencia modo/tipo_orden: pendiente exige disparador +
      tipo_pendiente (entrada por precio); mercado es solo Fixed Time
      (entrada en el minuto de hora_entrada) y no lleva disparador.
    - Dedup: pendiente = mismo par + mismo disparador dentro de
      MUSE_SIGNAL_DEDUP_SEGUNDOS (10 min); mercado Fixed Time = mismo
      par + misma dirección dentro de MUSE_SIGNAL_DEDUP_FT_SEGUNDOS
      (5 min). No se vuelve a registrar.
    - La señal se difunde por WebSocket y se persiste en Supabase
      (tabla ot_senales_muse) para que sobreviva a reinicios.
    - NUNCA se inventa una señal: solo entra lo que el puente publica,
      y el puente solo publica salida real de analisis.py."""
    if not MUSE_SIGNAL_KEY:
        return JSONResponse(
            status_code=503,
            content={"ok": False,
                     "error": "Señales Muse no configuradas: falta MUSE_SIGNAL_KEY "
                              "en las variables de entorno de Render."})
    clave = request.headers.get("x-muse-key", "")
    if not hmac.compare_digest(clave, MUSE_SIGNAL_KEY):
        return JSONResponse(status_code=401,
                            content={"ok": False, "error": "Clave no válida."})
    if datos.par not in MUSE_PARES_VALIDOS:
        return JSONResponse(status_code=400,
                            content={"ok": False,
                                     "error": f"Par no válido: {datos.par}"})
    if datos.monto != 20:
        return JSONResponse(status_code=400,
                            content={"ok": False,
                                     "error": "El monto debe ser 20."})
    if datos.tipo_orden == "pendiente":
        if datos.precio_disparador is None or not datos.tipo_pendiente:
            return JSONResponse(
                status_code=400,
                content={"ok": False,
                         "error": "La señal pendiente exige precio_disparador "
                                  "y tipo_pendiente."})
    else:  # mercado: solo Fixed Time, sin disparador
        if datos.modo != "Fixed Time":
            return JSONResponse(
                status_code=400,
                content={"ok": False,
                         "error": "La señal de mercado solo se acepta en modo "
                                  "Fixed Time (cripto)."})
        if datos.precio_disparador is not None or datos.tipo_pendiente:
            return JSONResponse(
                status_code=400,
                content={"ok": False,
                         "error": "La señal de mercado no lleva disparador."})
    ahora = datetime.now(timezone.utc)
    async with estado.lock:
        if datos.tipo_orden == "pendiente":
            clave_dedup = (datos.par, round(datos.precio_disparador, 6))
            ventana = MUSE_SIGNAL_DEDUP_SEGUNDOS
        else:
            clave_dedup = (datos.par, datos.direccion, "FT")
            ventana = MUSE_SIGNAL_DEDUP_FT_SEGUNDOS
        ultimo = estado.ultima_senal_muse.get(clave_dedup)
        if ultimo and (ahora - ultimo).total_seconds() < ventana:
            return {"ok": True, "duplicada": True,
                    "mensaje": "Señal ya registrada (duplicada dentro de "
                               "la ventana de dedup)."}
        estado.ultima_senal_muse[clave_dedup] = ahora
        senal = {
            "par": datos.par,
            "direccion": datos.direccion,
            "temporalidad": "PENDIENTE" if datos.tipo_orden == "pendiente" else "1 MIN",
            "trader": None,
            "origen": "Muse",
            "tipo": "Señal Muse",
            "fuente": "Muse",
            "modo": datos.modo,
            "tipo_orden": datos.tipo_orden,
            "tipo_pendiente": datos.tipo_pendiente,
            "mercado": datos.mercado,
            "hora_entrada": datos.hora_entrada,
            "precio_disparador": datos.precio_disparador,
            "sl": datos.sl,
            "multiplicador": datos.multiplicador,
            "monto": datos.monto,
            "timestamp": ahora.isoformat(),
        }
        estado.senales.append(senal)
        estado.senales_emitidas += 1
        estado.ultima_senal_at = ahora
        if datos.tipo_orden == "pendiente":
            log.info("SEÑAL MUSE %s %s %s pendiente @ %s (SL %s, x%s, hora %s)",
                     senal["modo"], senal["par"], senal["direccion"],
                     senal["precio_disparador"], senal["sl"],
                     senal["multiplicador"], senal["hora_entrada"])
        else:
            log.info("SEÑAL MUSE Fixed Time %s %s entrar %s (SL %s, x%s)",
                     senal["par"], senal["direccion"], senal["hora_entrada"],
                     senal["sl"], senal["multiplicador"])
    await ws_manager.difundir({"tipo": "senal", "senal": senal})
    fila = {"par": senal["par"], "direccion": senal["direccion"],
            "modo": senal["modo"], "tipo_orden": senal["tipo_orden"],
            "hora_entrada": senal["hora_entrada"],
            "tipo_pendiente": senal["tipo_pendiente"],
            "mercado": senal["mercado"],
            "precio_disparador": senal["precio_disparador"],
            "sl": senal["sl"],
            "multiplicador": senal["multiplicador"], "monto": senal["monto"],
            "estado": "activa", "creado_en": ahora.isoformat()}
    guardado = await supabase_insert("ot_senales_muse", fila)
    return {"ok": True, "duplicada": False, "senal": senal,
            "guardado_supabase": guardado}


@app.get("/api/precios")
async def precios() -> dict:
    """Precios en vivo de referencia (Binance Vision). NO son señales."""
    return {"precios": estado.precios,
            "nota": "Precios de referencia en vivo. Nunca se usan para inventar señales.",
            "actualizado": datetime.now(timezone.utc).isoformat()}


@app.post("/api/resultado")
async def registrar_resultado(datos: ResultadoIn) -> dict:
    if datos.par not in PARES_VALIDOS:
        return {"ok": False, "error": f"Par no válido: {datos.par}"}
    ahora = datetime.now(timezone.utc)
    fila = {"par": datos.par, "resultado": datos.resultado,
            "creado_en": ahora.isoformat()}
    estado.resultados.append(fila)
    mensaje = "Resultado registrado."
    if datos.resultado == "PERDIDA":
        estado.perdidas_por_par[datos.par] = estado.perdidas_por_par.get(datos.par, 0) + 1
        if estado.perdidas_por_par[datos.par] >= PERDIDAS_PARA_PAUSA:
            estado.pausas[datos.par] = ahora + timedelta(minutes=PAUSA_MINUTOS)
            estado.perdidas_por_par[datos.par] = 0
            mensaje = (f"Pausa inteligente: {datos.par} pausado "
                       f"{PAUSA_MINUTOS} minutos tras 2 pérdidas.")
            log.info(mensaje)
    else:
        estado.perdidas_por_par[datos.par] = 0
    guardado = await supabase_insert("ot_resultados", fila)
    if not supabase_configurado():
        log.info("Resultado guardado en memoria (Supabase no configurado): %s", fila)
    return {"ok": True, "mensaje": mensaje, "guardado_supabase": guardado,
            "pares_pausados": {p: h.isoformat() for p, h in estado.pausas.items()
                               if estado.par_pausado(p)}}


# ---------------------------------------------------------------------------
# Stripe (solo variables de entorno; sin llaves, 503 con mensaje claro)
# ---------------------------------------------------------------------------
def _stripe_client():
    """Devuelve el módulo stripe configurado, o None si faltan llaves."""
    if not STRIPE_SECRET_KEY:
        return None
    import stripe
    stripe.api_key = STRIPE_SECRET_KEY
    return stripe


@app.post("/api/checkout")
async def checkout(datos: CheckoutIn) -> dict:
    stripe = _stripe_client()
    price_id = {"BASICO": PRICE_BASICO, "PRO": PRICE_PRO,
                "DIARIO": PRICE_DIARIO}.get(datos.plan)
    if stripe is None or not price_id:
        return JSONResponse(
            status_code=503,
            content={"ok": False, "error": "Stripe no configurado: faltan llaves",
                     "detalle": ("Faltan STRIPE_SECRET_KEY y/o PRICE_BASICO/PRICE_PRO/PRICE_DIARIO "
                                 "en las variables de entorno de Render.")})
    try:
        session = stripe.checkout.Session.create(
            mode="subscription",
            line_items=[{"price": price_id, "quantity": 1}],
            success_url=f"{FRONTEND_URL}/?pago=exito",
            cancel_url=f"{FRONTEND_URL}/?pago=cancelado",
            customer_email=datos.email or None,
            metadata={"plan": datos.plan, "user_id": datos.user_id or ""},
        )
        return {"ok": True, "url": session.url, "session_id": session.id}
    except Exception as e:  # noqa: BLE001
        log.error("Stripe checkout error: %s", e)
        return {"ok": False, "error": f"Stripe rechazó la sesión: {e}"}


@app.post("/api/webhook/stripe")
async def webhook_stripe(request: Request):
    payload = await request.body()
    firma = request.headers.get("stripe-signature", "")
    if not STRIPE_WEBHOOK_SECRET or not STRIPE_SECRET_KEY:
        log.info("Webhook Stripe recibido sin llaves configuradas: se registra y se responde 200.")
        return {"ok": True, "mensaje": "Webhook registrado (Stripe no configurado)."}
    import stripe
    stripe.api_key = STRIPE_SECRET_KEY
    try:
        evento = stripe.Webhook.construct_event(payload, firma, STRIPE_WEBHOOK_SECRET)
    except Exception as e:  # noqa: BLE001
        log.warning("Webhook Stripe firma inválida: %s", e)
        return JSONResponse(status_code=400,
                            content={"ok": False, "error": "Firma inválida"})
    tipo = evento.get("type", "")
    obj = evento.get("data", {}).get("object", {}) or {}
    log.info("Webhook Stripe: %s", tipo)
    if tipo == "checkout.session.completed":
        plan = (obj.get("metadata") or {}).get("plan") or "BASICO"
        email = obj.get("customer_email") or obj.get("customer_details", {}).get("email")
        user_id = (obj.get("metadata") or {}).get("user_id")
        filtros = {"user_id": user_id} if user_id else ({"email": email} if email else {})
        if filtros:
            await supabase_upsert_perfil(
                filtros,
                {"plan": plan,
                 "stripe_customer_id": obj.get("customer"),
                 "stripe_subscription_id": obj.get("subscription")})
    elif tipo == "customer.subscription.deleted":
        customer = obj.get("customer")
        if customer:
            await supabase_upsert_perfil({"stripe_customer_id": customer},
                                         {"plan": "GRATIS",
                                          "stripe_subscription_id": None})
    return {"ok": True, "evento": tipo}


@app.post("/api/cancelar")
async def cancelar(datos: CancelarIn) -> dict:
    stripe = _stripe_client()
    if stripe is None:
        return JSONResponse(
            status_code=503,
            content={"ok": False, "error": "Stripe no configurado: faltan llaves"})
    try:
        sub = stripe.Subscription.modify(datos.subscription_id,
                                         cancel_at_period_end=True)
        return {"ok": True, "mensaje": "Suscripción cancelada al final del periodo.",
                "cancel_at_period_end": sub.cancel_at_period_end,
                "current_period_end": sub.current_period_end}
    except Exception as e:  # noqa: BLE001
        log.error("Stripe cancelar error: %s", e)
        return {"ok": False, "error": f"No se pudo cancelar: {e}"}


# ---------------------------------------------------------------------------
# WebSocket
# ---------------------------------------------------------------------------
@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await ws_manager.conectar(ws)
    try:
        while True:
            # El cliente puede enviar pings o mensajes; se ignoran salvo
            # que pida el estado actual.
            mensaje = await ws.receive_text()
            try:
                data = json.loads(mensaje)
            except ValueError:
                data = {}
            if data.get("accion") == "estado":
                await ws.send_json({
                    "estado": "Esperando señal..." if not estado.senales else "ok",
                    "ultima_senal": estado.senales[-1] if estado.senales else None,
                    "traders_filtrados": estado.traders_filtrados,
                    "precios": estado.precios,
                })
    except WebSocketDisconnect:
        ws_manager.desconectar(ws)
    except Exception as e:  # noqa: BLE001
        log.warning("WebSocket error: %s", e)
        ws_manager.desconectar(ws)
