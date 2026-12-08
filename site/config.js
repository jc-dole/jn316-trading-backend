/* JN3:16 TRADING — config.js
   Pega aquí la URL del backend cuando Render esté desplegado.
   BACKEND_URL: la URL base del backend FastAPI, por ejemplo:
     "https://jn316-trading-backend.onrender.com"
   Déjala VACÍA ("") mientras no exista: la app muestra
   "Esperando señal..." y NUNCA inventa señales.
   El WebSocket se construye solo: http(s)://... -> ws(s)://.../ws
*/
"use strict";
window.OT_CONFIG = {
  BACKEND_URL: "https://jn316-trading-backend.onrender.com",

  SUPABASE_URL: "https://wtkoihcrxnwgxutdyojt.supabase.co",
  SUPABASE_ANON_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind0a29paGNyeG53Z3h1dGR5b2p0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYyNjE4NjIsImV4cCI6MjExMTgzNzg2Mn0.erBjOgLWbkohYWTLVo3rjjidpU5H4r7rD4cr4sZ-7vU",
  OWNER_EMAIL: "tukatrachito777@gmail.com",

  /* Planes: señales por día. PRO = ilimitado (null). */
  PLANES: {
    gratis:  { nombre: "GRATIS",  precio: 0,   limiteDia: 3,        etiqueta: "3 señales/día" },
    diario:  { nombre: "DIARIO",  precio: 5,   limiteDia: 15,       etiqueta: "15 señales/día", periodo: "día" },
    basico:  { nombre: "BÁSICO",  precio: 99,  limiteDia: 15,       etiqueta: "15 señales/día", periodo: "mes" },
    pro:     { nombre: "PRO",     precio: 199, limiteDia: null,      etiqueta: "Señales ilimitadas", periodo: "mes" }
  },
  AFILIADO_POR_PAGO: 30, /* USD por invitado que pague */

  /* Videos de Academia (el dueño puede cambiar título y URL desde /admin). */
  VIDEOS_DEFECTO: [
    { id: "como-copiar",      titulo: "Cómo copiar",       archivo: "videos/como-copiar.mp4" },
    { id: "no-quemar-cuenta", titulo: "No quemar cuenta",  archivo: "videos/no-quemar-cuenta.mp4" },
    { id: "protector",        titulo: "Protector",         archivo: "videos/protector.mp4" },
    { id: "tutorial-senales", titulo: "Cómo leer las señales Muse", archivo: "videos/tutorial-senales.mp4" }
  ],

  PARES: [
    "EUR/USD", "GBP/USD", "USD/JPY", "USD/CHF", "AUD/USD", "USD/CAD",
    "EUR/JPY", "GBP/JPY", "BTC/USD", "ETH/USD", "LTC/USD", "XRP/USD",
    "SOL/USD", "DOGE/USD", "BNB/USD", "ADA/USD", "LINK/USD", "AVAX/USD",
    "GOLD", "EUR/USD OTC", "GBP/USD OTC"
  ]
};
