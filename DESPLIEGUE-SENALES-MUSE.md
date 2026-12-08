# Despliegue — Señales Muse en JN3:16 TRADING

Todo el código está listo en local. **Nada se ha desplegado**: ni GitHub,
ni Render, ni Cloudflare. Seguir los pasos en este orden.

## 0. La llave (NO va en este archivo ni en GitHub)

- Archivo local: `~/workspace/ot-copilot/backend/.muse-signal-key`
  (secreto fuerte generado 2026-12-07, 44 bytes, permisos 600).
- `.gitignore` ya lo excluye (junto con `__pycache__/`, `*.pyc`, `.venv/`).
- **Nunca** pegar su valor en el chat ni en el código. El padre lo lee
  del archivo cuando haga el paso 2.

## 1. Supabase — aplicar la migración (PRIMERO)

- Archivo: `~/workspace/ot-copilot/supabase/migracion-senales-muse.sql`
- En el dashboard de Supabase → SQL Editor → pegar el contenido y correr.
- Crea la tabla `ot_senales_muse` (idempotente: se puede correr de nuevo).
- Por qué no sirve `ot_senales`: sus CHECKs solo permiten ALZA/BAJA,
  Binance/Bybit y Normal/Confluencia/Inversa; las señales Muse usan
  CALL/PUT, fuente "Muse" y modos Forex/Fixed Time.
- Verificar: `SELECT count(*) FROM ot_senales_muse;` → 0 filas, sin error.
- Sin esta tabla el backend igual funciona (guarda en memoria y responde
  `guardado_supabase: false`), pero las señales se pierden al reiniciar
  Render.

## 2. Render — variable de entorno

- Dashboard del servicio `jn316-trading-backend` (Frankfurt) → Environment.
- Agregar: `MUSE_SIGNAL_KEY` = el contenido de
  `~/workspace/ot-copilot/backend/.muse-signal-key` (leerlo del archivo).
- `render.yaml` ya declara la variable (`sync: false`).
- Sin esta variable, `POST /api/senales-muse` responde **503** y la app
  sigue mostrando "Esperando señal...".

## 3. GitHub — subir estos archivos (nunca la llave)

Desde `~/workspace/ot-copilot/` (mapear a la estructura del repo como
se hace siempre):

| Archivo local | Nota |
|---|---|
| `backend/main.py` | Endpoint `POST /api/senales-muse`, loader Supabase, WS unwrap |
| `backend/render.yaml` | Declara `MUSE_SIGNAL_KEY` (sync: false) |
| `backend/README.md` | Documenta el endpoint y las señales Muse |
| `backend/DESPLIEGUE-SENALES-MUSE.md` | Este archivo |
| `backend/.gitignore` | Excluye `.muse-signal-key` (NUEVO) |
| `supabase/migracion-senales-muse.sql` | Tabla `ot_senales_muse` (NUEVO) |
| `site/app.js` | Tarjeta "Señal Muse", `cargarSenalesMuse()`, unwrap WS, video 4 |
| `site/index.html` | Tarjeta Muse (`museCard`) en sec-senal |
| `site/config.js` | Video 4 en `VIDEOS_DEFECTO` |
| `site/admin.html` | Editor de videos con 4 videos |
| `site/videos/tutorial-senales.mp4` | Video 4 Academia (20 s, partes 1+2 unidas) |
| `olymptrade-analista/publicar_jn316.py` | Puente (NUEVO; vive en la VM, no se despliega a Render) |

**NO subir:** `backend/.muse-signal-key` (la llave),
`olymptrade-analista/publicar_jn316.json` (estado de dedup del puente,
se crea solo), `olymptrade-analista/analisis-ultimo.json` (caché, se crea solo).

## 4. Render — redeploy

- El servicio hace auto-deploy desde GitHub; si no, "Manual Deploy".
- Esperar a que esté en vivo y comprobar:
  `GET https://jn316-trading-backend.onrender.com/api/salud`
- `GET https://jn316-trading-backend.onrender.com/` debe listar
  `/api/senales-muse` entre las rutas.

## 5. Cloudflare — frontend (necesita la autorización OAuth de Dole)

- Desplegar el Worker `jn316trader` como siempre (wrangler con la
  autorización OAuth de Dole, alcance mínimo).
- Incluye `site/` completo: los 4 videos de Academia y la tarjeta Muse.
- Verificar en el teléfono: Academia muestra 4 videos (el 4º es
  "Cómo leer las señales Muse") y la sección de señales muestra la
  tarjeta "Señal Muse" con su nota de backtest.

## 6. Cron `olymptrade-analista-demo` — cambio exacto de cuerpo

Reemplazar el cuerpo actual por este (solo cambian el paso 2 — `tee` —
y el paso 6 nuevo; los pasos 1, 3, 4 y 5 quedan iguales):

