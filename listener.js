// listener.js
// Escucha de comandos y respuestas de ntfy por WebSocket.
//
// Invariantes que sostiene este modulo (son la razon de su forma):
//   1. UNA conexion en vuelo. Nunca se abre un socket si ya hay uno conectando
//      o abierto: es lo que evita que el barco acumule sockets contra el
//      servidor cuando este responde 429 o esta caido.
//   2. UN temporizador de reconexion. Si ya hay uno programado no se programa
//      otro; el cierre de un socket solo puede dejar un reintento pendiente.
//   3. Parada limpia. Tras stop() no queda socket ni temporizador vivo, y
//      ningun evento tardio (el cierre de un socket ya parado) puede programar
//      una reconexion.
const WebSocket = require('ws');

// Retardos de reconexion en segundos; el ultimo se repite indefinidamente.
const RETRY_SECONDS = [5, 10, 15, 20, 30, 45, 60, 120];
// Sin trafico durante este tiempo, un socket abierto se considera sordo (el
// servidor puede haber dejado de responder sin cerrar) y se fuerza su cierre.
// Cuenta como trafico cualquier trama entrante: los mensajes de texto y tambien
// las tramas de control ping/pong (ver marcarActividad en connect()).
const INACTIVITY_TIMEOUT = 600000;
// Una conexion debe aguantar abierta este tiempo para devolver el backoff a su
// primer escalon. Sin esta guardia, un servidor que acepta y cierra al instante
// reiniciaria el reintento en 5 s para siempre: la tormenta de reconexiones.
const STABLE_AFTER_MS = 30000;
// Cadencia del latido de inactividad.
const HEARTBEAT_INTERVAL = 30000;
// Cadencia del ping de la capa WebSocket.
const PING_INTERVAL = 45000;

function handleIncomingMessage(app, config, rawData) {
  let parsed;
  try {
    parsed = JSON.parse(rawData);
  } catch (e) {
    parsed = { rawMessage: rawData };
  }

  let topicType = 'unknown';
  if (parsed.topic === config.commandsTopic) {
    topicType = 'command';
  } else if (parsed.topic === config.responsesTopic) {
    topicType = 'response';
  }

  const path = topicType === 'response'
  ? 'communications.ntfy.responses'
  : topicType === 'command'
  ? 'communications.ntfy.commands'
  : null;

  if (path) {
    app.handleMessage('signalk-ntfy', {
      updates: [{
        values: [{
          path,
          value: {
            ...parsed,
            receivedAt: new Date().toISOString(),
                      sourceTopic: parsed.topic
          }
        }]
      }]
    });
    app.debug(`[ntfy] Mensaje publicado en ${path}`);
  } else {
    app.debug(`[ntfy] Mensaje ignorado: topic no configurado (${parsed.topic})`);
  }
}

