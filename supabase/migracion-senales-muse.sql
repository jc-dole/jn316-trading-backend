-- ============================================================
-- MIGRACIÓN — Señales Muse en JN3:16 TRADING
-- Proyecto ref: wtkoihcrxnwgxutdyojt (proyecto "100-f-p")
-- URL: https://wtkoihcrxnwgxutdyojt.supabase.co
-- ============================================================
-- QUÉ ES: tabla ot_senales_muse para persistir las señales del
-- analista Muse que el puente publicar_jn316.py manda a
-- POST /api/senales-muse. Sin esta tabla, las señales Muse viven
-- solo en la memoria del backend (deque) y SE PIERDEN en cada
-- reinicio/despliegue de Render.
-- La tabla ot_senales existente NO sirve para Muse: sus CHECKs
-- solo permiten direccion ALZA/BAJA, origen Binance/Bybit y tipo
-- Normal/Confluencia/Inversa. Por eso se crea una tabla nueva.
--
-- REGLAS
--  * Prefijo ot_ como las demás tablas de JN3:16. NINGUNA tabla
--    existente se toca ni se modifica aquí.
--  * Idempotente: se puede ejecutar varias veces sin error
--    (CREATE TABLE IF NOT EXISTS, DROP POLICY IF EXISTS).
--  * Aplicar en el panel de Supabase: SQL Editor -> pegar -> Run.
--    NO aplicar con la service_role key desde el frontend.
--    (Lo aplica el dueño; el backend solo inserta con service_role.)
-- ============================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ------------------------------------------------------------
-- ot_senales_muse — señales del analista Muse
--  * modo: "Forex" (web) o "Fixed Time" (cripto OTC).
--  * tipo_orden: "pendiente" (entra cuando el precio llega al
--    disparador) o "mercado" (Fixed Time: entra en el minuto de
--    hora_entrada; se vence en ~2 min).
--  * hora_entrada: "HH:MM" hora de México (CST) en que salió la
--    señal; en Fixed Time es el minuto exacto de entrada.
--  * precio_disparador y tipo_pendiente solo existen en pendientes.
--  * estado: "activa" mientras se muestra; el backend no la cambia
--    solo (un reinicio vuelve a cargar las activas recientes).
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ot_senales_muse (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    par text NOT NULL,
    direccion text NOT NULL CHECK (direccion IN ('CALL', 'PUT')),
    modo text NOT NULL CHECK (modo IN ('Forex', 'Fixed Time')),
    tipo_orden text NOT NULL DEFAULT 'pendiente'
        CHECK (tipo_orden IN ('pendiente', 'mercado')),
    hora_entrada text NOT NULL CHECK (hora_entrada ~ '^[0-9]{2}:[0-9]{2}$'),
    tipo_pendiente text CHECK (tipo_pendiente IS NULL OR tipo_pendiente IN ('buy stop', 'sell stop')),
    mercado text CHECK (mercado IS NULL OR mercado IN ('forex', 'cripto')),
    precio_disparador numeric,
    sl numeric NOT NULL,
    multiplicador int NOT NULL DEFAULT 1000,
    monto numeric NOT NULL DEFAULT 20,
    estado text NOT NULL DEFAULT 'activa'
        CHECK (estado IN ('activa', 'disparada', 'vencida', 'cancelada')),
    creado_en timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ot_senales_muse_pendiente_completa CHECK (
        (tipo_orden = 'pendiente' AND precio_disparador IS NOT NULL AND tipo_pendiente IS NOT NULL)
        OR (tipo_orden = 'mercado' AND precio_disparador IS NULL AND tipo_pendiente IS NULL)
    ),
    CONSTRAINT ot_senales_muse_mercado_es_fixed_time CHECK (
        tipo_orden <> 'mercado' OR modo = 'Fixed Time'
    )
);

-- ============================================================
-- ÍNDICES
-- ============================================================
CREATE INDEX IF NOT EXISTS idx_ot_senales_muse_creado_en
    ON public.ot_senales_muse (creado_en DESC);
CREATE INDEX IF NOT EXISTS idx_ot_senales_muse_par_disparador
    ON public.ot_senales_muse (par, precio_disparador);
CREATE INDEX IF NOT EXISTS idx_ot_senales_muse_estado_creado
    ON public.ot_senales_muse (estado, creado_en DESC);

-- ============================================================
-- ROW LEVEL SECURITY (RLS)
-- Como ot_senales: cualquier usuario autenticado puede LEER las
-- señales (son las señales del día). Nadie desde el frontend
-- puede insertarlas ni modificarlas: solo el backend con la
-- service_role key (que bypassa RLS).
-- ============================================================
ALTER TABLE public.ot_senales_muse ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ot_senales_muse_lectura_autenticados" ON public.ot_senales_muse;
CREATE POLICY "ot_senales_muse_lectura_autenticados" ON public.ot_senales_muse
    FOR SELECT
    TO authenticated
    USING (true);

DROP POLICY IF EXISTS "ot_senales_muse_dueno_lee_todo" ON public.ot_senales_muse;
CREATE POLICY "ot_senales_muse_dueno_lee_todo" ON public.ot_senales_muse
    FOR SELECT
    TO authenticated
    USING ((auth.jwt() ->> 'email') = 'tukatrachito777@gmail.com');

-- ============================================================
-- FIN DE LA MIGRACIÓN — Señales Muse
-- Verificación rápida:
--   SELECT table_name FROM information_schema.tables
--   WHERE table_schema = 'public' AND table_name = 'ot_senales_muse';
-- Debe devolver 1 fila.
-- ============================================================