> Analista gráfico OlympTrade DEMO — Forex, analiza cada 7 minutos y AVISA la jugada a Dole ANTES de meterla. Solo cuenta demo, nunca real. NO abras operaciones en este cron: solo analizas y avisas; el agente principal mete la operación en Forex después de avisarle a Dole.
>
> EL DEMO NO SE ACABA (orden de Dole 2026-12-07): no hay tope de operaciones por día ni paro por pérdidas seguidas. El demo sigue sin parar.
>
> Activos en Forex (nombres exactos, SIN OTC — en Forex no existen las versiones OTC): "EUR/USD", "GBP/USD", "Gold", "AUD/USD". Las criptos NO existen en Forex web, solo en la app del teléfono de Dole (las llamadas de cripto son para que Dole las abra en su app).
>
> 1. Lee ~/workspace/olymptrade-analista/registro.json. Si la fecha no es hoy, reinicia operaciones_hoy y perdidas_seguidas a 0 y el historial vacío con la fecha de hoy. NO te detengas por operaciones_hoy ni por perdidas_seguidas: el demo no se acaba.
> 2. Corre python3 ~/workspace/olymptrade-analista/analisis.py | tee ~/workspace/olymptrade-analista/analisis-ultimo.json y lee su JSON. Usa decision_web / par_web / direccion_web / sl_web / tipo_orden_web / tipo_pendiente_web / precio_disparador_web / multiplicador_web (proxies: EURUSDT y PAXGUSDT en Binance; AUDUSD y GBPUSD en Kraken, porque Binance los tiene congelados en 2023). El análisis es multi-temporalidad (1M, 7D, 1D, 4H, 1H, 30m, 15m, 5m, 3m, 1m, 30s) y cada jugada trae su STL (stop loss) y su multiplicador (EUR/USD y GBP/USD x1000, Gold x300, AUD/USD x500). NUNCA TP (take profit).
> 3. Si decision_web es NONE, termina en silencio (no escribas nada a Dole).
> 4. Si hay decisión: lee ~/workspace/olymptrade-analista/pendiente.json. Si hay una jugada pendiente de menos de 10 minutos, termina en silencio (ya se avisó). Si no, escribe pendiente.json con {par, direccion, monto: 20, multiplicador, sl, tipo_orden, tipo_pendiente, precio_disparador, hora} y reporta la jugada como mensaje para Dole: una línea con par, dirección (CALL = ↑ COMPRA, PUT = ↓ VENTA), monto, multiplicador, STL y "para meter" (ej. "EUR/USD ↑ COMPRA $20 x1000 — STL 1.07940 — para meter"). Si tipo_orden es "pendiente", incluye el precio disparador y el STL (ej. "EUR/USD ↑ COMPRA pendiente a 1.08610 x1000 — STL 1.08550 — para meter"). Si también hay decisión de cripto (decision/par/direccion/sl/multiplicador), inclúyela en el reporte como segunda línea para Dole con su STL (ej. "SOL OTC ↑ $20 x1000 — STL 142.30") — esa es la jugada de Dole para su app. Sin explicaciones del análisis.
> 5. El agente principal le manda la jugada a Dole y mete la operación en Forex; él actualiza registro.json con el resultado y limpia pendiente.json.
> 6. Publica las señales en la app JN3:16: corre python3 ~/workspace/olymptrade-analista/publicar_jn316.py. El puente reutiliza analisis-ultimo.json si tiene menos de 10 min (por eso el paso 2 usa tee); si no hay señal publicable no hace nada y sale 0. Publica: Forex pendiente, Fixed Time pendiente y Fixed Time de mercado (con su minuto de entrada). NO publica Forex de mercado. El secreto lo lee solo del archivo ~/workspace/ot-copilot/backend/.muse-signal-key (nunca lo escribas en el chat ni en el cuerpo del cron). Si el puente falla (código distinto de 0), anótalo en el reporte pero no reintentes publicar a mano: la próxima corrida lo vuelve a intentar.
>
> Reglas completas en ~/workspace/olymptrade-analista/REGLAS.md. Solo demo: nunca cuenta real, nunca depósitos.

Notas sobre el puente:
- `hora_entrada` es la hora de México (America/Guatemala) en que terminó
  el análisis; el puente la calcula con `zoneinfo` (la VM está en UTC).
- La cripto se busca en la `tabla` del JSON, no en `decision`/`par` de
  nivel superior: esos son la mejor señal GLOBAL y pueden ser un par
  Forex web (probado en vivo: la mejor global era AUD/USD y el puente
  viejo la reportaba como "símbolo desconocido"). El puente nuevo elige
  la mejor cripto de la tabla (primero mercado, luego fuerza).