function startListener(app, config, options = {}) {
  const activeServer = config.servers.find(s => s.id === config.activeServerId);
  if (!activeServer) {
    app.error('[ntfy] No hay servidor activo para el listener');
    return { stop: () => {} };
  }

  const topics = [];
  if (config.commandsTopic) topics.push(config.commandsTopic);
  if (config.responsesTopic) topics.push(config.responsesTopic);

  if (topics.length === 0) {
    app.debug('[ntfy] Listener no iniciado: no hay topics definidos.');
    return { stop: () => {} };
  }

  const combinedTopics = topics.join(',');
  const ntfyUrl = activeServer.url;
  const token = activeServer.token;

  // Inyectables desde el banco de pruebas (no se pasan en produccion): los
  // retardos y los plazos reales son de segundos y una prueba no puede
  // esperarlos.
  const retrySeconds = Array.isArray(options.retrySeconds) && options.retrySeconds.length > 0
    ? options.retrySeconds
    : RETRY_SECONDS;
  const stableAfterMs = Number.isFinite(options.stableAfterMs) ? options.stableAfterMs : STABLE_AFTER_MS;
  const inactivityTimeout = Number.isFinite(options.inactivityTimeout) ? options.inactivityTimeout : INACTIVITY_TIMEOUT;
  const heartbeatIntervalMs = Number.isFinite(options.heartbeatIntervalMs) ? options.heartbeatIntervalMs : HEARTBEAT_INTERVAL;

  let ws = null;               // socket actual, o null si no hay ninguno
  let pingTimer = null;
  let heartbeatTimer = null;
  let stableTimer = null;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let stopped = false;

  // Apaga los temporizadores ligados al socket vivo (latido, ping y la guardia
  // de estabilidad). No toca el temporizador de reconexion: ese lo gobiernan
  // scheduleReconnect() y stop().
  function clearSocketTimers() {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
  }

  function connect() {
    if (stopped) return;
    // Guardia de conexion unica: si ya hay un socket conectando o abierto, no
    // se abre otro. Primera linea de defensa contra la acumulacion.
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
      app.debug('[ntfy] Ya hay un WebSocket activo; no se abre otro');
      return;
    }

    const baseUrl = ntfyUrl.toString().trim().replace(/\/$/, '');
    const wsUrl = baseUrl.replace(/^http/, 'ws') + `/${encodeURIComponent(combinedTopics)}/ws`;

    const wsOptions = {};
    if (token && typeof token === 'string' && token.trim() !== '') {
      wsOptions.headers = {
        'Authorization': `Bearer ${token.trim()}`
      };
      app.debug('[ntfy] WebSocket: Usando autenticación Bearer');
    } else {
      app.debug('[ntfy] WebSocket: Sin token (conexión anónima)');
    }

    const socket = new WebSocket(wsUrl, wsOptions);
    ws = socket;

    socket.on('open', () => {
      if (stopped) { socket.close(); return; }
      app.debug(`[ntfy] ✅ WebSocket conectado a: ${combinedTopics}`);
      // El backoff vuelve al primer escalon solo si la conexion aguanta
      // abierta: asi un servidor que acepta y cierra al instante no deja el
      // reintento clavado en 5 s.
      stableTimer = setTimeout(() => { reconnectAttempts = 0; }, stableAfterMs);
      pingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.ping();
      }, PING_INTERVAL);
    });

    let lastActivity = Date.now();
    // Cualquier trafico entrante cuenta como actividad, no solo los mensajes de
    // texto. El servidor ntfy mantiene viva la suscripcion WebSocket con tramas
    // PING del protocolo (server/server.go de ntfy 2.15.0), no con mensajes
    // JSON: la libreria ws responde PONG sola pero NO emite 'message', asi que
    // mirar solo 'message' dejaba lastActivity clavado en el arranque y el
    // latido cerraba cada ~10 min una conexion sana. El ping del servidor y el
    // pong a nuestro propio ping demuestran que el socket sigue vivo.
    const marcarActividad = () => { lastActivity = Date.now(); };
    socket.on('ping', marcarActividad);
    socket.on('pong', marcarActividad);

    heartbeatTimer = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN && Date.now() - lastActivity > inactivityTimeout) {
        app.debug('[ntfy] ⚠️ WebSocket inactivo. Forzando reconexión...');
        socket.close();
      }
    }, heartbeatIntervalMs);

    socket.on('message', (data) => {
      marcarActividad();
      const msg = data.toString();
      app.debug(`[ntfy] 📥 Mensaje recibido: ${msg}`);

      try {
        const json = JSON.parse(msg);
        if (json.event === 'open' || json.event === 'keepalive') {
          app.debug(`[ntfy] 🔄 Evento de conexión: ${json.event}`);
          return;
        }
        if (json.message || json.title || json.event === 'message') {
          handleIncomingMessage(app, config, msg);
        }
      } catch (e) {
        if (msg.trim()) {
          const fakeJson = {
            topic: topics[0],
            message: msg.trim(),
          event: 'message',
          id: `text_${Date.now()}`,
          time: Math.floor(Date.now() / 1000)
          };
          handleIncomingMessage(app, config, JSON.stringify(fakeJson));
        }
      }
    });

    socket.on('close', () => {
      app.debug('[ntfy] 🔌 WebSocket cerrado');
      if (ws === socket) ws = null;
      clearSocketTimers();
      // Un cierre despues de stop() no debe programar nada.
      if (!stopped) scheduleReconnect();
    });

    socket.on('error', (err) => {
      app.error(`[ntfy] ❌ WebSocket error: ${err.message}`);
    });
  }

  function scheduleReconnect() {
    if (stopped) return;
    // Guardia de reintento unico: si ya hay uno programado, no se duplica.
    if (reconnectTimer) return;
    const delaySec = retrySeconds[Math.min(reconnectAttempts, retrySeconds.length - 1)];
    const delayMs = delaySec * 1000;
    app.debug(`[ntfy] 🔄 Reintentando en ${delaySec}s (intento ${reconnectAttempts + 1})`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      reconnectAttempts += 1;
      connect();
    }, delayMs);
  }

  connect();

  return {
    stop: () => {
      stopped = true;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      clearSocketTimers();
      if (ws) {
        const socket = ws;
        ws = null;
        // Se retira el handler de cierre: un socket que se cierra durante
        // stop() no debe programar una reconexion (stopped ya lo bloquea, pero
        // asi no queda ni el intento).
        socket.removeAllListeners('close');
        socket.close();
      }
    }
  };
}

function stopListener(instance) {
  if (instance && typeof instance.stop === 'function') {
    instance.stop();
  }
}

module.exports = { startListener, stopListener, RETRY_SECONDS };
