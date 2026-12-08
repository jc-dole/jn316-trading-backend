/* JN3:16 TRADING — app.js — vanilla JS, sin librerías.
   Regla de oro: si algo falla (una tabla, el WS, el backend), esa parte se
   marca como Pendiente y la app sigue con el resto. Nunca pantalla en blanco.
   La app NUNCA inventa señales: sin backend, "Esperando señal...". */
"use strict";
(function () {
  var C = window.OT_CONFIG;
  var SB = window.OT_SB;
  var LS = "ot_copilot_";

  function $(id) { return document.getElementById(id); }
  function hoyFecha() {
    var d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function lsGet(k, def) { try { var v = localStorage.getItem(LS + k); return v === null ? def : JSON.parse(v); } catch (e) { return def; } }
  function lsSet(k, v) { try { localStorage.setItem(LS + k, JSON.stringify(v)); } catch (e) {} }
  function dinero(n) { return "$" + (Number(n) || 0).toFixed(2); }
  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"); }
  function esDueno() { return !!(user && user.email === C.OWNER_EMAIL); }

  /* ---------- Estado ---------- */
  var session = lsGet("session", null);
  var user = null;
  var perfil = null;            /* { plan, estado, ... } de ot_perfiles */
  var planActual = "gratis";
  var usoHoy = 0;               /* señales copiadas hoy */
  var usoEnServidor = false;    /* true si ot_uso_diario existe */
  var historial = lsGet("historial", []);   /* respaldo local */
  var historialEnServidor = false;
  var senalActual = null;      /* última señal recibida del WS */
  var senalCopiada = false;    /* ya se marcó "La copié" */
  var senalMuseActual = null;  /* última señal IA (pendiente o Fixed Time) */
  var museVigenciaTimer = null; /* refresca el letrero VIGENTE/VENCIDA */
  var ws = null;
  var wsConectado = false;      /* true cuando el WebSocket está abierto */
  var pendientes = [];          /* lista de partes marcadas Pendiente */
  var vipSenales = [];
  var chatMensajes = [];          /* mensajes del mini chat */
  var chatListo = false;          /* true si la tabla ot_chat existe */
  var chatTimer = null;           /* refresco del chat y soporte cada 10 s */
  var ultimoEnvioChat = 0;        /* anti-spam: 3 s entre mensajes */
  var soporteMensajes = [];       /* mensajes privados con soporte */
  var ultimoEnvioSoporte = 0;     /* anti-spam: 3 s entre mensajes */

  function marcarPendiente(texto) {
    if (pendientes.indexOf(texto) === -1) pendientes.push(texto);
    var box = $("pendientesBox");
    if (box) {
      box.classList.remove("hidden");
      $("pendientesList").innerHTML = pendientes.map(function (p) { return "<li>📌 " + p + "</li>"; }).join("");
    }
  }
  function quitarPendiente(texto) {
    /* Cuando algo que falló ya funciona, el aviso se quita solo. */
    var i = pendientes.indexOf(texto);
    if (i === -1) return;
    pendientes.splice(i, 1);
    var box = $("pendientesBox");
    if (box) {
      if (!pendientes.length) { box.classList.add("hidden"); $("pendientesList").innerHTML = ""; return; }
      $("pendientesList").innerHTML = pendientes.map(function (p) { return "<li>📌 " + p + "</li>"; }).join("");
    }
  }

  function limiteDia() {
    var p = C.PLANES[planActual] || C.PLANES.gratis;
    return p.limiteDia; /* null = ilimitado */
  }
  function planNombre() { return (C.PLANES[planActual] || C.PLANES.gratis).nombre; }

  /* ---------- Alarma (WebAudio + vibración) ---------- */
  var audioCtx = null;
  function tono(frec, dur) {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === "suspended") audioCtx.resume();
      var o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = "sine"; o.frequency.value = frec;
      g.gain.setValueAtTime(0.25, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + dur);
      o.connect(g); g.connect(audioCtx.destination);
      o.start(); o.stop(audioCtx.currentTime + dur);
    } catch (e) {}
  }
  function sonarAlarma(direccion) {
    if ($("alarmaSonido").value !== "no") {
      if (direccion === "ALZA") { tono(880, 0.35); setTimeout(function () { tono(1174, 0.35); }, 180); }
      else { tono(440, 0.4); setTimeout(function () { tono(330, 0.4); }, 200); }
    }
    if ($("alarmaVibracion").value !== "no" && navigator.vibrate) {
      navigator.vibrate(direccion === "ALZA" ? [200, 100, 200] : [400, 150, 400]);
    }
  }

  /* ---------- Protector ---------- */
  function perdidasSeguidas() {
    var n = 0;
    var reales = historial.filter(function (h) { return !h.practica; });
    for (var i = reales.length - 1; i >= 0; i--) {
      if (reales[i].resultado === "PERDIDA") n++; else break;
    }
    return n;
  }
  function pausaHasta() { return lsGet("pausa_hasta", 0); }
  function enPausa() { return Date.now() < pausaHasta(); }
  function actualizarProtector() {
    var perdidas = perdidasSeguidas();
    var msg = $("protectorMsg"), cuenta = $("protectorCuenta");
    if (enPausa()) {
      msg.innerHTML = "⛔ <b class='red'>PAUSA ACTIVA</b> — 3 pérdidas seguidas. No copies señales hasta que termine la pausa.";
      tickPausa();
    } else if (perdidas === 2) {
      msg.innerHTML = "⚠️ <b class='gold'>AVISO: 2 pérdidas seguidas.</b> Ten cuidado con la siguiente operación.";
      cuenta.textContent = "";
    } else if (perdidas === 1) {
      msg.textContent = "1 pérdida seguida. Tranquilo, sigue tu plan.";
      cuenta.textContent = "";
    } else {
      msg.textContent = "0 pérdidas seguidas. Todo en orden.";
      cuenta.textContent = "";
    }
  }
  function tickPausa() {
    var el = $("protectorCuenta");
    if (!el) return;
    var resto = pausaHasta() - Date.now();
    if (resto <= 0) { el.textContent = "Pausa terminada. Ya puedes volver a copiar señales."; actualizarProtector(); renderSenal(); return; }
    var min = Math.floor(resto / 60000), seg = Math.floor((resto % 60000) / 1000);
    el.textContent = "La pausa termina en " + min + " min " + String(seg).padStart(2, "0") + " seg.";
    setTimeout(tickPausa, 1000);
  }

  /* ---------- Uso diario ---------- */
  function cargarUsoLocal() {
    var u = lsGet("uso_" + hoyFecha(), 0);
    usoHoy = Number(u) || 0;
  }
  function guardarUsoLocal() { lsSet("uso_" + hoyFecha(), usoHoy); }
  function syncUso() {
    if (!user) return;
    SB.getUso(user.id, hoyFecha(), session.access_token).then(function (r) {
      if (r.ok) {
        usoEnServidor = true;
        quitarPendiente("Uso diario en el servidor (tabla ot_uso_diario todavía no existe) — contando en este teléfono y mostrando «sincronizando».");
        if (typeof r.usadas === "number") { usoHoy = r.usadas; guardarUsoLocal(); }
        renderPlan();
      } else if (r.falta) {
        usoEnServidor = false;
        marcarPendiente("Uso diario en el servidor (tabla ot_uso_diario todavía no existe) — contando en este teléfono y mostrando «sincronizando».");
        cargarUsoLocal(); renderPlan();
      } else {
        cargarUsoLocal(); renderPlan();
      }
    }).catch(function () { cargarUsoLocal(); renderPlan(); });
  }
  function registrarUso() {
    usoHoy++;
    guardarUsoLocal();
    if (usoEnServidor && user) {
      SB.setUso(user.id, hoyFecha(), usoHoy, session.access_token).catch(function () {});
    }
    renderPlan();
  }

  /* ---------- Historial ---------- */
  function guardarHistorialLocal() { lsSet("historial", historial); }
  function winRate() {
    var reales = historial.filter(function (h) { return !h.practica && (h.resultado === "GANADA" || h.resultado === "PERDIDA"); });
    if (!reales.length) return null;
    var ganadas = reales.filter(function (h) { return h.resultado === "GANADA"; }).length;
    return { ganadas: ganadas, total: reales.length, pct: Math.round(ganadas / reales.length * 100) };
  }
  function renderHistorial() {
    var wr = winRate();
    var reales = historial.filter(function (h) { return !h.practica; });
    var practica = historial.filter(function (h) { return h.practica; });
    var ganadas = reales.filter(function (h) { return h.resultado === "GANADA"; }).length;
    var perdidas = reales.filter(function (h) { return h.resultado === "PERDIDA"; }).length;
    $("historialTotals").innerHTML =
      "<div class='stat'><b>" + (wr === null ? "—" : wr.pct + "%") + "</b><span>% de acierto (real)</span></div>" +
      "<div class='stat'><b>" + ganadas + " / " + perdidas + "</b><span>Ganadas / Perdidas</span></div>" +
      "<div class='stat'><b>" + reales.length + "</b><span>Operaciones reales</span></div>" +
      "<div class='stat'><b>" + practica.length + "</b><span>En práctica (no cuentan)</span></div>";
    $("historialOrigen").textContent = historialEnServidor
      ? "Guardado en el servidor (tabla ot_historial) y en este teléfono."
      : "Guardado en este teléfono. La tabla ot_historial del servidor todavía no está lista — sincronizando cuando exista.";
    var lista = reales.slice().reverse();
    $("historialList").innerHTML = lista.length ? lista.map(function (h) {
      return "<li><b>" + h.par + "</b> · " + h.direccion +
        " · " + (h.temporalidad || "—") +
        " · <b class='" + (h.resultado === "GANADA" ? "green" : "red") + "'>" + h.resultado + "</b>" +
        " <span class='muted'>" + (h.trader ? "· " + h.trader : "") + (h.origen ? " · " + h.origen : "") +
        " · " + new Date(h.creado).toLocaleString("es-MX") + "</span></li>";
    }).join("") : "<li class='muted'>Todavía no hay operaciones. Copia tu primera señal y marca el resultado.</li>";
    renderSemaforo();
    actualizarProtector();
  }
  function renderSemaforo() {
    var wr = winRate();
    var v = $("luzVerde"), a = $("luzAmarilla"), r = $("luzRoja"), t = $("semaforoTxt");
    v.classList.remove("on"); a.classList.remove("on"); r.classList.remove("on");
    if (wr === null) { t.textContent = "Sin datos todavía — marca tus primeras operaciones."; return; }
    if (wr.pct >= 60) { v.classList.add("on"); t.textContent = "🟢 VERDE — " + wr.pct + "% de acierto (" + wr.ganadas + "/" + wr.total + "). Vas bien."; }
    else if (wr.pct >= 45) { a.classList.add("on"); t.textContent = "🟡 AMARILLO — " + wr.pct + "% de acierto (" + wr.ganadas + "/" + wr.total + "). Ten cuidado."; }
    else { r.classList.add("on"); t.textContent = "🔴 ROJO — " + wr.pct + "% de acierto (" + wr.ganadas + "/" + wr.total + "). Para y revisa tu estrategia."; }
  }
  function cargarHistorialServidor() {
    if (!user) return;
    SB.listarHistorial(user.id, session.access_token).then(function (r) {
      if (r.ok) {
        historialEnServidor = true;
        quitarPendiente("Historial en el servidor (tabla ot_historial todavía no existe) — guardando en este teléfono.");
        if (r.filas && r.filas.length) {
          historial = r.filas.map(function (f) {
            return { par: f.par, direccion: f.direccion, temporalidad: f.temporalidad, trader: f.trader, origen: f.origen, tipo: f.tipo, resultado: f.resultado, practica: !!f.practica, creado: f.creado_en || f.creado };
          });
          guardarHistorialLocal();
        }
        renderHistorial();
      } else if (r.falta) {
        historialEnServidor = false;
        marcarPendiente("Historial en el servidor (tabla ot_historial todavía no existe) — guardando en este teléfono.");
        renderHistorial();
      } else { renderHistorial(); }
    }).catch(function () { renderHistorial(); });
  }
  /* ---------- Mini chat (todos pueden comentar, con nombre aleatorio) ---------- */
  function aliasChat() {
    /* Nombre aleatorio que da el chat, fijo en este teléfono. */
    var a = lsGet("chat_alias", null);
    if (a) return a;
    var nombres = ["Toro", "Águila", "Lobo", "León", "Halcón", "Tigre", "Cóndor", "Tiburón", "Fénix", "Dragón", "Búho", "Pantera", "Cobra", "Jaguar", "Zorro"];
    var colores = ["Azul", "Dorado", "Verde", "Rojo", "Negro", "Blanco", "Plateado", "Valiente", "Veloz", "Fuerte", "Sabio", "Ágil"];
    a = nombres[Math.floor(Math.random() * nombres.length)] + " " +
        colores[Math.floor(Math.random() * colores.length)] + " " +
        (1 + Math.floor(Math.random() * 99));
    lsSet("chat_alias", a);
    return a;
  }
  function nombreChat() {
    if (!user) return "Anónimo";
    if (esDueno()) return "Dueño";
    return aliasChat();
  }
  function cargarChat() {
    if (!user) return;
    var am = $("chatAliasMsg");
    if (am) am.textContent = "Comentas como: " + nombreChat() + (esDueno() ? " 👑" : "");
    SB.listarChat(session.access_token).then(function (r) {
      if (r.ok) {
        chatListo = true;
        chatMensajes = (r.mensajes || []).slice().reverse(); /* más viejo primero */
        renderChat();
      } else if (r.falta) {
        $("chatMsg").textContent = "El chat todavía no está listo en el servidor — se activa con la próxima actualización.";
      } else {
        $("chatMsg").textContent = "No se pudieron cargar los mensajes. Revisa tu conexión.";
      }
    }).catch(function () {
      $("chatMsg").textContent = "No se pudieron cargar los mensajes. Revisa tu conexión.";
    });
  }
  function renderChat() {
    var lista = $("chatList");
    if (!chatMensajes.length) {
      lista.innerHTML = "";
      $("chatMsg").textContent = "Todavía no hay mensajes. ¡Sé el primero en comentar!";
      return;
    }
    $("chatMsg").textContent = "";
    lista.innerHTML = chatMensajes.map(function (m) {
      var esDuenoMsg = m.nombre === "Dueño";
      var mio = user && m.usuario_id === user.id;
      var puedoBorrar = mio || esDueno();
      var fecha = m.creado_en ? new Date(m.creado_en).toLocaleString("es-MX", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
      return "<li class='" + (mio ? "chat-mio" : "") + "'><b class='chat-nombre" + (esDuenoMsg ? " dueno" : "") + "'>" + esc(m.nombre) + (esDuenoMsg ? " 👑" : "") + "</b> <span class='chat-fecha'>" + esc(fecha) + "</span>" +
        (puedoBorrar ? " <button type='button' class='chat-borrar' data-id='" + esc(m.id) + "'>Borrar</button>" : "") +
        "<br>" + esc(m.mensaje) + "</li>";
    }).join("");
    lista.querySelectorAll("button.chat-borrar").forEach(function (b) {
      b.addEventListener("click", function () { borrarChat(b.getAttribute("data-id")); });
    });
    lista.scrollTop = lista.scrollHeight;
  }
  function enviarChat() {
    if (!user) return;
    var texto = $("chatInput").value.trim();
    if (!texto) return;
    if (texto.length > 500) { alert("Tu mensaje es muy largo (máximo 500 caracteres)."); return; }
    if (Date.now() - ultimoEnvioChat < 3000) { alert("Espera unos segundos antes de enviar otro mensaje."); return; }
    ultimoEnvioChat = Date.now();
    $("btnChatEnviar").disabled = true;
    SB.enviarChat({ usuario_id: user.id, nombre: nombreChat(), mensaje: texto }, session.access_token).then(function (r) {
      $("btnChatEnviar").disabled = false;
      if (r.ok) { $("chatInput").value = ""; cargarChat(); }
      else if (r.falta) { $("chatMsg").textContent = "El chat todavía no está listo en el servidor — se activa con la próxima actualización."; }
      else { $("chatMsg").textContent = "No se pudo enviar el mensaje. Revisa tu conexión."; }
    }).catch(function () {
      $("btnChatEnviar").disabled = false;
      $("chatMsg").textContent = "No se pudo enviar el mensaje. Revisa tu conexión.";
    });
  }
  function borrarChat(id) {
    if (!confirm("¿Borrar este mensaje?")) return;
    SB.borrarChat(id, session.access_token).then(function (r) {
      if (r.ok) cargarChat();
      else $("chatMsg").textContent = "No se pudo borrar el mensaje.";
    }).catch(function () { $("chatMsg").textContent = "No se pudo borrar el mensaje."; });
  }

  /* ---------- Soporte (chat de contacto con el dueño) ---------- */
  function cargarSoporte() {
    if (!user) return;
    SB.listarSoporte(session.access_token).then(function (r) {
      if (r.ok) {
        soporteMensajes = r.mensajes || [];
        renderSoporte();
      } else if (r.falta) {
        $("soporteMsg").textContent = "Soporte todavía no está listo en el servidor — se activa con la próxima actualización.";
      } else {
        $("soporteMsg").textContent = "No se pudieron cargar los mensajes. Revisa tu conexión.";
      }
    }).catch(function () {
      $("soporteMsg").textContent = "No se pudieron cargar los mensajes. Revisa tu conexión.";
    });
  }
  function renderSoporte() {
    var lista = $("soporteList");
    if (!soporteMensajes.length) {
      lista.innerHTML = "";
      $("soporteMsg").textContent = "Todavía no hay mensajes. Escríbele al dueño aquí.";
      return;
    }
    $("soporteMsg").textContent = "";
    lista.innerHTML = soporteMensajes.map(function (m) {
      var mio = user && m.usuario_id === user.id && !m.es_dueno;
      var fecha = m.creado_en ? new Date(m.creado_en).toLocaleString("es-MX", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
      return "<li class='" + (m.es_dueno ? "soporte-dueno" : (mio ? "chat-mio" : "")) + "'><b class='chat-nombre" + (m.es_dueno ? " dueno" : "") + "'>" + esc(m.es_dueno ? "Soporte" : m.nombre) + (m.es_dueno ? " 👑" : "") + "</b> <span class='chat-fecha'>" + esc(fecha) + "</span>" +
        (mio ? " <button type='button' class='chat-borrar' data-id='" + esc(m.id) + "'>Borrar</button>" : "") +
        "<br>" + esc(m.mensaje) + "</li>";
    }).join("");
    lista.querySelectorAll("button.chat-borrar").forEach(function (b) {
      b.addEventListener("click", function () { borrarSoporte(b.getAttribute("data-id")); });
    });
    lista.scrollTop = lista.scrollHeight;
  }
  function enviarSoporte() {
    if (!user) return;
    var texto = $("soporteInput").value.trim();
    if (!texto) return;
    if (texto.length > 500) { alert("Tu mensaje es muy largo (máximo 500 caracteres)."); return; }
    if (Date.now() - ultimoEnvioSoporte < 3000) { alert("Espera unos segundos antes de enviar otro mensaje."); return; }
    ultimoEnvioSoporte = Date.now();
    $("btnSoporteEnviar").disabled = true;
    SB.enviarSoporte({ usuario_id: user.id, nombre: nombreChat(), mensaje: texto, es_dueno: false }, session.access_token).then(function (r) {
      $("btnSoporteEnviar").disabled = false;
      if (r.ok) { $("soporteInput").value = ""; cargarSoporte(); }
      else if (r.falta) { $("soporteMsg").textContent = "Soporte todavía no está listo en el servidor — se activa con la próxima actualización."; }
      else { $("soporteMsg").textContent = "No se pudo enviar el mensaje. Revisa tu conexión."; }
    }).catch(function () {
      $("btnSoporteEnviar").disabled = false;
      $("soporteMsg").textContent = "No se pudo enviar el mensaje. Revisa tu conexión.";
    });
  }
  function borrarSoporte(id) {
    if (!confirm("¿Borrar este mensaje?")) return;
    SB.borrarSoporte(id, session.access_token).then(function (r) {
      if (r.ok) cargarSoporte();
      else $("soporteMsg").textContent = "No se pudo borrar el mensaje.";
    }).catch(function () { $("soporteMsg").textContent = "No se pudo borrar el mensaje."; });
  }

  function marcarResultado(resultado) {
    if (!senalActual) return;
    if (enalPausa() && !$("togglePractica").checked) { alert("Protector activo: estás en pausa de 1 hora por 3 pérdidas seguidas."); return; }
    var practica = $("togglePractica").checked;
    var fila = {
      user_id: user ? user.id : null,
      par: senalActual.par, direccion: senalActual.direccion,
      temporalidad: senalActual.temporalidad || null, trader: senalActual.trader || null,
      origen: senalActual.origen || null, tipo: senalActual.tipo || null,
      resultado: resultado, practica: practica, creado_en: new Date().toISOString()
    };
    historial.push(Object.assign({}, fila, { creado: fila.creado_en }));
    guardarHistorialLocal();
    if (!practica && user) {
      if (historialEnServidor) {
        SB.guardarHistorial(fila, session.access_token).catch(function () {});
      } else {
        SB.guardarHistorial(fila, session.access_token).then(function (r) {
          if (r.ok) historialEnServidor = true;
          else if (r.falta) marcarPendiente("Historial en el servidor (tabla ot_historial todavía no existe) — guardando en este teléfono.");
        }).catch(function () {});
      }
    }
    if (!practica && resultado === "PERDIDA" && perdidasSeguidas() >= 3) {
      lsSet("pausa_hasta", Date.now() + 60 * 60 * 1000);
      alert("🛡️ PROTECTOR: 3 pérdidas seguidas. Pausa de 1 hora. No copies señales hasta que termine.");
    }
    senalCopiada = false;
    $("signalMsg").textContent = resultado === "GANADA" ? "✅ Ganada registrada" + (practica ? " (práctica, no cuenta)" : "") + "." : "❌ Perdida registrada" + (practica ? " (práctica, no cuenta)" : "") + ".";
    $("signalAcciones").classList.add("hidden");
    renderHistorial();
  }

  /* ---------- Señal en vivo (WebSocket) ---------- */
  function wsUrl() {
    var b = (C.BACKEND_URL || "").replace(/\/$/, "");
    if (!b) return "";
    return b.replace(/^http/, "ws") + "/ws";
  }
  function conectarWS() {
    var url = wsUrl();
    var estado = $("estadoConexion");
    if (!url) {
      estado.innerHTML = "<span class='dot'></span>Sin backend — esperando señal...";
      return;
    }
    try { ws = new WebSocket(url); } catch (e) {
      estado.innerHTML = "<span class='dot off'></span>Backend no responde — esperando señal...";
      marcarPendiente("Backend (WebSocket) no responde — esperando señal, nada inventado.");
      return;
    }
    ws.onopen = function () { wsConectado = true; quitarPendiente("Backend (WebSocket) no responde — esperando señal, nada inventado."); estado.innerHTML = "<span class='dot on'></span>Conectado al backend en vivo"; renderSenal(); cargarSenalesMuse(); };
    ws.onclose = function () {
      wsConectado = false;
      estado.innerHTML = "<span class='dot off'></span>Backend desconectado — esperando señal...";
      renderSenal();
      setTimeout(conectarWS, 10000);
    };
    ws.onerror = function () {
      wsConectado = false;
      estado.innerHTML = "<span class='dot off'></span>Backend no responde — esperando señal...";
      marcarPendiente("Backend (WebSocket) no responde — esperando señal, nada inventado.");
      renderSenal();
    };
    ws.onmessage = function (ev) {
      try {
        var msg = JSON.parse(ev.data);
        /* El backend difunde {"tipo":"senal","senal":{...}}: desenvolver.
           Antes solo se aceptaba par/direccion en el nivel superior y las
           señales en vivo se perdían; esto también arregla la entrega en
           vivo de las señales Kopyon. */
        var s = (msg && msg.senal) ? msg.senal : msg;
        if (s && s.par && s.direccion) {
          if (s.fuente === "Muse") recibirSenalMuse(s);
          else recibirSenal(s);
        }
      } catch (e) { /* mensaje no válido: se ignora, no se inventa nada */ }
    };
  }
  function recibirSenal(s) {
    if (s.fuente === "Muse") { recibirSenalMuse(s); return; } /* nunca por el flujo Kopyon */
    if (enPausa() && !$("togglePractica").checked) {
      $("signalMsg").textContent = "⛔ Protector en pausa: llegó una señal pero no la copies hasta que termine la pausa.";
      return;
    }
    if ((s.temporalidad || "").toUpperCase().indexOf("1 MIN") !== -1 || (s.tipo || "").toUpperCase() === "VIP") {
      vipSenales.unshift(s);
      renderVip();
      if (planActual === "pro") { senalActual = s; senalCopiada = false; renderSenal(); sonarAlarma(s.direccion); }
      return;
    }
    senalActual = s; senalCopiada = false;
    renderSenal();
    sonarAlarma(s.direccion);
  }
  function renderSenal() {
    var card = $("signalCard"), acc = $("signalAcciones");
    if (!senalActual) {
      card.className = "signal-card";
      card.innerHTML = "<div class='signal-wait'>⏳ Esperando señal...</div><p class='muted'>" +
        (wsConectado
          ? "El backend está en vivo y buscando: cuando un trader pase el filtro, la señal aparece aquí sola. La app NUNCA inventa señales."
          : "Sin backend conectado todavía, no hay señales. Cuando el backend esté en vivo, la señal aparece aquí sola. La app NUNCA inventa señales.") + "</p>";
      acc.classList.add("hidden");
      return;
    }
    var alza = senalActual.direccion === "ALZA";
    card.className = "signal-card " + (alza ? "alza" : "baja");
    card.innerHTML =
      "<div class='par'>" + senalActual.par + "</div>" +
      "<div class='dir'>" + (alza ? "⬆️ ALZA" : "⬇️ BAJA") + "</div>" +
      "<div class='meta'>" +
      "<span class='pill'>" + (senalActual.temporalidad || "—") + "</span>" +
      "<span class='pill'>" + (senalActual.tipo || "Normal") + "</span>" +
      "<span class='pill'>" + (senalActual.origen || "—") + "</span>" +
      (senalActual.trader ? "<span class='pill'>👤 " + senalActual.trader + "</span>" : "") +
      "</div>" +
      "<p class='muted' style='margin-top:8px'>Copia a mano en OlympTrade: " + senalActual.par + " → " + senalActual.direccion + " · " + (senalActual.temporalidad || "") + "</p>";
    if (!senalCopiada) acc.classList.remove("hidden");
    else acc.classList.add("hidden");
    $("signalMsg").textContent = enPausa() ? "⛔ Protector en pausa: no copies esta señal." : "";
  }

  /* ---------- Señal IA (pendiente / Fixed Time) ---------- */
  function museKey(s) {
    /* Identidad de la jugada: sin hora_entrada, porque el puente vuelve
       a publicar la misma jugada con otro minuto y eso es un refresco,
       no una señal nueva. */
    return [s.par, s.direccion, s.modo, s.tipo_orden,
            s.precio_disparador == null ? "" : s.precio_disparador].join("|");
  }
  /* Señales IA ya contadas hoy: cada jugada cuenta una sola vez,
     aunque se refresque o la app se recargue. */
  function museVistasHoy() {
    var v = lsGet("muse_vistas_" + hoyFecha(), []);
    return Array.isArray(v) ? v : [];
  }
  function museMarcarVista(key) {
    var v = museVistasHoy();
    if (v.indexOf(key) === -1) { v.push(key); lsSet("muse_vistas_" + hoyFecha(), v); }
  }
  function museEnLimite() {
    var lim = limiteDia();
    return lim !== null && usoHoy >= lim;
  }
  function museVigente(s) {
    /* Solo las Fixed Time de mercado se vencen: ~2 min desde que salió.
       Las pendientes valen hasta que el precio llegue al disparador. */
    if (!s || s.tipo_orden !== "mercado") return null; /* null = no vence */
    var t = s.timestamp ? Date.parse(s.timestamp) : NaN;
    if (isNaN(t)) return true; /* sin fecha no se puede saber: se muestra vigente */
    return (Date.now() - t) < 2 * 60 * 1000;
  }
  function renderMuse() {
    var card = $("museSignalCard");
    if (!card) return;
    if (!senalMuseActual) {
      card.className = "signal-card";
      if (museEnLimite()) {
        card.innerHTML = "<div class='signal-wait'>⛔ Límite de hoy alcanzado</div>" +
          "<p class='muted'>Ya viste " + limiteDia() + " señales hoy con tu plan " + planNombre() + ". Las nuevas señales IA aparecerán mañana a las 00:00.</p>";
      } else {
        card.innerHTML = "<div class='signal-wait'>⏳ Esperando señal IA...</div>" +
          "<p class='muted'>Las señales IA vienen del analista propio: órdenes pendientes (entran cuando el precio llega al disparador) y señales Fixed Time (entran en el minuto indicado). Aparecen aquí solas, 24/7.</p>";
      }
      return;
    }
    var s = senalMuseActual;
    var compra = s.direccion === "CALL";
    card.className = "signal-card " + (compra ? "alza" : "baja");
    var html = "<div class='par'>" + esc(s.par) + "</div>" +
      "<div class='dir'>" + (compra ? "⬆️ COMPRA" : "⬇️ VENTA") + "</div>" +
      "<div class='meta'>" +
      "<span class='pill'>🤖 Señal IA</span>" +
      "<span class='pill'>" + esc(s.modo || "") + "</span>" +
      "<span class='pill'>" + (s.tipo_orden === "pendiente" ? "Orden pendiente" : "Fixed Time") + "</span>" +
      "<span class='pill'>x" + esc(s.multiplicador) + "</span>" +
      "<span class='pill'>$" + esc(s.monto == null ? 20 : s.monto) + "</span>" +
      (s.modo === "Fixed Time" ? "<span class='pill'>⏱ 5 min</span>" : "") +
      "</div>";
    if (s.tipo_orden === "pendiente") {
      html += "<p style='margin-top:8px'><b>🎯 Entra cuando el precio llegue a " + esc(s.precio_disparador) + "</b> (" + esc(s.tipo_pendiente || "") + ")<br>" +
        "<span class='muted'>Publicada a las " + esc(s.hora_entrada || "") + " · STL: " + esc(s.sl) + " · Válida hasta que el precio llegue al disparador.</span></p>";
    } else {
      var vigente = museVigente(s);
      html += "<p style='margin-top:8px'><b>⏰ Entrar en ese minuto: " + esc(s.hora_entrada || "") + "</b><br>" +
        (vigente
          ? "<b class='green'>✅ VIGENTE — entra ahora, en este minuto.</b>"
          : "<b class='red'>⌛ VENCIDA — ya pasó el minuto de entrada, no la copies.</b>") +
        "<br><span class='muted'>STL: " + esc(s.sl) + " · Publicada a las " + esc(s.hora_entrada || "") + ".</span></p>";
    }
    html += "<p class='muted' style='margin-top:8px'>Copia a mano en OlympTrade: " + esc(s.par) + " → " + (compra ? "COMPRA" : "VENTA") +
      (s.tipo_orden === "pendiente"
        ? " cuando el precio llegue a " + esc(s.precio_disparador)
        : " en el minuto " + esc(s.hora_entrada)) + "</p>";
    if (museEnLimite()) {
      html += "<p class='muted' style='margin-top:8px'>⛔ Llegaste a tu límite de hoy (" + limiteDia() + " señales, plan " + planNombre() + "). Las nuevas señales aparecerán mañana a las 00:00.</p>";
    }
    card.innerHTML = html;
  }
  function recibirSenalMuse(s, silenciosa) {
    if (!s || !s.par || !s.direccion) return;
    var prev = senalMuseActual;
    var esNueva = !prev || museKey(s) !== museKey(prev);
    /* Si la anterior Fixed Time ya venció y llega una vigente nueva del
       mismo par, sí es una oportunidad nueva: avisar aunque la clave sea
       la misma. */
    if (!esNueva && prev && prev.tipo_orden === "mercado" &&
        museVigente(prev) === false && museVigente(s) === true) {
      esNueva = true;
    }
    /* La señal cuenta en el plan: cada jugada nueva que aparece es
       una señal del día. Si ya llegó al límite de su plan, NO aparece. */
    var key = museKey(s);
    if (esNueva && museVistasHoy().indexOf(key) === -1) {
      if (museEnLimite()) { renderMuse(); return; }
      museMarcarVista(key);
      registrarUso();
    }
    senalMuseActual = s;
    renderMuse();
    /* La alarma solo suena con una señal NUEVA: si es la misma jugada
       refrescada (mismo par, dirección, modo y disparador/hora), solo se
       actualiza la tarjeta en silencio para no sonar cada 7 minutos. */
    if (esNueva && !silenciosa) sonarAlarma(s.direccion === "CALL" ? "ALZA" : "BAJA");
    /* Las Fixed Time de mercado se vencen en ~2 min: refrescar el letrero
       VIGENTE/VENCIDA cada 15 s mientras se muestra una. */
    if (museVigenciaTimer) { clearInterval(museVigenciaTimer); museVigenciaTimer = null; }
    if (s.tipo_orden === "mercado") {
      museVigenciaTimer = setInterval(function () {
        if (senalMuseActual && senalMuseActual.tipo_orden === "mercado") renderMuse();
        else if (museVigenciaTimer) { clearInterval(museVigenciaTimer); museVigenciaTimer = null; }
      }, 15000);
    }
  }
  function cargarSenalesMuse() {
    /* Al entrar (o reconectar) trae la última señal IA por REST, para
       no depender de estar conectado al WS en el momento en que salió. */
    var b = (C.BACKEND_URL || "").replace(/\/$/, "");
    if (!b) return;
    fetch(b + "/api/senales").then(function (r) { return r.json(); }).then(function (d) {
      var lista = (d && d.senales) || [];
      for (var i = 0; i < lista.length; i++) {
        if (lista[i] && lista[i].fuente === "Muse") { recibirSenalMuse(lista[i], true); return; }
      }
    }).catch(function () { /* sin backend: la tarjeta sigue en "Esperando señal IA..." */ });
  }

  /* ---------- VIP 1 MIN ---------- */
  function renderVip() {
    var esPro = planActual === "pro";
    $("vipOverlay").classList.toggle("hidden", esPro);
    $("vipContenido").classList.toggle("blurred", !esPro);
    var v = vipSenales[0];
    if (v && esPro) {
      var alza = v.direccion === "ALZA";
      $("vipSignalCard").className = "signal-card " + (alza ? "alza" : "baja");
      $("vipSignalCard").innerHTML =
        "<div class='par'>" + v.par + "</div><div class='dir'>" + (alza ? "⬆️ ALZA" : "⬇️ BAJA") + "</div>" +
        "<div class='meta'><span class='pill'>1 MIN</span><span class='pill'>" + (v.origen || "—") + "</span></div>";
    }
    $("vipList").innerHTML = vipSenales.length ? vipSenales.slice(0, 10).map(function (s) {
      return "<li><b>" + s.par + "</b> · " + s.direccion + " · 1 MIN · " + (s.origen || "—") + "</li>";
    }).join("") : "<li class='muted'>Todavía no hay señales VIP.</li>";
  }

  /* ---------- Academia ---------- */
  function videosConfig() {
    /* Videos retirados por Dole (2026-12-07): los 3 primeros de Academia
       ya no se muestran, aunque el teléfono los tenga guardados. */
    var ELIMINADOS = ["como-copiar", "no-quemar-cuenta", "protector", "tutorial-senales"];
    var guardados = lsGet("videos_config", null);
    if (guardados && guardados.length) {
      var vivos = guardados.filter(function (v) { return ELIMINADOS.indexOf(v.id) === -1; });
      var ids = vivos.map(function (v) { return v.id; });
      var extra = C.VIDEOS_DEFECTO.filter(function (v) { return ids.indexOf(v.id) === -1; });
      return vivos.concat(extra);
    }
    return C.VIDEOS_DEFECTO;
  }
  function renderAcademia() {
    var lista = $("academiaList");
    lista.innerHTML = "";
    videosConfig().forEach(function (v) {
      var card = document.createElement("div");
      card.className = "card video-card";
      card.innerHTML = "<h3>" + v.titulo + "</h3><div class='video-pendiente'>⏳ Cargando video...</div>";
      lista.appendChild(card);
      var holder = card.querySelector(".video-pendiente");
      var video = document.createElement("video");
      video.controls = true; video.preload = "metadata"; video.src = v.archivo;
      video.addEventListener("loadedmetadata", function () { holder.replaceWith(video); });
      video.addEventListener("error", function () {
        holder.innerHTML = "🎬 <b>Video no cargado</b><br><span class='muted'>No se pudo cargar — revisa tu conexión y toca aquí para reintentarlo.</span>";
      });
      /* Si tarda más de 15 s sin metadata (internet lento), se ofrece reintentar. */
      setTimeout(function () {
        if (video.readyState === 0 && holder.isConnected) {
          holder.innerHTML = "🎬 <b>Video no cargado</b><br><span class='muted'>Tarda mucho en cargar — revisa tu conexión y toca aquí para reintentarlo.</span>";
        }
      }, 15000);
      holder.addEventListener("click", function () { renderAcademia(); });
    });
  }

  /* ---------- Mi Plan / Afiliados / Checkout ---------- */
  function renderPlan() {
    var lim = limiteDia();
    $("planPill").textContent = planNombre();
    $("planEmail").textContent = user ? (user.email === C.OWNER_EMAIL ? "Dueño" : user.email) : "—";
    $("planActual").textContent = planNombre() + (lim === null ? " — ilimitado" : "");
    $("planUso").textContent = lim === null ? usoHoy + " / ∞" : usoHoy + " / " + lim;
    $("planUsoBarra").style.width = lim === null ? "0%" : Math.min(100, Math.round(usoHoy / lim * 100)) + "%";
    $("planUsoMsg").textContent = usoEnServidor
      ? "Límite contado en el servidor. Se reinicia a las 00:00 (hora local)."
      : "Contando en este teléfono (sincronizando con el servidor). Se reinicia a las 00:00 (hora local).";
    var link = location.origin + location.pathname + "?ref=" + (user ? user.id : "sin-cuenta");
    $("afiliadoLink").textContent = link;
    renderPlanes();
    renderVip();
  }
  function renderPlanes() {
    var lista = $("planesList");
    lista.innerHTML = "";
    Object.keys(C.PLANES).forEach(function (key) {
      var p = C.PLANES[key];
      var card = document.createElement("div");
      card.className = "stat";
      card.style.textAlign = "left";
      card.innerHTML = "<b>" + p.nombre + "</b><span>" + p.etiqueta + " · " + (p.precio === 0 ? "Gratis" : "$" + p.precio + "/" + (p.periodo || "mes")) + "</span><br>" +
        (key === planActual
          ? "<span class='pill ok'>TU PLAN ACTUAL</span>"
          : (key === "gratis"
            ? "<span class='muted'>Cancela tu suscripción para volver a GRATIS</span>"
            : "<button class='btn small' data-plan='" + key + "'>Elegir " + p.nombre + "</button>"));
      lista.appendChild(card);
    });
    lista.querySelectorAll("button[data-plan]").forEach(function (b) {
      b.addEventListener("click", function () { cambiarPlan(b.getAttribute("data-plan")); });
    });
  }
  function cambiarPlan(plan) {
    if (!C.BACKEND_URL) {
      $("checkoutMsg").textContent = "Checkout pendiente: faltan las llaves de Stripe. El backend todavía no está configurado, así que no se puede cobrar nada. Tu plan sigue siendo " + planNombre() + ".";
      alert("Checkout pendiente: faltan las llaves de Stripe. Todavía no se puede cambiar de plan.");
      return;
    }
    fetch(C.BACKEND_URL.replace(/\/$/, "") + "/api/checkout", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plan: plan.toUpperCase(), user_id: user ? user.id : null, email: user ? user.email : null })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.url) { window.location.href = d.url; }
      else { $("checkoutMsg").textContent = "El backend no devolvió un enlace de pago. No se cobró nada."; }
    }).catch(function () {
      $("checkoutMsg").textContent = "No se pudo hablar con el backend. No se cobró nada.";
    });
  }
  function cancelarPlan() {
    if (!C.BACKEND_URL) {
      alert("Checkout pendiente: faltan las llaves de Stripe. No hay suscripción que cancelar desde aquí.");
      return;
    }
    if (!confirm("¿Seguro que quieres cancelar tu suscripción? Volverás al plan GRATIS.")) return;
    fetch(C.BACKEND_URL.replace(/\/$/, "") + "/api/cancelar", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: user ? user.id : null, email: user ? user.email : null })
    }).then(function (r) { return r.json(); }).then(function (d) {
      alert(d && d.ok ? "Suscripción cancelada. Vuelves al plan GRATIS." : "El backend no confirmó la cancelación.");
    }).catch(function () { alert("No se pudo hablar con el backend."); });
  }

  /* ---------- Calculadora ---------- */
  function calcular() {
    var saldo = parseFloat($("calcSaldo").value);
    if (isNaN(saldo) || saldo <= 0) { $("calcResultado").textContent = "$0.00"; return; }
    $("calcResultado").textContent = dinero(saldo * 0.05);
  }

  /* ---------- Navegación ---------- */
  function mostrarSeccion(nombre) {
    document.querySelectorAll(".app-section").forEach(function (s) { s.classList.add("hidden"); });
    var sec = $("sec-" + nombre);
    if (sec) sec.classList.remove("hidden");
    document.querySelectorAll("#mainMenu button").forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-section") === nombre);
    });
  }

  /* ---------- Auth ---------- */
  function mostrarAuth() { $("authScreen").classList.remove("hidden"); $("appScreen").classList.add("hidden"); }
  function mostrarApp() { $("authScreen").classList.add("hidden"); $("appScreen").classList.remove("hidden"); }
  function guardarSesion(s) { session = s; lsSet("session", s); }
  function entrarConSesion(s, u) {
    guardarSesion(s); user = u;
    mostrarApp();
    /* Perfil: plan */
    SB.getPerfil(user.id, s.access_token).then(function (r) {
      if (r.ok && r.perfil) {
        perfil = r.perfil;
        quitarPendiente("Perfiles en el servidor (tabla ot_perfiles todavía no existe) — usando plan GRATIS en este teléfono.");
        planActual = (r.perfil.plan || "gratis").toLowerCase();
        if (r.perfil.estado === "suspendido") { alert("Tu cuenta está suspendida. Habla con el dueño."); }
      } else if (r.ok && !r.perfil) {
        SB.upsertPerfil(user.id, user.email, s.access_token).then(function (r2) {
          if (r2.falta) marcarPendiente("Perfiles en el servidor (tabla ot_perfiles todavía no existe) — usando plan GRATIS en este teléfono.");
        });
        planActual = "gratis";
      } else if (r.falta) {
        marcarPendiente("Perfiles en el servidor (tabla ot_perfiles todavía no existe) — usando plan GRATIS en este teléfono.");
        planActual = "gratis";
      }
      if (user.email === C.OWNER_EMAIL) $("btnAdmin").classList.remove("hidden");
      renderPlan(); syncUso(); cargarHistorialServidor();
    }).catch(function () { renderPlan(); syncUso(); cargarHistorialServidor(); });
    renderPlan(); renderHistorial(); renderAcademia(); renderSenal(); renderMuse(); renderVip(); conectarWS(); cargarSenalesMuse(); initHeroTrato();
    cargarChat(); cargarSoporte();
    if (!chatTimer) chatTimer = setInterval(function () { cargarChat(); cargarSoporte(); }, 10000);
  }
  function initHeroTrato() {
    /* Efecto 3D del hero: la imagen se inclina siguiendo el dedo o el mouse. */
    var hero = $("heroTrato"), inner = $("heroTratoInner");
    if (!hero || !inner) return;
    function tilt(e) {
      var r = hero.getBoundingClientRect();
      var x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
      inner.style.setProperty("--mx", (x * 100) + "%");
      inner.style.setProperty("--my", (y * 100) + "%");
      inner.style.transform = "rotateY(" + ((x - .5) * 10) + "deg) rotateX(" + ((.5 - y) * 8) + "deg)";
    }
    function reset() { inner.style.transform = ""; }
    hero.addEventListener("mousemove", tilt);
    hero.addEventListener("mouseleave", reset);
    hero.addEventListener("touchmove", function (e) { if (e.touches[0]) tilt(e.touches[0]); }, { passive: true });
    hero.addEventListener("touchend", reset);
  }
  function initAuth() {
    /* Referido por link (?ref=...) */
    var ref = new URLSearchParams(location.search).get("ref");
    if (ref) {
      lsSet("referido_por", ref);
      $("refMsg").textContent = "Te invitó un afiliado. Si pagas un plan, él gana $30.";
    }
    if (!session || !session.access_token) { mostrarAuth(); return; }
    SB.getUser(session.access_token).then(function (r) {
      if (r.ok) entrarConSesion(session, r.user);
      else if (session.refresh_token) {
        SB.refreshSession(session.refresh_token).then(function (r2) {
          if (r2.ok) entrarConSesion(r2.session, r2.user);
          else { session = null; lsSet("session", null); mostrarAuth(); }
        });
      } else { mostrarAuth(); }
    }).catch(function () { mostrarAuth(); });
  }

  /* ---------- Eventos ---------- */
  $("btnCrearUsuario").addEventListener("click", function () {
    var email = $("authEmail").value.trim(), pass = $("authPass").value, pass2 = $("authPass2").value;
    if (!email || !pass) { $("authMsg").textContent = "Escribe tu correo y tu contraseña."; return; }
    if (pass !== pass2) { $("authMsg").textContent = "Las contraseñas no coinciden."; return; }
    $("authMsg").textContent = "Creando tu cuenta...";
    SB.signUp(email, pass).then(function (r) {
      if (!r.ok) { $("authMsg").textContent = r.error; return; }
      if (r.confirmado) { entrarConSesion(r.session, r.user); }
      else { $("authMsg").textContent = "✅ Cuenta creada. Revisa tu correo y toca el enlace de confirmación, luego entra con tu contraseña."; }
    });
  });
  $("btnEntrarUsuario").addEventListener("click", function () {
    var email = $("authEmail").value.trim(), pass = $("authPass").value;
    if (!email || !pass) { $("authMsg").textContent = "Escribe tu correo y tu contraseña."; return; }
    $("authMsg").textContent = "Entrando...";
    SB.signIn(email, pass).then(function (r) {
      if (!r.ok) { $("authMsg").textContent = r.error; return; }
      entrarConSesion(r.session, r.user);
    });
  });
  $("btnReenviarEnlace").addEventListener("click", function () {
    var email = $("authEmail").value.trim();
    if (!email) { $("authMsg").textContent = "Escribe tu correo primero."; return; }
    SB.resend(email).then(function (r) {
      $("authMsg").textContent = r.ok ? "Enlace reenviado a tu correo. Tócalo y luego entra." : r.error;
    });
  });
  $("btnSalir").addEventListener("click", function () {
    if (session) SB.signOut(session.access_token);
    session = null; user = null; lsSet("session", null);
    if (ws) { try { ws.close(); } catch (e) {} }
    if (chatTimer) { clearInterval(chatTimer); chatTimer = null; }
    mostrarAuth();
  });
  $("btnCopiar").addEventListener("click", function () {
    if (!senalActual) return;
    var lim = limiteDia();
    if (lim !== null && usoHoy >= lim) {
      alert("Llegaste a tu límite de hoy (" + lim + " señales). Tu plan es " + planNombre() + ". El límite se reinicia a las 00:00.");
      return;
    }
    senalCopiada = true;
    registrarUso();
    $("signalMsg").textContent = "✅ Copiada en OlympTrade. Ahora marca GANADA o PERDIDA cuando termine.";
    renderSenal();
    $("signalAcciones").classList.remove("hidden");
  });
  $("btnGanada").addEventListener("click", function () { marcarResultado("GANADA"); });
  $("btnPerdida").addEventListener("click", function () { marcarResultado("PERDIDA"); });
  $("btnProbarAlarma").addEventListener("click", function () { sonarAlarma("ALZA"); });
  $("btnProbarAlarmaBaja").addEventListener("click", function () { sonarAlarma("BAJA"); });
  $("btnCalcular").addEventListener("click", calcular);
  $("btnChatEnviar").addEventListener("click", enviarChat);
  $("chatInput").addEventListener("keydown", function (e) { if (e.key === "Enter") enviarChat(); });
  $("btnSoporteEnviar").addEventListener("click", enviarSoporte);
  $("soporteInput").addEventListener("keydown", function (e) { if (e.key === "Enter") enviarSoporte(); });
  $("calcSaldo").addEventListener("input", calcular);
  $("btnCancelarPlan").addEventListener("click", cancelarPlan);
  $("btnHaztePro").addEventListener("click", function () { cambiarPlan("pro"); });
  $("btnCopiarLink").addEventListener("click", function () {
    var t = $("afiliadoLink").textContent;
    if (navigator.clipboard) navigator.clipboard.writeText(t).then(function () { $("afiliadoMsg").textContent = "✅ Link copiado."; });
    else { $("afiliadoMsg").textContent = "Copia el link de arriba a mano."; }
  });
  $("togglePractica").addEventListener("change", function () {
    var p = $("togglePractica").checked;
    $("practicaMsg").textContent = p
      ? "Modo PRÁCTICA: lo que marques NO cuenta en tu historial real ni en tu % de acierto."
      : "Modo real: lo que marques cuenta en tu historial.";
    renderSenal();
  });
  document.querySelectorAll("#mainMenu button").forEach(function (b) {
    b.addEventListener("click", function () { mostrarSeccion(b.getAttribute("data-section")); });
  });

  /* ---------- Inicio ---------- */
  cargarUsoLocal();
  renderHistorial();
  renderAcademia();
  renderSenal();
  renderMuse();
  renderVip();
  initAuth();
  /* Salud del servidor (solo informativa, no bloquea nada). */
  SB.health().then(function (ok) {
    if (!ok) marcarPendiente("Supabase no responde ahora mismo — la app sigue en modo local.");
    else quitarPendiente("Supabase no responde ahora mismo — la app sigue en modo local.");
  });
})();
