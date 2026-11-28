#!/usr/bin/env node
// Pruebas de reconexion del listener WebSocket (signalk-ntfy) — sin tocar
// Signal K ni la red del barco.
//
// Monta un servidor ntfy falso en 127.0.0.1 con varios modos (rechaza el
// upgrade con 429, completa el handshake y aguanta, completa el handshake y
// cierra al instante, completa el handshake y solo manda PINGs, completa el
// handshake y se queda sordo) y comprueba sobre el codigo real que:
//   1. nunca hay mas de UNA conexion en vuelo a la vez;
//   2. el numero de intentos no supera el que marcan los retardos del plugin
//      (tambien cuando el servidor acepta y cierra al instante: el backoff no
//      debe reiniciarse en cada conexion lograda);
//   3. tras stop() no queda ningun intento, ni socket, ni temporizador vivo;
//   4. cinco ciclos de arranque/parada no dejan nada detras, ni en el listener
//      suelto ni en el plugin completo de index.js;
//   5. una conexion que el servidor mantiene viva SOLO con pings no se cierra
//      por el guardian de inactividad (el defecto de la 0.2.1);
//   6. un servidor realmente sordo (ni ping ni mensaje) SIGUE provocando el
//      cierre: la proteccion no se pierde.
//
// Uso:  node test/listener-reconnect.test.js
// Salida: linea por comprobacion y codigo 0 si todo pasa, 1 si algo falla.

const http = require('http');
const path = require('path');
const WebSocket = require('ws');

const DIR = path.join(__dirname, '..');
const { startListener, RETRY_SECONDS } = require(path.join(DIR, 'listener.js'));

// setTimeout real, capturado antes de instalar el libro mayor de temporizadores:
// las esperas de la propia prueba no deben contarse como temporizadores vivos.
const setTimeoutReal = global.setTimeout.bind(global);

let fallos = 0;

function check(nombre, condicion, detalle) {
  if (condicion) {
    console.log(`  [OK  ] ${nombre}`);
  } else {
    fallos += 1;
    console.log(`  [FALLO] ${nombre}${detalle ? ` -> ${detalle}` : ''}`);
  }
}

function esperar(ms) {
  return new Promise((r) => setTimeoutReal(r, ms));
}

function escuchar(srv) {
  return new Promise((r) => srv.listen(0, '127.0.0.1', r));
}

// Libro mayor de temporizadores: envuelve setTimeout/setInterval para saber
// cuantos quedan vivos. Es la forma directa de comprobar que un stop() no deja
// ningun temporizador detras. Se restaura al terminar cada escenario.
function instalarLibroMayor() {
  const reales = {
    setTimeout: global.setTimeout,
    clearTimeout: global.clearTimeout,
    setInterval: global.setInterval,
    clearInterval: global.clearInterval,
  };
  const vivos = new Set();
  global.setTimeout = function (fn, ms, ...args) {
    const h = reales.setTimeout(fn, ms, ...args);
    vivos.add(h);
    return h;
  };
  global.clearTimeout = function (h) { vivos.delete(h); return reales.clearTimeout(h); };
  global.setInterval = function (fn, ms, ...args) {
    const h = reales.setInterval(fn, ms, ...args);
    vivos.add(h);
    return h;
  };
  global.clearInterval = function (h) { vivos.delete(h); return reales.clearInterval(h); };
  return {
    vivos,
    restaurar() {
      global.setTimeout = reales.setTimeout;
      global.clearTimeout = reales.clearTimeout;
      global.setInterval = reales.setInterval;
      global.clearInterval = reales.clearInterval;
    },
  };
}