- Dedup del puente: misma jugada no se re-publica antes de 1 h si es
  pendiente, o 10 min si es Fixed Time de mercado. El backend también
  dedupa (10 min pendiente / 5 min FT mercado).

## 7. Verificación final (después del despliegue)

1. Esperar una corrida del cron (~7 min) con jugada publicable.
2. `GET https://jn316-trading-backend.onrender.com/api/senales` →
   debe aparecer una señal con `fuente: "Muse"`, `modo` y `hora_entrada`.
3. Logs de Render: buscar `SEÑAL MUSE` (ej.
   `SEÑAL MUSE Forex AUD/USD PUT pendiente @ 0.65758 (SL 0.65865, x500, hora 19:20)`).
4. En la app (teléfono): la tarjeta "Señal Muse" muestra par, dirección,
   modo, hora de entrada, disparador, STL y multiplicador; en Fixed Time
   de mercado el distintivo VIGENTE/VENCIDA cambia solo.
5. Supabase: `SELECT * FROM ot_senales_muse ORDER BY creado_en DESC LIMIT 5;`
   → la señal publicada.

## Tarjeta de texto Parte 3 (Fixed Time) — PENDIENTE de la decisión de Dole

La parte 3 del tutorial (Fixed Time) NO se generó en video. Si Dole
acepta la alternativa de tarjeta de texto, va como tarjeta estática en
la Academia, en `~/workspace/ot-copilot/site/index.html`, dentro de la
sección `<section id="sec-academia">`, justo después de
`<div id="academiaList"></div>` y antes del cierre de la sección.
NO se agrega todavía: el padre la pone según lo que Dole decida.

Contenido exacto (del guion `~/workspace/jn316-videos-guiones-tutorial-senales.md`,
parte 3):

```html
<div class="card" id="tutorialFixedTimeCard">
  <h3>Fixed Time — entra en ese minuto</h3>
  <ol>
    <li>Lee la hora y minuto de entrada en la tarjeta "Señal Muse".</li>
    <li>Abre la operación en ese mismo minuto, en Fixed Time, con duración de 3 minutos.</li>
    <li>Si la hora ya pasó, la señal venció: espera la siguiente.</li>
  </ol>
  <p class="muted">La tarjeta "Señal Muse" te dice sola si sigue VIGENTE o ya VENCIDA.</p>
</div>
```

## Qué quedó probado en local (2026-12-07 ~19:14–19:17 CST)

- Backend en local (puerto 8471): 503 sin llave, 401 sin cabecera y con
  clave mala, 200 con Forex pendiente y con Fixed Time mercado, dedup en
  ambos casos, 400 en pendiente sin disparador, mercado modo Forex, par
  inválido y monto distinto de 20; `GET /api/senales` devuelve las dos
  señales con `fuente: "Muse"`, `modo` y `hora_entrada`.
- Puente con stub (2 señales + dedup del puente en la 2ª corrida) y
  **en vivo con analisis.py real** (23 s): publicó AUD/USD PUT Forex
  pendiente @ 0.65597, SL 0.65645, x500, hora 19:15 CST, verificado en
  `GET /api/senales`.
- Frontend (harness Node, sin navegador): tarjeta pendiente con
  "Entra cuando el precio llegue a X", VIGENTE/VENCIDA según edad,
  alarma solo con señal nueva (y con vencida→vigente), silencio en
  refrescos; fusión de `videos_config` (3 guardados + video 4).
- `node --check` y `py_compile` OK en todos los archivos editados.

## Qué NO se pudo probar en local

- Persistencia en Supabase (`ot_senales_muse`): sin llaves de Supabase en
  esta VM, `guardado_supabase: false` en todas las pruebas. Se verifica
  en el paso 7.5 después del despliegue.
- El despliegue real (Render / Cloudflare / GitHub) y el WebSocket en
  vivo contra Render: solo inspección de código (el `ws.onmessage` ahora
  desenvuelve `msg.senal`; eso también arregla la entrega en vivo de las
  señales Kopyon, que antes se descartaban).
- El video 4 en el navegador real (solo verificado el mp4: 20.04 s,
  h264 1280x720 + AAC, 6.3 MB).

## Puntos abiertos

- Las señales Muse **no** pasan por el flujo "La copié" ni por el límite
  diario de señales: la tarjeta es solo informativa por diseño (Dole no
  pidió lo contrario). Si luego quiere contarlas como señales del plan,
  hay que cablear `registrarCopia` en la tarjeta Muse.
- La vigencia Fixed Time se calcula con el `timestamp` UTC del backend
  (a prueba de zona horaria); la hora mostrada es la de México.
- El cron `olymptrade-analista-demo` sigue avisando las jugadas a Dole
  ANTES de meterlas (paso 4-5 sin cambios): el puente es adicional, no
  reemplaza el aviso previo.