// Servidor ntfy falso. Modos:
//   '429'   -> rechaza el upgrade con 429 (el caso medido a bordo).
//   'ok'    -> completa el handshake y aguanta abierto (socket ESTAB, el caso
//              que se acumulaba en el barco).
//   'flap'  -> completa el handshake y cierra al instante (servidor que acepta
//              y cierra: el backoff no debe reiniciarse en cada conexion).
//   'ping'  -> completa el handshake y SOLO manda tramas PING del protocolo
//              (ningun mensaje de texto): es como mantiene vivo el ntfy real una
//              suscripcion WebSocket.
//   'sordo' -> completa el handshake y no manda nada (ni ping ni mensaje).
function crearServidorFalso({ modo = '429', pingEveryMs = 30 } = {}) {
  const estado = {
    intentos: 0,
    enVuelo: 0,
    maxEnVuelo: 0,
    sockets: new Set(),
    t0: 0,
    marcas: [],
    pingsEnviados: 0,
    pingTimers: new Set(),
  };
  const srv = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocket.Server({ noServer: true });
  srv.on('upgrade', (req, socket, head) => {
    estado.intentos += 1;
    estado.marcas.push(estado.t0 ? Date.now() - estado.t0 : 0);
    estado.enVuelo += 1;
    if (estado.enVuelo > estado.maxEnVuelo) estado.maxEnVuelo = estado.enVuelo;
    estado.sockets.add(socket);
    socket.on('close', () => {
      estado.sockets.delete(socket);
      estado.enVuelo -= 1;
    });
    if (modo === '429') {
      const cuerpo = 'limit reached: too many requests';
      if (socket.destroyed) return;
      socket.end(
        'HTTP/1.1 429 Too Many Requests\r\n' +
        'Content-Type: text/plain\r\n' +
        `Content-Length: ${cuerpo.length}\r\n` +
        'Connection: close\r\n\r\n' + cuerpo
      );
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (modo === 'flap') setTimeoutReal(() => ws.close(), 1);
      if (modo === 'ping') {
        // Solo tramas PING del protocolo, nunca un mensaje de texto: el cliente
        // ws responde PONG solo, pero mirar unicamente 'message' haria que el
        // guardian viera la conexion como sorda.
        const t = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            estado.pingsEnviados += 1;
            ws.ping();
          }
        }, pingEveryMs);
        estado.pingTimers.add(t);
        ws.on('close', () => { clearInterval(t); estado.pingTimers.delete(t); });
      }
      // 'sordo': handshake completo y nada mas.
    });
  });
  return { srv, estado, wss };
}

function cerrarServidor(srv, estado) {
  if (estado && estado.pingTimers) {
    for (const t of estado.pingTimers) clearInterval(t);
    estado.pingTimers.clear();
  }
  if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
  srv.close();
}

function appFalsa() {
  const errores = [];
  const debug = [];
  return {
    errores,
    debug: (m) => debug.push(m),
    error: (m) => errores.push(m),
    handleMessage: () => {},
    subscriptionmanager: { subscribe: () => {} },
    _debug: debug,
  };
}

// Retardos que el plugin anuncia en el log ("Reintentando en Xs"): es la forma
// directa de comprobar que los intentos siguen la escalera del propio plugin.
function retardosAnunciados(app) {
  return app._debug
    .map((m) => /Reintentando en ([\d.]+)s/.exec(m))
    .filter(Boolean)
    .map((m) => Number(m[1]));
}

function configListener(puerto) {
  return {
    activeServerId: 'prueba',
    servers: [{ id: 'prueba', url: `http://127.0.0.1:${puerto}`, token: '' }],
    commandsTopic: 'azul_comandos',
    responsesTopic: 'azul_respuesta',
  };
}

// Cuantos intentos caben en `ventanaMs` con la lista de retardos dada: el
// primero es inmediato y cada reintento espera el siguiente escalon.
function intentosEsperados(delays, ventanaMs) {
  let t = 0;
  let n = 1;
  let i = 0;
  for (;;) {
    t += delays[Math.min(i, delays.length - 1)] * 1000;
    if (t > ventanaMs) break;
    n += 1;
    i += 1;
  }
  return n;
}

// --- 0) los retardos de produccion son los documentados -------------------
function casoRetardos() {
  console.log('\n[0] los retardos de produccion son los documentados');
  const esperado = [5, 10, 15, 20, 30, 45, 60, 120];
  check('RETRY_SECONDS = [5,10,15,20,30,45,60,120]',
    JSON.stringify(RETRY_SECONDS) === JSON.stringify(esperado),
    JSON.stringify(RETRY_SECONDS));
}

// --- 1) servidor que responde 429: una sola conexion y sin tormenta --------
async function casoTormenta429() {
  console.log('\n[1] servidor que responde 429: una sola conexion y sin tormenta');
  const { srv, estado } = crearServidorFalso({ modo: '429' });
  await escuchar(srv);
  const puerto = srv.address().port;
  const app = appFalsa();
  const delays = [0.05, 0.1, 0.2];
  const ventanaMs = 1000;

  estado.t0 = Date.now();
  const inst = startListener(app, configListener(puerto), { retrySeconds: delays, stableAfterMs: 50 });
  await esperar(ventanaMs);

  const esperados = intentosEsperados(delays, ventanaMs);
  check('nunca mas de 1 conexion en vuelo', estado.maxEnVuelo === 1, `max=${estado.maxEnVuelo}`);
  check(`intentos <= ${esperados} (los que marcan los retardos)`,
    estado.intentos <= esperados, `${estado.intentos} intento(s)`);
  check('hubo varios reintentos (no se quedo parado)', estado.intentos >= 3, `${estado.intentos} intento(s)`);
  const escalera = retardosAnunciados(app).slice(0, 3);
  check('los retardos anunciados suben por la escalera [0.05, 0.1, 0.2]',
    JSON.stringify(escalera) === JSON.stringify([0.05, 0.1, 0.2]), JSON.stringify(escalera));

  const antes = estado.intentos;
  inst.stop();
  await esperar(400);
  check('tras stop() no hay ningun intento mas', estado.intentos === antes,
    `${estado.intentos - antes} intento(s) despues de stop()`);
  check('tras stop() no queda ningun socket abierto', estado.sockets.size === 0,
    `${estado.sockets.size} socket(s)`);

  cerrarServidor(srv, estado);
}

// --- 2) servidor que acepta y cierra al instante: el backoff no se reinicia -
async function casoFlap() {
  console.log('\n[2] servidor que acepta y cierra al instante: el backoff no se reinicia');
  const { srv, estado } = crearServidorFalso({ modo: 'flap' });
  await escuchar(srv);
  const puerto = srv.address().port;
  const app = appFalsa();
  const delays = [0.05, 0.1, 0.2];
  const ventanaMs = 1000;

  estado.t0 = Date.now();
  const inst = startListener(app, configListener(puerto), { retrySeconds: delays, stableAfterMs: 50 });
  await esperar(ventanaMs);

  const esperados = intentosEsperados(delays, ventanaMs);
  check('nunca mas de 1 conexion en vuelo', estado.maxEnVuelo === 1, `max=${estado.maxEnVuelo}`);
  check(`intentos <= ${esperados} (el backoff crece, no vuelve a 5 s)`,
    estado.intentos <= esperados, `${estado.intentos} intento(s)`);
  const escalera = retardosAnunciados(app).slice(0, 3);
  check('el backoff no se reinicia tras cada conexion: [0.05, 0.1, 0.2]',
    JSON.stringify(escalera) === JSON.stringify([0.05, 0.1, 0.2]), JSON.stringify(escalera));

  const antes = estado.intentos;
  inst.stop();
  await esperar(400);
  check('tras stop() no hay ningun intento mas', estado.intentos === antes,
    `${estado.intentos - antes} intento(s) despues de stop()`);

  cerrarServidor(srv, estado);
}

// --- 3) cinco ciclos de arranque/parada del listener suelto ---------------
async function casoCiclosListener() {
  console.log('\n[3] cinco ciclos de arranque/parada del listener no dejan nada detras');
  const { srv, estado } = crearServidorFalso({ modo: 'ok' });
  await escuchar(srv);
  const puerto = srv.address().port;
  const app = appFalsa();
  const libro = instalarLibroMayor();
  const base = libro.vivos.size;

  estado.t0 = Date.now();
  for (let i = 0; i < 5; i++) {
    const inst = startListener(app, configListener(puerto), { retrySeconds: [0.05], stableAfterMs: 50 });
    await esperar(150);
    inst.stop();
    await esperar(80);
  }
  const intentosTrasCiclos = estado.intentos;
  await esperar(400);

  check('nunca mas de 1 conexion en vuelo', estado.maxEnVuelo === 1, `max=${estado.maxEnVuelo}`);
  check('tras el ultimo stop() no queda ningun socket abierto', estado.sockets.size === 0,
    `${estado.sockets.size} socket(s)`);
  check('tras el ultimo stop() no hay ningun intento mas',
    estado.intentos === intentosTrasCiclos, `${estado.intentos - intentosTrasCiclos} intento(s)`);
  check('no queda ningun temporizador vivo', libro.vivos.size === base,
    `${libro.vivos.size} vivo(s), base ${base}`);

  libro.restaurar();
  cerrarServidor(srv, estado);
}

// --- 4) cinco ciclos de arranque/parada del plugin completo --------------
async function casoCiclosPlugin() {
  console.log('\n[4] cinco ciclos de arranque/parada del plugin completo (index.js)');
  const { srv, estado } = crearServidorFalso({ modo: 'ok' });
  await escuchar(srv);
  const puerto = srv.address().port;
  const libro = instalarLibroMayor();
  const base = libro.vivos.size;
  const app = appFalsa();
  const plugin = require(path.join(DIR, 'index.js'))(app);
  const settings = {
    enabled: true,
    topic: 'prueba-reconexion',
    levels: ['alert', 'warn', 'alarm', 'emergency'],
    listenForCommands: true,
    commandsTopic: 'azul_comandos',
    responsesTopic: 'azul_respuesta',
    filterDuplicates: false,
    notifyOnClear: false,
    servers: [{ id: 'prueba', name: 'ntfy de prueba', url: `http://127.0.0.1:${puerto}`, isDefault: true }],
  };

  estado.t0 = Date.now();
  for (let i = 0; i < 5; i++) {
    plugin.start(settings, () => {});
    await esperar(150);
    plugin.stop();
    await esperar(80);
  }
  const intentosTrasCiclos = estado.intentos;
  await esperar(400);

  check('nunca mas de 1 conexion en vuelo', estado.maxEnVuelo === 1, `max=${estado.maxEnVuelo}`);
  check('tras el ultimo stop() no queda ningun socket abierto', estado.sockets.size === 0,
    `${estado.sockets.size} socket(s)`);
  check('tras el ultimo stop() no hay ningun intento mas',
    estado.intentos === intentosTrasCiclos, `${estado.intentos - intentosTrasCiclos} intento(s)`);
  check('no queda ningun temporizador vivo', libro.vivos.size === base,
    `${libro.vivos.size} vivo(s), base ${base}`);

  libro.restaurar();
  cerrarServidor(srv, estado);
}

// --- 5) servidor que solo manda PINGs: el guardian no cierra una conexion viva
async function casoPingSolo() {
  console.log('\n[5] servidor que solo manda PINGs: el guardian no cierra una conexion viva');
  const { srv, estado } = crearServidorFalso({ modo: 'ping', pingEveryMs: 30 });
  await escuchar(srv);
  const puerto = srv.address().port;
  const app = appFalsa();
  // Tiempos inyectables: el umbral de inactividad y la cadencia del latido se
  // acortan para no esperar los 600 s / 30 s de produccion.
  const opciones = {
    retrySeconds: [0.05],
    stableAfterMs: 50,
    inactivityTimeout: 150,
    heartbeatIntervalMs: 40,
  };

  estado.t0 = Date.now();
  const inst = startListener(app, configListener(puerto), opciones);
  // Se espera bastante mas que el umbral (150 ms) y que varios latidos (40 ms).
  await esperar(600);

  check('el servidor mando varios pings (la prueba no es vacua)', estado.pingsEnviados >= 5,
    `${estado.pingsEnviados} ping(s)`);
  check('solo se abrio UNA conexion (no se reconecto)', estado.intentos === 1,
    `${estado.intentos} intento(s)`);
  check('la conexion sigue abierta', estado.sockets.size === 1, `${estado.sockets.size} socket(s)`);
  check('el guardian NO la declaro inactiva',
    !app._debug.some((m) => m.includes('inactivo')), 'hay un aviso de inactividad');

  inst.stop();
  await esperar(120);
  check('tras stop() no queda ningun socket abierto', estado.sockets.size === 0,
    `${estado.sockets.size} socket(s)`);

  cerrarServidor(srv, estado);
}

// --- 6) servidor realmente sordo: el guardian SIGUE cerrando --------------
async function casoSordo() {
  console.log('\n[6] servidor sordo (ni ping ni mensaje): el guardian sigue cerrando');
  const { srv, estado } = crearServidorFalso({ modo: 'sordo' });
  await escuchar(srv);
  const puerto = srv.address().port;
  const app = appFalsa();
  const opciones = {
    retrySeconds: [0.05],
    stableAfterMs: 50,
    inactivityTimeout: 150,
    heartbeatIntervalMs: 40,
  };

  estado.t0 = Date.now();
  const inst = startListener(app, configListener(puerto), opciones);
  await esperar(400);

  check('el guardian cerro la conexion sorda (hubo reconexion)', estado.intentos >= 2,
    `${estado.intentos} intento(s)`);
  check('el cierre lo provoco el latido de inactividad',
    app._debug.some((m) => m.includes('inactivo')), 'no hay aviso de inactividad');
  check('nunca mas de 1 conexion en vuelo', estado.maxEnVuelo === 1, `max=${estado.maxEnVuelo}`);

  inst.stop();
  await esperar(120);
  check('tras stop() no queda ningun socket abierto', estado.sockets.size === 0,
    `${estado.sockets.size} socket(s)`);

  cerrarServidor(srv, estado);
}

(async () => {
  console.log('Pruebas de reconexion del listener (signalk-ntfy) - todo en 127.0.0.1');
  casoRetardos();
  await casoTormenta429();
  await casoFlap();
  await casoCiclosListener();
  await casoCiclosPlugin();
  await casoPingSolo();
  await casoSordo();
  console.log('\n' + '='.repeat(60));
  if (fallos > 0) {
    console.log(`RESULTADO: ${fallos} FALLO(S)`);
    process.exit(1);
  }
  console.log('RESULTADO: todas las comprobaciones OK');
  process.exit(0);
})().catch((err) => {
  console.error('ERROR en las pruebas:', err);
  process.exit(2);
});
